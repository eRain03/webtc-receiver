#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assets;
mod mediamtx;
mod record;
mod server;

use std::sync::Arc;
use std::time::Duration;

use mediamtx::Manager;

fn main() {
    // WebKitGTK 在部分驱动/合成器下会白屏，关掉 dmabuf 渲染与合成，必须在创建窗口前设置
    #[cfg(target_os = "linux")]
    {
        // 单线程阶段设置环境变量，安全
        unsafe {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }

    let args: Vec<String> = std::env::args().collect();
    let no_window = args.iter().any(|arg| arg == "--no-window");
    let browser_mode = args.iter().any(|arg| arg == "--browser");
    let ws = arg_value(&args, "--server").unwrap_or_else(mediamtx::default_server);

    let manager = Arc::new(Manager::new());
    let recorder = Arc::new(record::Recorder::new());

    let http = match tiny_http::Server::http("127.0.0.1:0") {
        Ok(server) => server,
        Err(error) => {
            eprintln!("本地服务启动失败：{error}");
            return;
        }
    };
    let port = match http.server_addr() {
        tiny_http::ListenAddr::IP(addr) => addr.port(),
        _ => 0,
    };
    let url = format!("http://127.0.0.1:{port}/");

    println!("接听端：{url}");
    println!("接听服务器：{ws}");

    {
        let manager = manager.clone();
        let runtime = server::Runtime { ws, recorder };
        std::thread::spawn(move || server::serve(http, manager, runtime));
    }

    if no_window {
        // 无窗口模式：只为本地调试/自动化用
        park();
    }

    if browser_mode {
        // 兼容模式：不用内嵌 WebView，直接交给系统浏览器
        open_browser(&url);
        park();
    }

    run_window(&url, manager);
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    for (index, arg) in args.iter().enumerate() {
        if arg == name {
            return args.get(index + 1).cloned();
        }
        if let Some(value) = arg.strip_prefix(&format!("{name}=")) {
            return Some(value.to_string());
        }
    }
    None
}

fn run_window(url: &str, manager: Arc<Manager>) {
    let event_loop = tao::event_loop::EventLoop::new();

    let window = match tao::window::WindowBuilder::new()
        .with_title(concat!("接听端 v", env!("CARGO_PKG_VERSION")))
        .with_inner_size(tao::dpi::LogicalSize::new(1180.0, 860.0))
        .build(&event_loop)
    {
        Ok(window) => window,
        Err(error) => {
            eprintln!("窗口创建失败：{error}");
            open_browser(url);
            park();
        }
    };

    let webview = match wry::WebViewBuilder::new().with_url(url).build(&window) {
        Ok(webview) => webview,
        Err(error) => {
            // 没有 WebView 运行时（或平台不支持）时退回系统浏览器
            eprintln!("WebView 创建失败：{error}");
            open_browser(url);
            park();
        }
    };

    event_loop.run(move |event, _, control_flow| {
        // 保证窗口与 webview 活到事件循环结束
        let _ = (&window, &webview);
        *control_flow = tao::event_loop::ControlFlow::Wait;

        if let tao::event::Event::WindowEvent {
            event: tao::event::WindowEvent::CloseRequested,
            ..
        } = event
        {
            manager.stop();
            *control_flow = tao::event_loop::ControlFlow::Exit;
        }
    });
}

fn open_browser(url: &str) {
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd").args(["/C", "start", "", url]).spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
}

fn park() -> ! {
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}
