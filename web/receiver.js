import { Link, stateText, playRemote } from '/rtc.js';
import { clamp, frameBox, maskToBox, pointToFrame } from '/mask.js';
import { WhipPublisher } from '/whip.js';

const $ = (sel) => document.querySelector(sel);

const RUNTIME = window.WEBTC || {};
const VERSION = RUNTIME.version || '';
const GATE_HASH = '08348093b3d8e0b35e570fe8ff3d8a0695dc4eeeaa8a2b3bcf78d99b481558b1';

const ui = {
  gate: $('#gate'),
  gateMsg: $('#gateMsg'),
  pw: $('#pw'),
  ver: $('#ver'),
  enter: $('#enter'),
  home: $('#home'),
  lobby: $('#lobby'),
  call: $('#call'),
  viewer: $('#viewer'),
  area: $('#area'),
  create: $('#create'),
  cancel: $('#cancel'),
  hangup: $('#hangup'),
  code: $('#code'),
  homeMsg: $('#homeMsg'),
  lobbyMsg: $('#lobbyMsg'),
  remote: $('#remote'),
  mask: $('#mask'),
  badge: $('#badge'),
  instruction: $('#instruction'),
  controls: $('#controls'),
  push: $('#push'),
  pushLabel: $('#pushLabel'),
  serverBox: $('#serverBox'),
  serverInput: $('#serverInput'),
  serverSave: $('#serverSave'),
  rtmp: $('#rtmp'),
  rtmpLabel: $('#rtmpLabel'),
  rtmpUrl: $('#rtmpUrl'),
  copyRtmp: $('#copyRtmp'),
  record: $('#record'),
  recordLabel: $('#recordLabel'),
  rec: $('#rec'),
  recPath: $('#recPath'),
  logBtn: $('#logBtn'),
  logBox: $('#logBox'),
  logText: $('#logText'),
  logCopy: $('#logCopy'),
  logClose: $('#logClose'),
  copyRec: $('#copyRec'),
};

const END_TEXT = {
  left: '对方已离开',
  cancelled: '',
  replaced: '',
};

const COMMANDS = { left: '左摇头', right: '右摇头', open: '张嘴' };
const MASK_DEFAULT = { u: 0.5, v: 0.45, r: 0.2 };

let ws = null;
let link = null;
let view = 'home';
let wantCreate = false;
let retry = 0;

let mask = { ...MASK_DEFAULT };
let command = null;
let drag = null;
let queued = false;

let publisher = null;
let mediaRunning = false;
let inboundFps = 0;
let pushFps = -1;
let pushWatchdog = 0;
let canvasPump = null;

const SERVER_KEY = 'webtc-server';
let wsUrl = localStorage.getItem(SERVER_KEY) || RUNTIME.ws || '';
let failures = 0;
let everOpen = false;
let serverBoxShown = false;

/* ---------- 密码门 ---------- */

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function unlock() {
  const value = ui.pw.value.trim();
  if (!value) return;
  let ok = false;
  try {
    ok = (await sha256Hex(value)) === GATE_HASH;
  } catch {
    ui.gateMsg.textContent = '当前环境不支持密码校验';
    return;
  }
  if (!ok) {
    ui.gateMsg.textContent = '密码不正确';
    ui.pw.value = '';
    ui.pw.focus();
    return;
  }
  sessionStorage.setItem('webtc-auth', '1');
  start();
}

function start() {
  ui.gate.classList.add('hidden');
  ui.home.classList.remove('hidden');
  if (!wsUrl) {
    ui.homeMsg.textContent = '请填写接听服务器地址';
    setServerBox(true);
    return;
  }
  connect();
}

function setServerBox(visible) {
  if (visible && !serverBoxShown) {
    ui.serverBox.classList.remove('hidden');
    ui.serverInput.value = wsUrl || '';
    ui.serverInput.focus();
    ui.serverInput.select();
  }
  if (!visible) ui.serverBox.classList.add('hidden');
  serverBoxShown = visible;
}

function applyServer(value) {
  const next = String(value || '').trim();
  if (!/^wss?:\/\/\S+$/i.test(next)) {
    ui.homeMsg.textContent = '地址要以 ws:// 或 wss:// 开头';
    return;
  }
  wsUrl = next;
  localStorage.setItem(SERVER_KEY, next);
  failures = 0;
  retry = 0;
  everOpen = false;
  serverBoxShown = false;
  setServerBox(false);
  if (ws) {
    const old = ws;
    ws = null;
    try { old.close(); } catch {}
  }
  if (link) endCall();
  show('home', '正在连接…');
  connect();
}

