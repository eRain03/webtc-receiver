use std::fs;
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::assets;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone)]
pub struct Endpoint {
    pub whip: String,
    pub rtmp: String,
}

pub struct Manager {
    child: Mutex<Option<Child>>,
    current: Mutex<Option<Endpoint>>,
}

impl Manager {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
            current: Mutex::new(None),
        }
    }

    pub fn current(&self) -> Option<Endpoint> {
        self.current.lock().ok().and_then(|guard| guard.clone())
    }

    /// 起一个 MediaMTX：端口全部现场挑空闲的，返回 WHIP / RTMP 地址
    pub fn start(&self) -> Result<Endpoint, String> {
        let mut guard = self.child.lock().map_err(|_| "锁坏了".to_string())?;

        // 已有实例还活着就直接复用
        if let Some(child) = guard.as_mut() {
            if child.try_wait().ok().flatten().is_none() {
                if let Some(endpoint) = self.current() {
                    return Ok(endpoint);
                }
            }
        }
        if let Some(mut old) = guard.take() {
            let _ = old.kill();
            let _ = old.wait();
        }
        *self.current.lock().unwrap() = None;

        let whip_port = free_tcp_port().map_err(|e| format!("挑选端口失败：{e}"))?;
        let rtmp_port = free_tcp_port().map_err(|e| format!("挑选端口失败：{e}"))?;
        let udp_port = free_udp_port().map_err(|e| format!("挑选端口失败：{e}"))?;

        let dir = work_dir();
        fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
        let config = dir.join("mediamtx.yml");
        fs::write(&config, config_yaml(whip_port, rtmp_port, udp_port))
            .map_err(|e| format!("写配置失败：{e}"))?;

        let binary = ensure_binary()?;
        let mut command = Command::new(&binary);
        command
            .arg(&config)
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // MediaMTX 默认把日志写到 stdout，这里把 stdout/stderr 都落到文件
        if let Ok(log) = fs::File::create(dir.join("mediamtx.log")) {
            if let Ok(err) = log.try_clone() {
                command.stdout(Stdio::from(log)).stderr(Stdio::from(err));
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command.spawn().map_err(|e| format!("启动 MediaMTX 失败：{e}"))?;

        // 等 WHIP 端口起来
        let endpoint = Endpoint {
            whip: format!("http://127.0.0.1:{whip_port}/live/stream/whip"),
            rtmp: format!("rtmp://127.0.0.1:{rtmp_port}/live/stream"),
        };
        let address = format!("127.0.0.1:{whip_port}");
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "MediaMTX 启动即退出（{status}）：{}",
                    log_tail(&dir, 3)
                ));
            }
            if let Ok(addr) = address.parse() {
                if TcpStream::connect_timeout(&addr, Duration::from_millis(120)).is_ok() {
                    *guard = Some(child);
                    *self.current.lock().unwrap() = Some(endpoint.clone());
                    return Ok(endpoint);
                }
            }
            std::thread::sleep(Duration::from_millis(80));
        }

        let _ = child.kill();
        Err(format!("MediaMTX 在 8 秒内没有就绪：{}", log_tail(&dir, 3)))
    }

    pub fn stop(&self) {
        *self.current.lock().unwrap() = None;
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for Manager {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn default_server() -> String {
    if let Ok(value) = std::env::var("WEBTC_SERVER") {
        let value = value.trim().to_string();
        if !value.is_empty() {
            return value;
        }
    }
    if let Some(value) = config_file() {
        return value;
    }
    "wss://webrtc.erain.xin/ws".to_string()
}

fn config_file() -> Option<String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.to_path_buf());
        }
    }
    if let Ok(dir) = std::env::current_dir() {
        dirs.push(dir);
    }

    for dir in dirs {
        let text = match fs::read_to_string(dir.join("config.json")) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let value: serde_json::Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if let Some(server) = value.get("server").and_then(|v| v.as_str()) {
            if !server.trim().is_empty() {
                return Some(server.trim().to_string());
            }
        }
    }
    None
}

fn work_dir() -> PathBuf {
    std::env::temp_dir().join("webtc-receiver")
}

pub fn log_path() -> PathBuf {
    work_dir().join("mediamtx.log")
}

fn log_tail(dir: &std::path::Path, lines: usize) -> String {
    let text = fs::read_to_string(dir.join("mediamtx.log")).unwrap_or_default();
    let mut tail: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .rev()
        .take(lines)
        .collect();
    tail.reverse();
    if tail.is_empty() {
        "（日志为空）".to_string()
    } else {
        tail.join(" | ")
    }
}

fn free_tcp_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

fn free_udp_port() -> std::io::Result<u16> {
    let socket = UdpSocket::bind(("127.0.0.1", 0))?;
    Ok(socket.local_addr()?.port())
}

fn ensure_binary() -> Result<PathBuf, String> {
    let dir = work_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
    let name = if cfg!(windows) { "mediamtx.exe" } else { "mediamtx" };
    let path = dir.join(name);

    let fresh = match fs::metadata(&path) {
        Ok(meta) => meta.len() == assets::MEDIAMTX.len() as u64,
        Err(_) => false,
    };
    if !fresh {
        fs::write(&path, assets::MEDIAMTX).map_err(|e| format!("释放 MediaMTX 失败：{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o755));
        }
    }
    Ok(path)
}

fn config_yaml(whip: u16, rtmp: u16, udp: u16) -> String {
    format!(
        "logLevel: debug\n\
api: false\n\
metrics: false\n\
pprof: false\n\
playback: false\n\
rtsp: false\n\
rtmp: true\n\
rtmpAddress: 127.0.0.1:{rtmp}\n\
rtmpEncryption: 'no'\n\
hls: false\n\
srt: false\n\
moq: false\n\
webrtc: true\n\
webrtcAddress: 127.0.0.1:{whip}\n\
webrtcEncryption: false\n\
webrtcAllowOrigins: ['*']\n\
webrtcLocalUDPAddress: 127.0.0.1:{udp}\n\
webrtcLocalTCPAddress: ''\n\
webrtcIPsFromInterfaces: false\n\
webrtcAdditionalHosts: [127.0.0.1]\n\
paths:\n  all_others:\n"
    )
}
