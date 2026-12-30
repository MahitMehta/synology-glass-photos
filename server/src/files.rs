//! Serves the built interface.

use bytes::Bytes;
use hyper::header::{self, HeaderMap};
use hyper::{Method, Response, StatusCode};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Every file that may be served, listed once at start. Nothing else can be reached.
pub struct Files(HashMap<String, PathBuf>);

impl Files {
    pub fn new(root: &Path) -> Self {
        let mut files = HashMap::new();
        list(root, "", &mut files);
        if files.is_empty() {
            println!("No built interface found: serving the API only.");
        }
        Files(files)
    }

    pub fn get(&self, method: &Method, path: &str, headers: &HeaderMap) -> Response<Bytes> {
        let name = if path == "/" { "/index.html" } else { path };
        let br = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("br"));
        let br = if br { self.0.get(&format!("{name}.br")) } else { None };
        // Small and rarely read, so there's no point keeping them in memory.
        let found = br.or_else(|| self.0.get(name)).filter(|_| matches!(*method, Method::GET | Method::HEAD));
        let Some(bytes) = found.and_then(|p| std::fs::read(p).ok()) else {
            let mut res = Response::new(Bytes::new());
            *res.status_mut() = StatusCode::NOT_FOUND;
            return res;
        };
        let forever = name.starts_with("/_next/static/");
        let mut res = Response::builder()
            .header(header::CONTENT_TYPE, mime(name))
            .header(header::CACHE_CONTROL, if forever { "public, max-age=31536000, immutable" } else { "no-cache" })
            .header(header::VARY, "accept-encoding");
        if br.is_some() {
            res = res.header(header::CONTENT_ENCODING, "br");
        }
        res.body(bytes.into()).unwrap_or_default()
    }
}

fn list(dir: &Path, prefix: &str, out: &mut HashMap<String, PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let (path, name) = (entry.path(), format!("{prefix}/{}", entry.file_name().to_string_lossy()));
        if path.is_dir() {
            list(&path, &name, out);
        } else {
            out.insert(name, path);
        }
    }
}

fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}