/* ---------- 遮罩 ---------- */


const CARD_RATIO = 4 / 3;
const CARD_INSET = 14;

// 卡片固定 4:3 并居中，两端取景一致，遮罩才对得上
function fitCard() {
  const area = ui.area.getBoundingClientRect();
  if (!area.width || !area.height) return;
  let width = area.width - CARD_INSET * 2;
  let height = width / CARD_RATIO;
  const maxHeight = area.height - CARD_INSET * 2;
  if (height > maxHeight) {
    height = maxHeight;
    width = height * CARD_RATIO;
  }
  ui.viewer.style.width = `${Math.floor(width)}px`;
  ui.viewer.style.height = `${Math.floor(height)}px`;
}

function renderMask() {
  const { left, top, size } = maskToBox(ui.remote, mask, false);
  if (!size) return;
  const style = ui.mask.style;
  style.left = `${left}px`;
  style.top = `${top}px`;
  style.width = `${size}px`;
  style.height = `${size}px`;
}

const round4 = (n) => Math.round(n * 1e4) / 1e4;

function commit() {
  renderMask();
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    send({ t: 'mask', m: { u: round4(mask.u), v: round4(mask.v), r: round4(mask.r) } });
  });
}

function pointInMask(clientX, clientY) {
  const rect = ui.viewer.getBoundingClientRect();
  const box = maskToBox(ui.remote, mask, false);
  const dx = clientX - rect.left - (box.left + box.size / 2);
  const dy = clientY - rect.top - (box.top + box.size / 2);
  return Math.hypot(dx, dy) <= box.size / 2;
}

ui.viewer.addEventListener('pointerdown', (event) => {
  if (view !== 'call' || !link || event.button !== 0) return;
  if (event.target.closest('.topbar')) return;
  const box = maskToBox(ui.remote, mask, false);
  if (!box.size) return;

  ui.viewer.setPointerCapture(event.pointerId);

  if (event.target.classList.contains('mask-handle')) {
    drag = { id: event.pointerId, mode: 'resize' };
  } else if (pointInMask(event.clientX, event.clientY)) {
    const p = pointToFrame(ui.remote, event.clientX, event.clientY);
    drag = { id: event.pointerId, mode: 'move', du: mask.u - p.u, dv: mask.v - p.v };
  } else {
    const p = pointToFrame(ui.remote, event.clientX, event.clientY);
    mask.u = p.u;
    mask.v = p.v;
    drag = { id: event.pointerId, mode: 'move', du: 0, dv: 0 };
    commit();
  }
  event.preventDefault();
});

ui.viewer.addEventListener('pointermove', (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const frame = frameBox(ui.remote);
  if (!frame.w) return;

  if (drag.mode === 'move') {
    const p = pointToFrame(ui.remote, event.clientX, event.clientY);
    mask.u = clamp(p.u + drag.du);
    mask.v = clamp(p.v + drag.dv);
  } else {
    const rect = ui.viewer.getBoundingClientRect();
    const box = maskToBox(ui.remote, mask, false);
    const cx = rect.left + box.left + box.size / 2;
    const cy = rect.top + box.top + box.size / 2;
    const radius = Math.hypot(event.clientX - cx, event.clientY - cy);
    mask.r = clamp(radius / frame.w, 0.06, 0.7);
  }
  commit();
  event.preventDefault();
});

const endDrag = (event) => {
  if (drag && drag.id === event.pointerId) drag = null;
};
ui.viewer.addEventListener('pointerup', endDrag);
ui.viewer.addEventListener('pointercancel', endDrag);

ui.viewer.addEventListener(
  'wheel',
  (event) => {
    if (view !== 'call' || !link) return;
    event.preventDefault();
    mask.r = clamp(mask.r * (event.deltaY > 0 ? 0.94 : 1.06), 0.06, 0.7);
    commit();
  },
  { passive: false }
);

/* ---------- 指令 ---------- */

