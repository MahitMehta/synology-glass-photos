//! The app's API: a thin layer over Synology Photos, which doesn't allow calls from other origins.

use crate::Error;
use crate::nas::{Nas, Params, Session, Space, Video, is_word, text};
use bytes::{BufMut, Bytes, BytesMut};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::header::{self, HeaderValue};
use hyper::{Request, Response, StatusCode};
use serde::de::{DeserializeOwned, Deserializer, IgnoredAny};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::cell::Cell;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll};
use tokio::sync::mpsc;
use tokio::task::spawn_local;

const COOKIE: &str = "nas_session";
const MAX_BODY: usize = 64 * 1024;
const MONTH: u32 = 60 * 60 * 24 * 30;

type Reply = Result<Response<Content>, Error>;

pub enum Content {
    Full(Full<Bytes>),
    Stream(mpsc::Receiver<Bytes>),
    Video(Video),
}

impl From<Bytes> for Content {
    fn from(b: Bytes) -> Self {
        Content::Full(Full::new(b))
    }
}

impl Body for Content {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        match self.get_mut() {
            Content::Full(b) => Pin::new(b).poll_frame(cx).map_err(|e| match e {}),
            Content::Stream(rx) => rx.poll_recv(cx).map(|b| b.map(|b| Ok(Frame::data(b)))),
            Content::Video(v) => Pin::new(v).poll_frame(cx),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match self {
            Content::Full(b) => b.size_hint(),
            Content::Stream(_) => SizeHint::default(),
            Content::Video(v) => v.size_hint(),
        }
    }
}

pub async fn handle(req: Request<Incoming>, nas: Nas) -> Response<Content> {
    let secure = req.headers().get("x-forwarded-proto").is_some_and(|v| v == "https");
    if req.headers().get("sec-fetch-site").is_some_and(|v| v == "cross-site") {
        return reply(StatusCode::FORBIDDEN, &json!({ "error": "forbidden" }));
    }
    let route = format!("{} {}", req.method(), req.uri().path());
    let result = match route.as_str() {
        "POST /api/login" => login(req, &nas, secure).await,
        "POST /api/logout" => logout(&req, &nas, secure).await,
        "GET /api/albums" => albums(&req, &nas).await,
        "GET /api/timeline" => timeline(&req, &nas).await,
        "GET /api/items" => items(&req, &nas).await,
        "GET /api/thumb" => thumb(&req, &nas).await,
        "POST /api/thumbs" => thumbs(req, &nas).await,
        "GET /api/video" => video(&req, &nas).await,
        "GET /api/original" => original(&req, &nas).await,
        _ => return reply(StatusCode::NOT_FOUND, &json!({ "error": "not found" })),
    };
    result.unwrap_or_else(|e| match e {
        Error::BadRequest => reply(StatusCode::BAD_REQUEST, &json!({ "error": "bad request" })),
        Error::Auth => with_session(reply(StatusCode::UNAUTHORIZED, &json!({ "error": "auth" })), None, secure),
        Error::Nas(code) => {
            eprintln!("[nas] error {code} for {route}");
            reply(StatusCode::BAD_GATEWAY, &json!({ "error": "nas", "code": code }))
        }
        Error::Busy => reply(StatusCode::SERVICE_UNAVAILABLE, &json!({ "error": "unreachable" })),
        Error::Unreachable(why) => {
            eprintln!("[nas] {why}");
            reply(StatusCode::SERVICE_UNAVAILABLE, &json!({ "error": "unreachable" }))
        }
    })
}

/* ---------- helpers ---------- */

