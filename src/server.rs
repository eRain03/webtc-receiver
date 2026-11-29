use std::sync::Arc;

use tiny_http::{Header, Method, Request, Response};

use crate::assets;
use crate::mediamtx::Manager;

pub struct Runtime {
    pub ws: String,
}

pub fn serve(server: tiny_http::Server, manager: Arc<Manager>, runtime: Runtime) {
    for request in server.incoming_requests() {
        handle(request, &manager, &runtime);
    }
}

fn handle(request: Request, manager: &Manager, runtime: &Runtime) {
    let method = request.method().clone();
    let url = request.url().to_string();

    match (method, url.as_str()) {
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

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("valid header")
}
