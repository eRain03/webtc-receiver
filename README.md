# webtc receiver

接听端的桌面版：一个 Rust 程序，内嵌接听端网页 + 本地 MediaMTX，点「推流」就给出 RTMP 拉流地址。

## 用

1. 解压后双击 `webtc-receiver.exe`。
2. 输入密码 `Underwood` 进入。
3. 「创建通话」拿到 4 位接听码，发送端在 `https://<服务器>/join` 输入同一个码。
4. 接通后点「推流」：
   - 程序挑空闲端口启动自带的 MediaMTX；
   - 网页把收到的那一路画面用 WHIP 推给它；
   - 界面上出现 `rtmp://127.0.0.1:<端口>/live`，点「复制」丢给 OBS / VLC / ffplay 就行。
5. 再点一次「推流」（或挂断、关窗口）会停掉 MediaMTX。

## 接听服务器

程序只负责接听端，建码/信令还是那台 Node 服务。地址按这个顺序取：

1. 命令行 `--server ws://host:8787/ws`
2. 环境变量 `WEBTC_SERVER`
3. 同目录 `config.json` 的 `{"server": "..."}`
4. 默认 `ws://127.0.0.1:8788/ws`（服务就在本机时开箱即用）

`wss://` 的话证书必须是设备信任的（自签名证书 WebView2 会直接拒握手）。

## 端口怎么挑的

不写死端口，每次推流现场挑：`127.0.0.1:0` 让系统分配一个当前没人用的 TCP 端口，UDP 同理，然后写进临时目录的 `mediamtx.yml`。所以

- 不会和机器上已开的 8787 / 8889 / 1935 之类打架；
- 端口都在临时端口段（Linux 32768+，Windows 49152+），本身就属于「非常规端口」；
- MediaMTX 只监听 `127.0.0.1`，RTSP/SRT/HLS/API 全部关掉，只留 WHIP + RTMP。

## RTMP 说明

- 输出是 **H.264 视频**。WebRTC 那边是 Opus 音频，MediaMTX 不转码，RTMP 装不下 Opus，所以拉流里只有画面（OBS 里表现为无音轨）。
- OBS：媒体源 → 勾「本地文件」→ 取消勾选，输入 `rtmp://127.0.0.1:<端口>/live`。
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
