//! Client for the Synology Photos API.

use crate::Error;
use crate::gate::Gate;
use bytes::{Bytes, BytesMut};
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming, SizeHint};
use hyper::client::conn::http1::{SendRequest, handshake};
use hyper::header::{self, HeaderMap};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::fmt::Display;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::spawn_local;
use tokio::time::timeout;

const CONNECT: Duration = Duration::from_secs(8);
const SILENCE: Duration = Duration::from_secs(15);
const MAX_IDLE: usize = 7;
const PATH: &str = "/webapi/entry.cgi";
/// 105 no permission for session, 106 timed out, 107 replaced by another login, 119 unknown sid
const AUTH_CODES: [i64; 4] = [105, 106, 107, 119];

#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub sid: String,
    pub token: String,
}

/// Where photos live: a library or an album.
#[derive(Clone, PartialEq, Debug)]
pub enum Space {
    Personal,
    Shared,
    Album(String),
    /// An album shared with this account. Its passphrase also grants access.
    Share(String),
}

impl Space {
    pub fn parse(s: &str) -> Space {
        if let Some(id) = s.strip_prefix("album:")
            && (1..=15).contains(&id.len())
            && id.bytes().all(|b| b.is_ascii_digit())
        {
            return Space::Album(id.into());
        }
        if let Some(p) = s.strip_prefix("share:")
            && (1..=64).contains(&p.len())
            && is_word(p)
        {
            return Space::Share(p.into());
        }
        if s == "shared" { Space::Shared } else { Space::Personal }
    }

    pub fn is_album(&self) -> bool {
        matches!(self, Space::Album(_) | Space::Share(_))
    }

    fn api(&self, name: &str) -> String {
        format!("SYNO.{}.{name}", if *self == Space::Shared { "FotoTeam" } else { "Foto" })
    }
}