fn reply(status: StatusCode, body: &impl Serialize) -> Response<Content> {
    let mut res = Response::new(Bytes::from(serde_json::to_vec(body).unwrap_or_default()).into());
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn ok(body: &impl Serialize) -> Reply {
    Ok(reply(StatusCode::OK, body))
}

fn check(valid: bool) -> Result<(), Error> {
    if valid { Ok(()) } else { Err(Error::BadRequest) }
}

async fn body<T: DeserializeOwned>(req: Request<Incoming>) -> Result<T, Error> {
    let bytes = Limited::new(req.into_body(), MAX_BODY).collect().await.map_err(|_| Error::BadRequest)?.to_bytes();
    serde_json::from_slice(&bytes).map_err(|_| Error::BadRequest)
}

fn query(req: &Request<Incoming>, name: &str) -> Option<String> {
    form_urlencoded::parse(req.uri().query()?.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

fn number(req: &Request<Incoming>, name: &str) -> Result<u64, Error> {
    query(req, name).and_then(|v| v.parse().ok()).ok_or(Error::BadRequest)
}

fn space(req: &Request<Incoming>) -> Space {
    Space::parse(&query(req, "space").unwrap_or_default())
}

/// The session travels in the cookie as form-encoded JSON.
fn session(req: &Request<Incoming>) -> Result<Session, Error> {
    let cookies = text(req.headers(), header::COOKIE).ok_or(Error::Auth)?;
    let raw = cookies.split("; ").find_map(|c| c.strip_prefix(COOKIE)?.strip_prefix('=')).ok_or(Error::Auth)?;
    let (json, _) = form_urlencoded::parse(raw.as_bytes()).next().ok_or(Error::Auth)?;
    serde_json::from_str(&json).map_err(|_| Error::Auth)
}

fn with_session(mut res: Response<Content>, session: Option<&Session>, secure: bool) -> Response<Content> {
    let json = session.and_then(|s| serde_json::to_string(s).ok()).unwrap_or_default();
    let value: String = form_urlencoded::byte_serialize(json.as_bytes()).collect();
    let age = if session.is_some() { MONTH } else { 0 };
    // Tailscale and other HTTPS proxies say how the browser connected.
    let secure = if secure { "; Secure" } else { "" };
    let cookie = format!("{COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}");
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        res.headers_mut().insert(header::SET_COOKIE, v);
    }
    res
}

/// Optional details arrive in varying shapes. Leave out any that don't fit.
fn lenient<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Maybe<T> {
        Yes(T),
        No(IgnoredAny),
    }
    Ok(match Maybe::deserialize(d)? {
        Maybe::Yes(v) => Some(v),
        Maybe::No(_) => None,
    })
}

#[derive(Deserialize)]
struct List<T> {
    list: Vec<T>,
}

/* ---------- sign-in ---------- */

#[derive(Deserialize)]
struct Credentials {
    #[serde(default)]
    account: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    otp: String,
}

#[derive(Deserialize)]
struct SignedIn {
    sid: String,
    #[serde(default)]
    synotoken: String,
}

async fn login(req: Request<Incoming>, nas: &Nas, secure: bool) -> Reply {
    let c: Credentials = body(req).await?;
    if c.account.is_empty() || c.password.is_empty() {
        return Ok(reply(StatusCode::BAD_REQUEST, &json!({ "message": "Enter your account and password." })));
    }
    let mut params = Params::new("SYNO.API.Auth", 6, "login")
        .set("account", c.account)
        .set("passwd", c.password)
        .set("format", "sid")
        .set("enable_syno_token", "yes");
    if !c.otp.is_empty() {
        params = params.set("otp_code", c.otp);
    }
    let code = match nas.call::<SignedIn>(params, None).await {
        Ok(d) => {
            let s = Session { sid: d.sid, token: d.synotoken };
            return Ok(with_session(reply(StatusCode::OK, &json!({ "ok": true })), Some(&s), secure));
        }
        Err(Error::Nas(code)) => code,
        Err(e) => return Err(e),
    };
    let message = match code {
        400 => "Incorrect account or password.",
        401 => "This account is disabled.",
        402 => "This account can't sign in here.",
        403 => "Enter your verification code.",
        404 => "That verification code didn't work.",
        406 => "Set up 2-factor authentication in DSM first.",
        407 => "The NAS has blocked this app after too many attempts.",
        408 | 409 => "Your password has expired. Change it in DSM.",
        410 => "Change your password in DSM first.",
        _ => &format!("Sign-in failed (NAS code {code})."),
    };
    Ok(reply(StatusCode::UNAUTHORIZED, &json!({ "message": message, "otp": code == 403 || code == 404 })))
}

async fn logout(req: &Request<Incoming>, nas: &Nas, secure: bool) -> Reply {
    if let Ok(s) = session(req) {
        // Local sign-out must work even if the NAS is away or the session is already dead.
        let _ = nas.call::<IgnoredAny>(Params::new("SYNO.API.Auth", 6, "logout"), Some(&s)).await;
    }
    Ok(with_session(reply(StatusCode::OK, &json!({ "ok": true })), None, secure))
}

/* ---------- library ---------- */

#[derive(Deserialize)]
struct RawAlbum {
    id: u64,
    name: String,
    item_count: u64,
    #[serde(default)]
    passphrase: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    additional: Option<AlbumDetails>,
}

#[derive(Deserialize)]
struct AlbumDetails {
    #[serde(default, deserialize_with = "lenient")]
    thumbnail: Option<RawCover>,
    #[serde(default, deserialize_with = "lenient")]
    sharing_info: Option<SharingInfo>,
    #[serde(default, deserialize_with = "lenient")]
    access_permission: Option<Access>,
}

#[derive(Deserialize)]
struct Access {
    download: bool,
}

#[derive(Deserialize)]
struct RawCover {
    unit_id: u64,
    cache_key: String,
}

#[derive(Deserialize)]
struct SharingInfo {
    owner: Owner,
}

#[derive(Deserialize)]
struct Owner {
    name: String,
}

#[derive(Serialize)]
struct Cover {
    u: u64,
    ck: String,
}

#[derive(Serialize)]
struct Album {
    space: String,
    name: String,
    count: u64,
    mine: bool,
    /// Its owner allows looking, but not downloading.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover: Option<Cover>,
}

impl Album {
    fn new(a: RawAlbum, space: String, mine: bool) -> Self {
        let (cover, sharing, access) =
            a.additional.map_or((None, None, None), |d| (d.thumbnail, d.sharing_info, d.access_permission));
        Album {
            space,
            name: a.name,
            count: a.item_count,
            mine,
            locked: !mine && access.is_some_and(|a| !a.download),
            owner: sharing.filter(|_| !mine).map(|s| s.owner.name),
            cover: cover.filter(|c| c.unit_id > 0 && !c.cache_key.is_empty()).map(|c| Cover { u: c.unit_id, ck: c.cache_key }),
        }
    }
}

async fn all_albums(nas: &Nas, s: &Session, page: impl Fn() -> Params) -> Result<Vec<RawAlbum>, Error> {
    const LIMIT: usize = 100;
    let mut out = Vec::new();
    loop {
        let params = page().set("offset", out.len()).set("limit", LIMIT).text("sort_direction", "desc");
        let List { list } = nas.call::<List<RawAlbum>>(params, Some(s)).await?;
        let last = list.len() < LIMIT;
        out.extend(list);
        if last {
            return Ok(out);
        }
    }
}

/// Albums others shared with this account, then the account's own.
async fn albums(req: &Request<Incoming>, nas: &Nas) -> Reply {
    let s = session(req)?;
    let (theirs, own) = tokio::try_join!(
        all_albums(nas, &s, || {
            Params::new("SYNO.Foto.Sharing.Misc", 2, "list_shared_with_me_album")
                .text("sort_by", "share_modify_time")
                .set("additional", r#"["thumbnail","sharing_info","access_permission"]"#)
        }),
        all_albums(nas, &s, || {
            Params::new("SYNO.Foto.Browse.Album", 5, "list")
                .text("sort_by", "create_time")
                .text("category", "normal")
                .set("additional", r#"["thumbnail","sharing_info"]"#)
        }),
    )?;
    let theirs = theirs.into_iter().filter_map(|mut a| {
        let phrase = a.passphrase.take().filter(|p| !p.is_empty())?;
        Some(Album::new(a, format!("share:{phrase}"), false))
    });
    let own = own.into_iter().map(|a| {
        let space = format!("album:{}", a.id);
        Album::new(a, space, true)
    });
    ok(&json!({ "albums": theirs.chain(own).collect::<Vec<_>>() }))
}

#[derive(Serialize)]
struct Day {
    y: i64,
    m: u8,
    d: u8,
    n: u64,
}

/// Year, month and day in UTC of a Unix time.
fn date(time: i64) -> (i64, u8, u8) {
    // Count from 1 March of year 0, so leap days fall at the end of a year.
    let days = time.div_euclid(86_400) + 719_468;
    let era = days.div_euclid(146_097);
    let doe = days.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month as u8, (doy - (153 * mp + 2) / 5 + 1) as u8)
}

fn newest_first(space: &Space, offset: u64, limit: u64) -> Params {
    Params::photos(space, "Browse.Item", 7, "list")
        .set("offset", offset)
        .set("limit", limit)
        .text("sort_by", "takentime")
        .text("sort_direction", "desc")
}

/// DSM has no timeline for albums, but listing items without extras is quick, so count the days here.
async fn album_days(nas: &Nas, space: &Space, s: &Session) -> Result<Vec<Day>, Error> {
    const LIMIT: u64 = 2000;
    #[derive(Deserialize)]
    struct Taken {
        time: i64,
    }
    let mut days: Vec<Day> = Vec::new();
    let mut offset = 0;
    loop {
        let List { list } = nas.call::<List<Taken>>(newest_first(space, offset, LIMIT), Some(s)).await?;
        for Taken { time } in &list {
            let (y, m, d) = date(*time);
            match days.last_mut() {
                Some(last) if (last.y, last.m, last.d) == (y, m, d) => last.n += 1,
                _ => days.push(Day { y, m, d, n: 1 }),
            }
        }
        if (list.len() as u64) < LIMIT {
            return Ok(days);
        }
        offset += LIMIT;
    }
}

async fn timeline(req: &Request<Incoming>, nas: &Nas) -> Reply {
    #[derive(Deserialize)]
    struct RawTimeline {
        section: Vec<List<RawDay>>,
    }
    #[derive(Deserialize)]
    struct RawDay {
        year: i64,
        month: u8,
        day: u8,
        item_count: u64,
    }
    let space = space(req);
    let s = session(req)?;
    let days = if space.is_album() {
        album_days(nas, &space, &s).await?
    } else {
        let params = Params::photos(&space, "Browse.Timeline", 6, "get").text("timeline_group_unit", "day");
        let raw: RawTimeline = nas.call(params, Some(&s)).await?;
        let days = raw.section.into_iter().flat_map(|x| x.list);
        days.map(|d| Day { y: d.year, m: d.month, d: d.day, n: d.item_count }).collect()
    };
    ok(&json!({ "days": days }))
}

#[derive(Deserialize)]
struct RawItem {
    id: u64,
    filename: String,
    time: i64,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default, deserialize_with = "lenient")]
    additional: Option<ItemDetails>,
}

