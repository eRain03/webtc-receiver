use std::sync::Arc;

use tiny_http::{Header, Method, Request, Response};

use std::io::Read;

use crate::assets;
use crate::mediamtx::Manager;
use crate::record::Recorder;

pub struct Runtime {
    pub ws: String,
    pub recorder: Arc<Recorder>,
}

pub fn serve(server: tiny_http::Server, manager: Arc<Manager>, runtime: Runtime) {
    for request in server.incoming_requests() {
        handle(request, &manager, &runtime);
    }
}

fn handle(mut request: Request, manager: &Manager, runtime: &Runtime) {
    let method = request.method().clone();
    let raw = request.url().to_string();
    if !path_starts_with_api(&raw) {
        println!("[http] {raw}");
    }
    let (path, query) = match raw.split_once('?') {
        Some((path, query)) => (path, query),
        None => (raw.as_str(), ""),
    };

    match (method, path) {
        (Method::Get, "/") => text(request, "text/html; charset=utf-8", assets::INDEX),
        (Method::Get, "/style.css") => text(request, "text/css; charset=utf-8", assets::STYLE),
        (Method::Get, "/receiver.js") => text(request, "text/javascript; charset=utf-8", assets::RECEIVER_JS),
        (Method::Get, "/rtc.js") => text(request, "text/javascript; charset=utf-8", assets::RTC_JS),
        (Method::Get, "/mask.js") => text(request, "text/javascript; charset=utf-8", assets::MASK_JS),
        (Method::Get, "/whip.js") => text(request, "text/javascript; charset=utf-8", assets::WHIP_JS),
        (Method::Get, "/runtime.js") => {
            let script = format!("window.WEBTC = {};\n", serde_json::json!({ "ws": runtime.ws, "version": env!("CARGO_PKG_VERSION") }));
            text(request, "text/javascript; charset=utf-8", &script)
        }
        (Method::Post, "/api/publish") => match manager.start() {
            Ok(endpoint) => json(
                request,
                200,
                serde_json::json!({ "whip": endpoint.whip, "rtmp": endpoint.rtmp }).to_string(),
            ),
            Err(error) => json(request, 500, serde_json::json!({ "error": error }).to_string()),
        },
        (Method::Post, "/api/record/start") => {
            let ext = query_param(query, "ext").unwrap_or("webm");
            let name = query_param(query, "name").unwrap_or("");
            match runtime.recorder.start(ext, name) {
                Ok(path) => json(
                    request,
                    200,
                    serde_json::json!({ "path": path.display().to_string() }).to_string(),
                ),
                Err(error) => json(request, 500, serde_json::json!({ "error": error }).to_string()),
            }
        }
        (Method::Post, "/api/record/chunk") => {
            let mut body = Vec::new();
            let read = {
                let mut reader = request.as_reader();
                reader.take(64 * 1024 * 1024).read_to_end(&mut body).is_ok()
            };
            if !read {
                return json(request, 400, "{\"error\":\"读取失败\"}".to_string());
            }
            match runtime.recorder.append(&body) {
                Ok(bytes) => json(request, 200, serde_json::json!({ "bytes": bytes }).to_string()),
                Err(error) => json(request, 400, serde_json::json!({ "error": error }).to_string()),
            }
        }
        (Method::Post, "/api/record/stop") => {
            let (path, bytes) = runtime.recorder.stop();
            match path {
                Some(path) => json(
                    request,
                    200,
                    serde_json::json!({ "path": path.display().to_string(), "bytes": bytes }).to_string(),
                ),
                None => json(request, 400, "{\"error\":\"当前没有在录制\"}".to_string()),
            }
        }
        (Method::Get, "/api/record/status") => {
            let path = runtime.recorder.current();
            let body = match path {
                Some(path) => serde_json::json!({ "recording": true, "path": path.display().to_string() }),
                None => serde_json::json!({ "recording": false }),
            };
            json(request, 200, body.to_string())
        }
        (Method::Get, "/api/log") => {
            let lines = query_param(query, "lines")
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(300)
                .min(3000);
            let path = crate::mediamtx::log_path();
            let raw = std::fs::read_to_string(&path).unwrap_or_default();
            let mut tail: Vec<&str> = raw.lines().rev().take(lines).collect();
            tail.reverse();
            let body = format!("{}\n{}", path.display(), tail.join("\n"));
            text(request, "text/plain; charset=utf-8", &body);
        }
        (Method::Post, "/api/stop") => {
            manager.stop();
            json(request, 200, "{\"ok\":true}".to_string());
        }
        (Method::Get, "/api/status") => match manager.current() {
            Some(endpoint) => json(
                request,
                200,
                serde_json::json!({ "running": true, "whip": endpoint.whip, "rtmp": endpoint.rtmp }).to_string(),
            ),
            None => json(request, 200, "{\"running\":false}".to_string()),
        },
        _ => json(request, 404, "{\"error\":\"not found\"}".to_string()),
    }
}

fn text(request: Request, content_type: &str, body: &str) {
    let response = Response::from_string(body)
        .with_header(header("content-type", content_type))
        .with_header(header("cache-control", "no-store"));
    let _ = request.respond(response);
}

fn json(request: Request, status: u16, body: String) {
    let response = Response::from_string(body)
        .with_status_code(status)
        .with_header(header("content-type", "application/json; charset=utf-8"))
        .with_header(header("cache-control", "no-store"));
    let _ = request.respond(response);
}

fn path_starts_with_api(url: &str) -> bool {
    url.starts_with("/api/")
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        if name == key { Some(value) } else { None }
    })
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}