/// Letters, digits, `_` and `-` only.
pub fn is_word(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Parameters for one call. DSM expects string values to be JSON, so `text` adds the quotes.
pub struct Params(form_urlencoded::Serializer<'static, String>);

impl Params {
    pub fn new(api: &str, version: u32, method: &str) -> Self {
        Params(form_urlencoded::Serializer::new(String::new())).set("api", api).set("version", version).set("method", method)
    }

    /// A call to a photo API, scoped to `space`.
    pub fn photos(space: &Space, name: &str, version: u32, method: &str) -> Self {
        let p = Params::new(&space.api(name), version, method);
        match space {
            Space::Album(id) => p.set("album_id", id),
            Space::Share(phrase) => p.text("passphrase", phrase),
            _ => p,
        }
    }

    pub fn set(mut self, key: &str, value: impl Display) -> Self {
        self.0.append_pair(key, &value.to_string());
        self
    }

    pub fn text(self, key: &str, value: &str) -> Self {
        self.set(key, format_args!("\"{value}\""))
    }

    fn finish(mut self) -> String {
        self.0.finish()
    }
}

#[derive(Deserialize)]
struct Failure {
    code: i64,
}

#[derive(Deserialize)]
#[serde(bound = "T: DeserializeOwned")]
struct Envelope<T> {
    success: bool,
    data: Option<T>,
    error: Option<Failure>,
}

pub struct Picture {
    pub mime: String,
    pub bytes: Bytes,
}

type Sender = SendRequest<Full<Bytes>>;

struct Inner {
    host: String,
    port: u16,
    authority: String,
    #[cfg(feature = "tls")]
    tls: Option<(tokio_rustls::TlsConnector, tokio_rustls::rustls::pki_types::ServerName<'static>)>,
    idle: RefCell<Vec<Sender>>,
    gate: Gate,
    /// Separate from the gate, since a playing video would otherwise hold a place for minutes.
    videos: Arc<Semaphore>,
}

#[derive(Clone)]
pub struct Nas(Rc<Inner>);

impl Nas {
    /// `tls_name` is the name on the NAS's certificate, for connecting by IP address.
    pub fn new(url: &str, tls_name: Option<String>) -> Result<Nas, String> {
        let uri: Uri = url.parse().map_err(|e| format!("NAS_URL isn't valid: {e}"))?;
        let host = uri.host().ok_or("NAS_URL has no host")?.trim_matches(['[', ']']).to_string();
        let secure = uri.scheme_str() == Some("https");
        #[cfg(not(feature = "tls"))]
        if secure {
            let _ = tls_name;
            return Err("This build only supports http:// for NAS_URL".into());
        }
        Ok(Nas(Rc::new(Inner {
            port: uri.port_u16().unwrap_or(if secure { 443 } else { 80 }),
            authority: uri.authority().map(|a| a.to_string()).unwrap_or_default(),
            #[cfg(feature = "tls")]
            tls: if secure { Some(tls(tls_name.unwrap_or_else(|| host.clone()))?) } else { None },
            host,
            idle: RefCell::default(),
            gate: Gate::new(),
            videos: Arc::new(Semaphore::new(2)),
        })))
    }

    /// JSON call. Parameters go in the body so credentials never reach NAS access logs.
    pub async fn call<T: DeserializeOwned + 'static>(&self, params: Params, session: Option<&Session>) -> Result<T, Error> {
        let signed_in = session.is_some();
        let (params, token) = match session {
            Some(s) => (params.set("_sid", &s.sid), s.token.clone()),
            None => (params, String::new()),
        };
        let mut req = Request::post(PATH).header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
        if !token.is_empty() {
            req = req.header("x-syno-token", token);
        }
        let req = self.request(req, params.finish())?;
        let nas = self.clone();
        let reply: Envelope<T> = self
            .0
            .gate
            .run(true, async move {
                let (sender, res) = nas.send(req).await?;
                let status = res.status();
                let body = nas.read(sender, res.into_body()).await?;
                if body.first() != Some(&b'{') {
                    return Err(Error::Nas(status.as_u16().into()));
                }
                serde_json::from_slice(&body).map_err(|e| {
                    eprintln!("[nas] unexpected answer: {e}");
                    Error::Nas(0)
                })
            })
            .await?;
        match reply {
            Envelope { success: true, data: Some(data), .. } => Ok(data),
            Envelope { error, .. } => Err(match error.map_or(0, |e| e.code) {
                code if signed_in && AUTH_CODES.contains(&code) => Error::Auth,
                code => Error::Nas(code),
            }),
        }
    }

    /// DSM sometimes lists a size as ready when its file is missing, so fall back to another.
    pub async fn thumb(&self, space: &Space, id: u64, key: &str, size: &str, session: &Session) -> Result<Picture, Error> {
        let mut error = Error::Nas(404);
        for s in [size].into_iter().chain(["m", "sm", "xl"].into_iter().filter(|s| *s != size)) {
            let params = Params::photos(space, "Thumbnail", 2, "get")
                .set("id", id)
                .text("cache_key", key)
                .text("type", "unit")
                .text("size", s);
            let req = self.download(params, session, None)?;
            let nas = self.clone();
            // Full-size images are what someone is looking at right now.
            let picture = self.0.gate.run(s == "xl", async move {
                let (sender, res) = nas.open(req).await?;
                let mime = text(res.headers(), header::CONTENT_TYPE).unwrap_or("image/jpeg").to_string();
                Ok(Picture { mime, bytes: nas.read(sender, res.into_body()).await? })
            });
            match picture.await {
                Err(e @ Error::Nas(_)) => error = e,
                done => return done,
            }
        }
        Err(error)
    }

    /// Opens a video, or part of one. `quality` is None for the original file.
    pub async fn video(
        &self,
        space: &Space,
        id: u64,
        unit: u64,
        quality: Option<&str>,
        session: &Session,
        range: Option<&str>,
    ) -> Result<Response<Video>, Error> {
        let params = match quality {
            None => Params::photos(space, "Download", 2, "download").set("unit_id", format_args!("[{unit}]")),
            Some(q) => Params::photos(space, "Streaming", 2, "streaming").set("id", id).text("type", "item").text("quality", q),
        };
        let place = self.0.videos.clone().acquire_owned().await.map_err(|_| Error::Busy)?;
        let (sender, res) = self.open(self.download(params, session, range)?).await?;
        Ok(res.map(|body| Video { body, sender: Some(sender), nas: self.clone(), _place: place }))
    }

    fn request(&self, req: hyper::http::request::Builder, body: String) -> Result<Request<Full<Bytes>>, Error> {
        req.header(header::HOST, &self.0.authority).body(Full::new(body.into())).map_err(|_| Error::BadRequest)
    }

    fn download(&self, params: Params, session: &Session, range: Option<&str>) -> Result<Request<Full<Bytes>>, Error> {
        let params = if session.token.is_empty() { params } else { params.set("SynoToken", &session.token) };
        let mut req = Request::get(format!("{PATH}?{}", params.finish())).header(header::COOKIE, format!("id={}", session.sid));
        if let Some(r) = range {
            req = req.header(header::RANGE, r);
        }
        self.request(req, String::new())
    }

    /// Send a request for a file, turning DSM's various ways of failing into errors.
    async fn open(&self, req: Request<Full<Bytes>>) -> Result<(Sender, Response<Incoming>), Error> {
        let (sender, res) = self.send(req).await?;
        let mime = text(res.headers(), header::CONTENT_TYPE).unwrap_or_default();
        // Most failures are 200 with JSON.
        if mime.contains("json") {
            let body = self.read(sender, res.into_body()).await?;
            let code =
                serde_json::from_slice::<Envelope<serde::de::IgnoredAny>>(&body).ok().and_then(|e| e.error).map_or(0, |e| e.code);
            return Err(if AUTH_CODES.contains(&code) { Error::Auth } else { Error::Nas(code) });
        }
        // A missing file comes back as an HTML page. Never let that be cached as an image.
        if res.status() >= StatusCode::BAD_REQUEST || mime.contains("text/html") {
            let status = res.status().as_u16().into();
            self.read(sender, res.into_body()).await?;
            return Err(Error::Nas(status));
        }
        Ok((sender, res))
    }

    async fn send(&self, req: Request<Full<Bytes>>) -> Result<(Sender, Response<Incoming>), Error> {
        while let Some(mut sender) = self.take() {
            if sender.ready().await.is_err() {
                continue;
            }
            match silence(sender.send_request(req.clone())).await? {
                Ok(res) => return Ok((sender, res)),
                // The NAS may close an idle connection just as it's reused.
                Err(e) if e.is_canceled() || e.is_incomplete_message() || e.is_closed() => {}
                Err(e) => return Err(unreachable(e)),
            }
        }
        let mut sender = timeout(CONNECT, self.connect()).await.map_err(|_| Error::Unreachable("NAS didn't answer".into()))??;
        let res = silence(sender.send_request(req)).await?.map_err(unreachable)?;
        Ok((sender, res))
    }

    async fn read(&self, sender: Sender, mut body: Incoming) -> Result<Bytes, Error> {
        let mut out = BytesMut::with_capacity(body.size_hint().exact().unwrap_or(0).min(4 << 20) as usize);
        while let Some(frame) = silence(body.frame()).await? {
            if let Ok(data) = frame.map_err(unreachable)?.into_data() {
                out.extend_from_slice(&data);
            }
        }
        self.keep(sender);
        Ok(out.freeze())
    }

    fn take(&self) -> Option<Sender> {
        let mut idle = self.0.idle.borrow_mut();
        idle.retain(|s| !s.is_closed());
        idle.pop()
    }

    fn keep(&self, sender: Sender) {
        let mut idle = self.0.idle.borrow_mut();
        if !sender.is_closed() && idle.len() < MAX_IDLE {
            idle.push(sender);
        }
    }

    async fn connect(&self) -> Result<Sender, Error> {
        let tcp = TcpStream::connect((self.0.host.as_str(), self.0.port)).await.map_err(unreachable)?;
        let _ = tcp.set_nodelay(true);
        #[cfg(feature = "tls")]
        if let Some((connector, name)) = &self.0.tls {
            let stream = connector.connect(name.clone(), tcp).await.map_err(unreachable)?;
            let (sender, conn) = handshake(TokioIo::new(stream)).await.map_err(unreachable)?;
            spawn_local(conn);
            return Ok(sender);
        }
        let (sender, conn) = handshake(TokioIo::new(tcp)).await.map_err(unreachable)?;
        spawn_local(conn);
        Ok(sender)
    }
}

#[cfg(feature = "tls")]
fn tls(name: String) -> Result<(tokio_rustls::TlsConnector, tokio_rustls::rustls::pki_types::ServerName<'static>), String> {
    use tokio_rustls::rustls::{ClientConfig, RootCertStore};
    let roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let provider = Arc::new(tokio_rustls::rustls::crypto::aws_lc_rs::default_provider());
    let builder =
        ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().map_err(|e| e.to_string())?;
    let config = builder.with_root_certificates(roots).with_no_client_auth();
    let name = name.try_into().map_err(|_| "NAS_TLS_NAME isn't a valid hostname")?;
    Ok((Arc::new(config).into(), name))
}

fn unreachable(e: impl Display) -> Error {
    Error::Unreachable(e.to_string())
}

async fn silence<T>(work: impl Future<Output = T>) -> Result<T, Error> {
    timeout(SILENCE, work).await.map_err(|_| Error::Unreachable("NAS timed out".into()))
}

pub fn text(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name)?.to_str().ok()
}

/// A video on its way through. Its connection goes back in the pool only if it's read to the end.
pub struct Video {
    body: Incoming,
    sender: Option<Sender>,
    nas: Nas,
    _place: OwnedSemaphorePermit,
}

impl Body for Video {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        if let Poll::Ready(None) = frame
            && let Some(s) = self.sender.take()
        {
            self.nas.keep(s);
        }
        frame
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_well_formed_albums_are_accepted() {
        assert_eq!(Space::parse("shared"), Space::Shared);
        assert_eq!(Space::parse("album:12"), Space::Album("12".into()));
        assert_eq!(Space::parse("share:aB_-9"), Space::Share("aB_-9".into()));
        for bad in ["", "nope", "album:", "album:1x", "album:1234567890123456", "share:", "share:a\"b", "share:a&b"] {
            assert_eq!(Space::parse(bad), Space::Personal, "{bad}");
        }
    }

    #[test]
    fn values_are_encoded() {
        let p = Params::photos(&Space::Share("x".into()), "Thumbnail", 2, "get").set("passwd", "a&b=c d");
        assert_eq!(p.finish(), "api=SYNO.Foto.Thumbnail&version=2&method=get&passphrase=%22x%22&passwd=a%26b%3Dc+d");
    }
}