#[derive(Deserialize, Default)]
struct ItemDetails {
    #[serde(default, deserialize_with = "lenient")]
    thumbnail: Option<RawThumb>,
    #[serde(default, deserialize_with = "lenient")]
    video_meta: Option<RawVideo>,
    #[serde(default, deserialize_with = "lenient")]
    video_convert: Option<Vec<Converted>>,
}

#[derive(Deserialize, Default)]
struct RawThumb {
    unit_id: Option<u64>,
    cache_key: Option<String>,
    sm: Option<String>,
    m: Option<String>,
    xl: Option<String>,
}

#[derive(Deserialize, Default)]
struct RawVideo {
    duration: Option<serde_json::Number>,
    video_codec: Option<String>,
    container_type: Option<String>,
}

#[derive(Deserialize)]
struct Converted {
    quality: String,
}

/// Field names are short because there can be tens of thousands of these. See `lib/types.ts`.
#[derive(Serialize)]
struct Item {
    id: u64,
    t: i64,
    k: &'static str,
    u: u64,
    ck: String,
    sz: Vec<&'static str>,
    #[serde(rename = "fn")]
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    dur: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ct: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    vq: Option<Vec<String>>,
}

impl From<RawItem> for Item {
    fn from(r: RawItem) -> Self {
        let a = r.additional.unwrap_or_default();
        let th = a.thumbnail.unwrap_or_default();
        let is_video = r.kind == "video";
        let v = a.video_meta.filter(|_| is_video).unwrap_or_default();
        let ready = |s: &Option<String>| s.as_deref() == Some("ready");
        Item {
            id: r.id,
            t: r.time,
            k: match r.kind.as_str() {
                "video" => "video",
                "live" => "live",
                _ => "photo",
            },
            u: th.unit_id.unwrap_or(r.id),
            sz: [("sm", &th.sm), ("m", &th.m), ("xl", &th.xl)].into_iter().filter(|(_, s)| ready(s)).map(|(n, _)| n).collect(),
            ck: th.cache_key.unwrap_or_default(),
            name: r.filename,
            dur: v.duration,
            vc: v.video_codec,
            ct: v.container_type,
            vq: a.video_convert.filter(|_| is_video).map(|c| c.into_iter().map(|c| c.quality).collect()),
        }
    }
}

