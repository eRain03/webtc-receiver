# webtc receiver

接听端的桌面版：一个 Rust 程序，内嵌接听端网页 + 本地 MediaMTX，点「推流」就给出 RTMP 拉流地址。

## 用

1. 解压后双击 `webtc-receiver.exe`。
2. 输入密码 `Underwood` 进入。
3. 「创建通话」拿到 4 位接听码，发送端在 `https://<服务器>/join` 输入同一个码。
4. 接通后点「推流」：
   - 程序挑空闲端口启动自带的 MediaMTX；
   - 网页把收到的那一路画面用 WHIP 推给它；
   - 界面上出现 `rtmp://127.0.0.1:<端口>/live/stream`，点「复制」丢给 OBS / VLC / ffplay 就行。
     OBS 媒体源把整条填进去；需要拆两栏的工具：服务器 `rtmp://127.0.0.1:<端口>/live`，串流密钥 `stream`。
5. 再点一次「推流」（或挂断、关窗口）会停掉 MediaMTX。

## 接听服务器

程序只负责接听端，建码/信令是另一台 Node 服务（线上：`wss://webrtc.erain.xin/ws`）。地址按这个顺序取：

1. 程序里填的（连不上时首页会弹出地址框，保存在 localStorage）
2. 命令行 `--server wss://host/ws`
3. 环境变量 `WEBTC_SERVER`
4. 同目录 `config.json` 的 `{"server": "..."}`
5. 默认 `wss://webrtc.erain.xin/ws`

连不上不会只转圈：界面直接显示当前地址和输入框，改完点「保存并重连」，不用改文件重启。

`wss://` 的证书必须是系统信任的（自签名证书 WebView2 会直接拒绝握手），线上用 Let's Encrypt 签的就没问题。

## 画面卡片

通话画面是一张固定 4:3 的圆角卡片，视频用 `object-fit: cover` 填满，不再有左右黑边；两端用同一比例裁切，所以接听端拖动的遮罩圈在手机上行完全对得上（坐标是按视频帧归一化后同步的）。

## 录制（只在本机）

接收端通话界面右上角「录制」→ 再点一次停止，**一次录制一个文件**，存在本机：

- Windows：`%USERPROFILE%\Videos\webtc-recordings\webtc-YYYYMMDD-HHMMSS.mp4`
- Linux / macOS：`~/Videos/webtc-recordings/`，没有 Videos 目录就放家目录

优先 MP4（H.264 + Opus）；浏览器不支持 avc1 录制时退回 WebM。停止后界面上会显示完整路径，可一键复制。

**录制和推流都不含白色圆圈遮罩**：两者都直接取 `RTCPeerConnection` 收到的原始 `MediaStream`，遮罩只是 DOM 上的引导层，永远进不了流。

## 编码

- 通话链路和 WHIP 推流都强制 **H.264**（`setCodecPreferences`，浏览器没有 H.264 时才回退默认）。
- RTMP 输出因此固定是 H.264，OBS/ffmpeg 兼容性最好。

## 端口怎么挑的

不写死端口，每次推流现场挑：`127.0.0.1:0` 让系统分配一个当前没人用的 TCP 端口，UDP 同理，然后写进临时目录的 `mediamtx.yml`。所以

- 不会和机器上已开的 8787 / 8889 / 1935 之类打架；
- 端口都在临时端口段（Linux 32768+，Windows 49152+），本身就属于「非常规端口」；
- MediaMTX 只监听 `127.0.0.1`，RTSP/SRT/HLS/API 全部关掉，只留 WHIP + RTMP。

## RTMP 说明

- 输出是 **H.264 视频**。WebRTC 那边是 Opus 音频，MediaMTX 不转码，RTMP 装不下 Opus，所以拉流里只有画面（OBS 里表现为无音轨）。
- OBS：媒体源 → 勾「本地文件」→ 取消勾选，输入 `rtmp://127.0.0.1:<端口>/live/stream`。
- **必须先点「推流」再拉流**：没有发布者时这条 path 不存在，拉流会直接报错；每次推流会重新挑端口，地址以界面显示为准。
- 分辨率由发送端码流决定，通常 480×270 → 960×540 自适应。

## 自己构建

```bash
# 需要把目标平台的 MediaMTX 放到 vendor/mediamtx.bin（Windows 用 mediamtx.exe）
cargo build --release
```

目录里带 `.github/workflows/build.yml`：推到 GitHub 后由 Actions 在 Windows 上拉 MediaMTX、编译、打成 zip 发 Release。

调试可以用 `--no-window`：只起本地 HTTP 服务不开窗口，用浏览器打开控制台打印的地址。

## 安全

密码是写在页面里的静态口令（比对 SHA-256），只防误入，不防逆向；程序只监听 127.0.0.1，不要把它暴露到公网。
