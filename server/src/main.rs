//! Serves the built interface and the API, using as little memory as possible: one thread, and
//! nothing kept that can be passed straight through.

mod api;
mod files;
mod gate;
mod nas;

use files::Files;
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use nas::Nas;
use std::convert::Infallible;
use std::env::var;
use std::rc::Rc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::task::{LocalSet, spawn_local};

#[derive(Debug)]
pub enum Error {
    /// The browser sent something invalid.
    BadRequest,
    /// Not signed in, or the session ended.
    Auth,
    /// The NAS answered with this error code.
    Nas(i64),
    /// The NAS didn't answer.
    Unreachable(String),
    /// Not asked, to give the NAS a rest.
    Busy,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let setting = |name: &str| var(name).ok().filter(|v| !v.is_empty());
    let host = setting("HOST").unwrap_or("127.0.0.1".into());
    let port: u16 = setting("PORT").unwrap_or("3210".into()).parse()?;
    let public = std::env::current_exe()?.with_file_name("public");

    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    LocalSet::new().block_on(&runtime, async {
        let nas = Nas::new(&setting("NAS_URL").unwrap_or("http://127.0.0.1:5000".into()), setting("NAS_TLS_NAME"))?;
        let files = Rc::new(Files::new(&public));
        let listener = TcpListener::bind((host.as_str(), port)).await?;
        println!("Listening on http://{host}:{port}");
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                // Out of file handles, most likely. Let some close.
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let _ = socket.set_nodelay(true);
            let (nas, files) = (nas.clone(), files.clone());
            let service = service_fn(move |req| respond(req, nas.clone(), files.clone()));
            // Errors here only mean the browser went away.
            spawn_local(hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket), service));
        }
    })
}

async fn respond(req: Request<Incoming>, nas: Nas, files: Rc<Files>) -> Result<Response<api::Content>, Infallible> {
    let mut res = if req.uri().path().starts_with("/api/") {
        api::handle(req, nas).await
    } else {
        files.get(req.method(), req.uri().path(), req.headers()).map(Into::into)
    };
    let headers = res.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    Ok(res)
}
