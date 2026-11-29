pub const INDEX: &str = include_str!("../web/index.html");
pub const STYLE: &str = include_str!("../web/style.css");
pub const RECEIVER_JS: &str = include_str!("../web/receiver.js");
pub const RTC_JS: &str = include_str!("../web/rtc.js");
pub const MASK_JS: &str = include_str!("../web/mask.js");
pub const WHIP_JS: &str = include_str!("../web/whip.js");

/// 随程序打包的 MediaMTX 可执行文件（构建时按平台替换同名文件）
pub const MEDIAMTX: &[u8] = include_bytes!("../vendor/mediamtx.bin");