async fn items(req: &Request<Incoming>, nas: &Nas) -> Reply {
    let (offset, limit) = (number(req, "offset")?, number(req, "limit")?);
    check((1..=1000).contains(&limit))?;
    let params = newest_first(&space(req), offset, limit).set("additional", r#"["thumbnail","video_meta","video_convert"]"#);
    let raw: List<RawItem> = nas.call(params, Some(&session(req)?)).await?;
    #[derive(Serialize)]
    struct Items {
        items: Vec<Item>,
    }
    ok(&Items { items: raw.list.into_iter().map(Item::from).collect() })
}

/* ---------- media ---------- */

fn valid_thumb(id: u64, key: &str, size: &str) -> bool {
    id > 0 && (1..=64).contains(&key.len()) && is_word(key) && matches!(size, "sm" | "m" | "xl")
}

/// Single thumbnail. The URL contains the thumbnail's version, so it never goes stale.
async fn thumb(req: &Request<Incoming>, nas: &Nas) -> Reply {
    let id = number(req, "id")?;
    let (key, size) = (query(req, "key").unwrap_or_default(), query(req, "size").unwrap_or_default());
    check(valid_thumb(id, &key, &size))?;
    let picture = nas.thumb(&space(req), id, &key, &size, &session(req)?).await?;
    Response::builder()
        .header(header::CONTENT_TYPE, picture.mime)
        .header(header::CACHE_CONTROL, "private, max-age=31536000, immutable")
        .body(picture.bytes.into())
        .map_err(|_| Error::Nas(0))
}

/// Many thumbnails in one response, streamed as they land. Browsers allow only six HTTP/1.1
/// connections per origin, so separate requests would queue.
///
/// Frame: u32 index, u32 length, bytes. Little endian. Length 0 = failed, 0xffffffff = signed out.
async fn thumbs(req: Request<Incoming>, nas: &Nas) -> Reply {
    #[derive(Deserialize)]
    struct Wanted {
        #[serde(default)]
        space: String,
        items: Vec<(u64, String, String)>,
    }
    let session = session(&req);
    let w: Wanted = body(req).await?;
    check(w.items.len() <= 64 && w.items.iter().all(|(id, key, size)| valid_thumb(*id, key, size)))?;

    // One slot: on a slow connection, wait instead of piling up images in memory.
    let (tx, rx) = mpsc::channel(1);
    let work = Rc::new((nas.clone(), Space::parse(&w.space), session?, w.items, Cell::new(0)));
    for _ in 0..5 {
        let (work, tx) = (work.clone(), tx.clone());
        spawn_local(async move {
            let (nas, space, session, items, next) = &*work;
            while let Some((id, key, size)) = items.get(next.get()) {
                let index = next.replace(next.get() + 1) as u32;
                let result = tokio::select! {
                    r = nas.thumb(space, *id, key, size, session) => r,
                    _ = tx.closed() => return,
                };
                let (len, bytes) = match result {
                    Ok(p) => (p.bytes.len() as u32, p.bytes),
                    Err(Error::Auth) => (u32::MAX, Bytes::new()),
                    Err(_) => (0, Bytes::new()),
                };
                let mut frame = BytesMut::with_capacity(8 + bytes.len());
                frame.put_u32_le(index);
                frame.put_u32_le(len);
                frame.put(bytes);
                if tx.send(frame.freeze()).await.is_err() {
                    return;
                }
            }
        });
    }
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Content::Stream(rx))
        .map_err(|_| Error::Nas(0))
}

