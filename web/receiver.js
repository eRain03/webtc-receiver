import { Link, stateText, playRemote } from '/rtc.js';
import { clamp, frameBox, maskToBox, pointToFrame } from '/mask.js';
import { WhipPublisher } from '/whip.js';

const $ = (sel) => document.querySelector(sel);

const RUNTIME = window.WEBTC || {};
const GATE_HASH = '08348093b3d8e0b35e570fe8ff3d8a0695dc4eeeaa8a2b3bcf78d99b481558b1';

const ui = {
  gate: $('#gate'),
  gateMsg: $('#gateMsg'),
  pw: $('#pw'),
  enter: $('#enter'),
  home: $('#home'),
  lobby: $('#lobby'),
  call: $('#call'),
  viewer: $('#viewer'),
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
  rtmp: $('#rtmp'),
  rtmpUrl: $('#rtmpUrl'),
  copyRtmp: $('#copyRtmp'),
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
  if (!RUNTIME.ws) {
    ui.homeMsg.textContent = '未配置接听服务器地址';
    ui.create.disabled = true;
    return;
  }
  connect();
}

/* ---------- 遮罩 ---------- */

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

function showRtmp(url) {
  ui.rtmpUrl.textContent = url || '';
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
  const current = publisher;
  publisher = null;
  if (current) await current.stop();
  showRtmp('');
  if (kill) await killMedia();
  setPushState('off');
}

async function togglePush() {
  if (publisher) {
    await stopPublish(true);
    return;
  }
  if (!link || !ui.remote.srcObject) return;

  setPushState('starting');
  try {
    const info = await api('/api/publish', 'POST');
    mediaRunning = true;
    if (!info.whip) throw new Error('没有拿到 WHIP 地址');

    const p = new WhipPublisher({
      url: info.whip,
      onState: (state) => {
        if (publisher === p) setPushState(state);
      },
    });
    publisher = p;
    await p.start(ui.remote.srcObject);
    if (publisher !== p) return;
    setPushState('live');
    showRtmp(info.rtmp || '');
  } catch (err) {
    const current = publisher;
    publisher = null;
    if (current) await current.stop();
    showRtmp('');
    await killMedia();
    setPushState('error');
    console.warn('[push]', err);
  }
}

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
  if (name === 'call') requestAnimationFrame(renderMask);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect() {
  const sock = new WebSocket(RUNTIME.ws);
  ws = sock;

  sock.onopen = () => {
    retry = 0;
    if (view === 'home' && ui.homeMsg.textContent.includes('重连')) ui.homeMsg.textContent = '';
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
    show('home', '连接已断开，正在重连…');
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
      onStats: (text) => {
        if (text) ui.badge.textContent = text;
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
new ResizeObserver(renderMask).observe(ui.viewer);

if (sessionStorage.getItem('webtc-auth') === '1') start();
else ui.pw.focus();