function setCommand(cmd) {
  command = cmd || null;
  const text = COMMANDS[command] || '';
  if (ui.instruction.textContent !== text) {
    ui.instruction.textContent = text;
    ui.instruction.classList.remove('pop');
    void ui.instruction.offsetWidth;
    ui.instruction.classList.add('pop');
  }
  for (const button of ui.controls.querySelectorAll('.cmd')) {
    const active = button.dataset.cmd === command;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

ui.controls.addEventListener('click', (event) => {
  const button = event.target.closest('.cmd');
  if (!button || !link) return;
  setCommand(button.dataset.cmd);
  send({ t: 'cmd', cmd: button.dataset.cmd });
});

function resetOverlay() {
  mask = { ...MASK_DEFAULT };
  setCommand(null);
  renderMask();
}

/* ---------- 推流（本地 MediaMTX + WHIP） ---------- */

const PUSH_TEXT = { off: '推流', starting: '启动中', connecting: '连接中', live: '推流中', error: '推送失败' };

function setPushState(state) {
  ui.push.classList.toggle('live', state === 'live');
  ui.push.classList.toggle('busy', state === 'starting' || state === 'connecting');
  ui.push.classList.toggle('error', state === 'error');
  ui.pushLabel.textContent = PUSH_TEXT[state] || PUSH_TEXT.off;
  ui.push.setAttribute('aria-pressed', String(state === 'live' || state === 'starting' || state === 'connecting'));
}

function showRtmp(url, codec = '', caps = []) {
  ui.rtmpUrl.textContent = url || '';
  const hint = codec && codec !== 'H264' && caps.length ? `（可用编码：${caps.join(' / ')}）` : '';
  ui.rtmpLabel.textContent = codec ? `RTMP · ${codec}${hint}` : 'RTMP';
  ui.rtmp.classList.toggle('hidden', !url);
  ui.copyRtmp.textContent = '复制';
}

async function api(path, method = 'GET') {
  const response = await fetch(path, { method });
  let data = null;
  try {
    data = await response.json();
  } catch {}
  if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
  return data || {};
}

async function killMedia() {
  if (!mediaRunning) return;
  mediaRunning = false;
  try {
    await api('/api/stop', 'POST');
  } catch {}
}

async function stopPublish(kill = true) {
  clearInterval(pushWatchdog);
  pushWatchdog = 0;
  stopCanvas();
  pushFps = -1;
  const current = publisher;
  publisher = null;
  if (current) await current.stop();
  showRtmp('');
  if (kill) await killMedia();
  setPushState('off');
}


// 兜底：某些 WebView2 上中继（remote track 再编码）出不了帧，改用 canvas 重绘再编码
function makeCanvasStream(video) {
  const width = Math.min(1280, video.videoWidth || 640);
  const height = Math.round((width / (video.videoWidth || 640)) * (video.videoHeight || 360)) || 360;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;

  const draw = () => {
    try {
      ctx.drawImage(video, 0, 0, width, height);
    } catch {}
  };
  draw();
  const pump = setInterval(draw, 33);
  canvasPump = pump;

  const captured = canvas.captureStream(30);
  const audio = ui.remote.srcObject ? ui.remote.srcObject.getAudioTracks() : [];
  return new MediaStream([...captured.getVideoTracks(), ...audio]);
}

function stopCanvas() {
  clearInterval(canvasPump);
  canvasPump = null;
}

function watchPush(p) {
  clearInterval(pushWatchdog);
  let zeros = 0;
  pushWatchdog = setInterval(() => {
    if (publisher !== p) {
      clearInterval(pushWatchdog);
      return;
    }
    if (pushFps > 0) {
      zeros = 0;
      return;
    }
    zeros += 1;
    if (zeros < 3) return;

    clearInterval(pushWatchdog);
    if (p.canvas) {
      setPushState('error');
      ui.rtmpLabel.textContent = '推流失败';
      ui.rtmpUrl.textContent = `编码器没有输出画面（入流 ${inboundFps}fps），换 canvas 也不行`;
      ui.rtmp.classList.remove('hidden');
      return;
    }
    if (inboundFps <= 0) {
      setPushState('error');
      ui.rtmpLabel.textContent = '推流失败';
      ui.rtmpUrl.textContent = '通话画面本身没有帧（入流 0fps），先把通话恢复再推流';
      ui.rtmp.classList.remove('hidden');
      return;
    }
    console.warn('[push] 0fps，改用 canvas 重新推流');
    void startPush(true);
  }, 1000);
}

async function togglePush() {
  if (publisher) {
    await stopPublish(true);
    return;
  }
  if (!link || !ui.remote.srcObject) return;

  await startPush(false);
}

async function startPush(useCanvas) {
  if (publisher) {
    const previous = publisher;
    publisher = null;
    await previous.stop();
  }
  setPushState('starting');
  try {
    const info = await api('/api/publish', 'POST');
    mediaRunning = true;
    if (!info.whip) throw new Error('没有拿到 WHIP 地址');

    const stream = useCanvas ? makeCanvasStream(ui.remote) : ui.remote.srcObject;
    if (!stream) throw new Error('无法创建画布流');

    const p = new WhipPublisher({
      url: info.whip,
      onState: (state) => {
        if (publisher === p) setPushState(state);
      },
      onProgress: (progress) => {
        if (publisher !== p || !progress) return;
        pushFps = progress.fps;
        const size = progress.width ? `${progress.width}x${progress.height}` : '';
        ui.rtmpLabel.textContent = ['RTMP', p.codec, useCanvas ? 'canvas' : '', size, `${progress.fps}fps`].filter(Boolean).join(' · ');
      },
    });
    p.canvas = useCanvas;
    publisher = p;
    await p.start(stream);
    if (publisher !== p) return;
    setPushState('live');
    console.info('[push] codec', p.codec, 'canvas', useCanvas);
    showRtmp(info.rtmp || '', p.codec || '', p.caps || []);
    watchPush(p);
  } catch (err) {
    const current = publisher;
    publisher = null;
    if (current) await current.stop();
    await killMedia();
    setPushState('error');
    ui.rtmpLabel.textContent = '推流失败';
    ui.rtmpUrl.textContent = (err && err.message) || '未知错误';
    ui.rtmp.classList.remove('hidden');
    console.warn('[push]', err);
  }
}


/* ---------- 本地录制（只录原始流，不含遮罩） ---------- */

let recording = null;
let recTimer = 0;
let chunkQueue = Promise.resolve();

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function pickMime() {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  if (!window.MediaRecorder) return '';
  for (const mime of candidates) if (MediaRecorder.isTypeSupported(mime)) return mime;
  return '';
}

function setRecordState(state, text) {
  ui.record.classList.toggle('rec', state === 'rec');
  ui.recordLabel.textContent = text || (state === 'rec' ? '录制中' : '录制');
  ui.record.setAttribute('aria-pressed', String(state === 'rec'));
}

function showRec(path) {
  ui.recPath.textContent = path || '';
  ui.rec.classList.toggle('hidden', !path);
  ui.copyRec.textContent = '复制';
}

function recTick() {
  if (!recording) return;
  const seconds = Math.floor((Date.now() - recording.started) / 1000);
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  ui.recordLabel.textContent = `录制中 ${mm}:${ss}`;
  recTimer = setTimeout(recTick, 500);
}

async function startRecord() {
  const stream = ui.remote.srcObject;
  if (!stream) return;
  const mime = pickMime();
  if (!mime) {
    setRecordState('off', '不支持录制');
    return;
  }
  const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  try {
    const info = await api(`/api/record/start?ext=${ext}&name=${stamp()}`, 'POST');
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
    recording = { recorder, path: info.path, started: Date.now() };
    recorder.ondataavailable = (event) => {
      const blob = event.data;
      if (!blob || !blob.size) return;
      chunkQueue = chunkQueue
        .then(() => fetch('/api/record/chunk', { method: 'POST', body: blob }))
        .catch(() => {});
    };
    recorder.start(1000);
    showRec('');
    setRecordState('rec');
    recTick();
  } catch (err) {
    recording = null;
    setRecordState('off', '录制失败');
    console.warn('[record]', err);
  }
}

async function stopRecord() {
  const current = recording;
  recording = null;
  clearTimeout(recTimer);
  setRecordState('off');
  if (!current) return;
  await new Promise((resolve) => {
    current.recorder.onstop = resolve;
    try {
      current.recorder.stop();
    } catch {
      resolve();
    }
  });
  await chunkQueue;
  try {
    const info = await api('/api/record/stop', 'POST');
    showRec(info.path);
  } catch (err) {
    console.warn('[record]', err);
  }
}

async function toggleRecord() {
  if (recording) await stopRecord();
  else await startRecord();
}

ui.record.addEventListener('click', toggleRecord);

ui.copyRec.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(ui.recPath.textContent);
    ui.copyRec.textContent = '已复制';
    setTimeout(() => { ui.copyRec.textContent = '复制'; }, 1200);
  } catch {
    ui.copyRec.textContent = '复制失败';
  }
});

