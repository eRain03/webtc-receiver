use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

pub struct Recorder {
    inner: Mutex<Option<Session>>,
}

struct Session {
    file: File,
    path: PathBuf,
    bytes: u64,
}

impl Recorder {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    /// ext 只允许 webm / mp4；name 由前端按本地时间生成，非法就用时间戳兜底
    pub fn start(&self, ext: &str, name: &str) -> Result<PathBuf, String> {
        let ext = match ext {
            "mp4" => "mp4",
            _ => "webm",
        };
        let dir = recordings_dir()?;
        fs::create_dir_all(&dir).map_err(|e| format!("创建录制目录失败：{e}"))?;
        let stem = if valid_stem(name) {
            name.to_string()
        } else {
            fallback_stem()
        };
        let path = dir.join(format!("webtc-{stem}.{ext}"));
        let file = File::create(&path).map_err(|e| format!("创建文件失败：{e}"))?;
        *self.inner.lock().unwrap() = Some(Session {
            file,
            path: path.clone(),
            bytes: 0,
        });
        Ok(path)
    }

    pub fn append(&self, data: &[u8]) -> Result<u64, String> {
        let mut guard = self.inner.lock().unwrap();
        let session = guard.as_mut().ok_or("当前没有在录制")?;
        session
            .file
            .write_all(data)
            .map_err(|e| format!("写文件失败：{e}"))?;
        session.bytes += data.len() as u64;
        Ok(session.bytes)
    }

    pub fn stop(&self) -> (Option<PathBuf>, u64) {
        let mut guard = self.inner.lock().unwrap();
        match guard.take() {
            Some(mut session) => {
                let _ = session.file.flush();
                let _ = session.file.sync_all();
                (Some(session.path), session.bytes)
            }
            None => (None, 0),
        }
    }

    pub fn current(&self) -> Option<PathBuf> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|s| s.path.clone()))
    }
}

pub fn recordings_dir() -> Result<PathBuf, String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "找不到用户目录".to_string())?;
    let base = PathBuf::from(home);
    let videos = base.join("Videos");
    let root = if videos.is_dir() { videos } else { base };
    Ok(root.join("webtc-recordings"))
}

fn valid_stem(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() != 15 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let digit = byte.is_ascii_digit();
        let allowed_dash = (*byte == b'-') && index == 8;
        if !digit && !allowed_dash {
            return false;
        }
    }
    true
}

fn fallback_stem() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}