/// Range-aware passthrough, so seeking works and nothing is held here.
async fn video(req: &Request<Incoming>, nas: &Nas) -> Reply {
    let (id, unit) = (number(req, "id")?, number(req, "unit")?);
    let quality = query(req, "quality").filter(|q| q != "raw");
    check(quality.as_deref().is_none_or(|q| matches!(q, "orig_h264" | "high" | "medium" | "low" | "mobile")))?;
    let range = text(req.headers(), header::RANGE);
    let src = nas.video(&space(req), id, unit, quality.as_deref(), &session(req)?, range).await?;

    let mime = text(src.headers(), header::CONTENT_TYPE).filter(|t| t.starts_with("video/")).unwrap_or("video/mp4").to_owned();
    pass_through(src, Response::builder().header(header::CONTENT_TYPE, mime).header(header::CACHE_CONTROL, "private, no-store"))
}

/// The untouched file, for saving, sharing and zooming in.
async fn original(req: &Request<Incoming>, nas: &Nas) -> Reply {
    let (unit, name) = (number(req, "unit")?, query(req, "name").unwrap_or_default());
    check((1..=255).contains(&name.len()))?;
    let range = text(req.headers(), header::RANGE);
    let src = nas.video(&space(req), 0, unit, None, &session(req)?, range).await?;
    let res = Response::builder()
        .header(header::CONTENT_TYPE, mime_of(&name))
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename*=UTF-8''{}", percent(&name)))
        .header(header::CACHE_CONTROL, "private, max-age=3600");
    pass_through(src, res)
}