ui.logBtn.addEventListener('click', async () => {
  try {
    const text = await fetch('/api/log?lines=300').then((response) => response.text());
    ui.logText.textContent = text;
    ui.logBox.classList.remove('hidden');
    ui.logText.scrollTop = ui.logText.scrollHeight;
  } catch (err) {
    console.warn('[log]', err);
  }
});

ui.logClose.addEventListener('click', () => ui.logBox.classList.add('hidden'));

ui.logCopy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(ui.logText.textContent);
    ui.logCopy.textContent = '已复制';
    setTimeout(() => { ui.logCopy.textContent = '复制'; }, 1200);
  } catch {
    ui.logCopy.textContent = '复制失败';
  }
});

ui.push.addEventListener('click', togglePush);

ui.copyRtmp.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(ui.rtmpUrl.textContent);
    ui.copyRtmp.textContent = '已复制';
    setTimeout(() => { ui.copyRtmp.textContent = '复制'; }, 1200);
  } catch {
    ui.copyRtmp.textContent = '复制失败';
  }
});

/* ---------- 页面状态 ---------- */

function show(name, message = '') {
  view = name;
  ui.home.classList.toggle('hidden', name !== 'home');
  ui.lobby.classList.toggle('hidden', name !== 'lobby');
  ui.call.classList.toggle('hidden', name !== 'call');
  if (name === 'home') {
    ui.homeMsg.textContent = message;
    ui.create.disabled = false;
  }
  if (name === 'lobby') ui.lobbyMsg.textContent = message || '在发送端输入此码';
  if (name === 'call') requestAnimationFrame(() => {
    fitCard();
    renderMask();
  });
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  let sock;
  try {
    sock = new WebSocket(wsUrl);
  } catch (err) {
    ui.homeMsg.textContent = `地址无效：${wsUrl}`;
    setServerBox(true);
    return;
  }
  ws = sock;

  sock.onopen = () => {
    retry = 0;
    failures = 0;
    everOpen = true;
    setServerBox(false);
    ui.create.disabled = false;
    if (view === 'home') ui.homeMsg.textContent = '';
    if (wantCreate) {
      wantCreate = false;
      send({ t: 'create' });
    }
  };

  sock.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handle(msg);
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (link) endCall();
    wantCreate = false;
    failures += 1;
    const stuck = !everOpen || failures >= 2;
    show('home', stuck ? `连不上 ${wsUrl}` : '连接已断开，正在重连…');
    if (stuck) setServerBox(true);
    setTimeout(connect, Math.min(1000 * ++retry, 5000));
  };
}

function handle(msg) {
  switch (msg.t) {
    case 'created':
      resetOverlay();
      ui.code.textContent = msg.code;
      show('lobby');
      break;
    case 'peer-joined':
      startCall();
      break;
    case 'signal':
      if (link) link.signal(msg.data);
      break;
    case 'ended':
      endCall();
      show('home', END_TEXT[msg.reason] ?? '通话已结束');
      break;
    case 'expired':
      endCall();
      show('home', '接听码已过期');
      break;
    case 'error':
      endCall();
      show('home', msg.msg);
      break;
  }
}

// 接听端不采集摄像头/麦克风，只收发送端的画面
async function startCall() {
  show('lobby', '正在连接…');
  try {
    link = new Link({
      mode: 'receive',
      send: (data) => send({ t: 'signal', data }),
      onRemote: (stream) => playRemote(ui.remote, stream),
      onState: (state) => {
        ui.badge.textContent = stateText(state);
        if (state === 'connected') show('call');
        if (state === 'failed') {
          send({ t: 'cancel' });
          endCall();
          show('home', '连接失败，请重试');
        }
      },
      onStats: (text, data) => {
        if (text) ui.badge.textContent = text;
        if (data) inboundFps = data.fps;
      },
    });
    await link.start(true);
  } catch (err) {
    send({ t: 'cancel' });
    endCall();
    show('home', '无法建立连接，请重试');
    console.warn('[receiver]', err);
  }
}

function endCall() {
  void stopRecord();
  void stopPublish(true);
  if (link) {
    link.close();
    link = null;
  }
  ui.remote.srcObject = null;
  ui.badge.textContent = '连接中';
  drag = null;
  resetOverlay();
}

ui.serverSave.addEventListener('click', () => applyServer(ui.serverInput.value));
ui.serverInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') applyServer(ui.serverInput.value);
});

ui.ver.textContent = VERSION ? `v${VERSION}` : '';
ui.enter.addEventListener('click', unlock);
ui.pw.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') unlock();
});

ui.create.addEventListener('click', () => {
  ui.create.disabled = true;
  if (ws && ws.readyState === WebSocket.OPEN) {
    send({ t: 'create' });
  } else {
    wantCreate = true;
    ui.homeMsg.textContent = '正在连接服务器…';
  }
});

ui.cancel.addEventListener('click', () => {
  send({ t: 'cancel' });
  show('home');
});

ui.hangup.addEventListener('click', () => {
  send({ t: 'cancel' });
  endCall();
  show('home');
});

ui.remote.addEventListener('loadedmetadata', renderMask);
ui.remote.addEventListener('resize', renderMask);
new ResizeObserver(() => {
  fitCard();
  renderMask();
}).observe(ui.area);

fitCard();

if (sessionStorage.getItem('webtc-auth') === '1') start();
else ui.pw.focus();