fn mime_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

fn percent(name: &str) -> String {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"-._~".contains(&b);
    name.bytes().map(|b| if plain(b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}

fn pass_through(src: Response<Video>, res: hyper::http::response::Builder) -> Reply {
    let mut res = res.status(src.status());
    for name in [header::CONTENT_LENGTH, header::CONTENT_RANGE, header::ACCEPT_RANGES] {
        if let Some(v) = src.headers().get(&name) {
            res = res.header(name, v);
        }
    }
    res.body(Content::Video(src.into_body())).map_err(|_| Error::Nas(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_are_safe_in_headers() {
        assert_eq!(percent("é a\r\n\"b.jpg"), "%C3%A9%20a%0D%0A%22b.jpg");
        assert_eq!(mime_of("IMG_1.HEIC"), "image/heic");
        assert_eq!(mime_of("page.html"), "application/octet-stream");
    }

    #[test]
    fn dates() {
        assert_eq!(date(0), (1970, 1, 1));
        assert_eq!(date(-1), (1969, 12, 31));
        assert_eq!(date(951_782_400), (2000, 2, 29));
        assert_eq!(date(1_709_251_199), (2024, 2, 29));
        assert_eq!(date(1_798_675_199), (2026, 12, 30));
    }

    #[test]
    fn items_survive_missing_and_odd_details() {
        let parse = |s: &str| serde_json::to_string(&Item::from(serde_json::from_str::<RawItem>(s).unwrap())).unwrap();
        assert_eq!(
            parse(r#"{"id":7,"filename":"a.jpg","time":5,"type":"photo","additional":[]}"#),
            r#"{"id":7,"t":5,"k":"photo","u":7,"ck":"","sz":[],"fn":"a.jpg"}"#
        );
        assert_eq!(
            parse(
                r#"{"id":7,"filename":"a.mov","time":5,"type":"video","extra":1,"additional":{"thumbnail":{"unit_id":9,"cache_key":"9_1","sm":"ready","m":"broken","xl":"ready"},"video_meta":{"duration":4000,"video_codec":"hevc","container_type":null},"video_convert":[{"quality":"high"}]}}"#
            ),
            r#"{"id":7,"t":5,"k":"video","u":9,"ck":"9_1","sz":["sm","xl"],"fn":"a.mov","dur":4000,"vc":"hevc","vq":["high"]}"#
        );
    }
}
