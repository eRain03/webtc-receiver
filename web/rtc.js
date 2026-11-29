// 单向视频：发送端出摄像头画面，接听端只看。
// 单次 offer/answer + trickle ICE，不重协商。

const TURN_USER = 'webtc';
const TURN_PASS = 'UnderwoodTurn2026';

// 公网 TURN 中转：两端都在 NAT/运营商 CGNAT 后面时靠它接通
const ICE = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    {
      urls: [
        'turn:webrtc.erain.xin:3478?transport=udp',
        'turn:webrtc.erain.xin:3478?transport=tcp',
      ],
      username: TURN_USER,
      credential: TURN_PASS,
    },
  ],
  bundlePolicy: 'max-bundle',
  iceCandidatePoolSize: 6,
};


const CODEC_NAMES = {
  'video/H264': 'H264',
  'video/VP8': 'VP8',
  'video/VP9': 'VP9',
  'video/AV1': 'AV1',
  'video/H265': 'H265',
};

const shortCodec = (mime) => (mime ? CODEC_NAMES[mime] || mime.replace('video/', '') : '');

const STATE_TEXT = {
  new: '准备中',
  connecting: '连接中',
  connected: '已连接',
  disconnected: '网络中断',
  failed: '连接失败',
  closed: '已结束',
};

export const stateText = (s) => STATE_TEXT[s] || s;

function capture() {
  return navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
  });
}

// 通话链路只用 H.264；浏览器没有 H.264 就保持默认
function preferH264(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !caps.codecs) return;
    const h264 = caps.codecs.filter((codec) => codec.mimeType === 'video/H264');
    if (!h264.length) return;
    for (const transceiver of pc.getTransceivers()) {
      const senderKind = transceiver.sender.track && transceiver.sender.track.kind;
      const receiverKind = transceiver.receiver.track && transceiver.receiver.track.kind;
      if ((senderKind || receiverKind) === 'video') transceiver.setCodecPreferences(h264);
    }
  } catch {
    /* 老浏览器不支持，忽略 */
  }
}

// 发送侧：限码率 + 保帧率，牺牲清晰度换低延迟。
async function tuneOutbound(pc) {
  for (const sender of pc.getSenders()) {
    const kind = sender.track && sender.track.kind;
    if (!kind) continue;
    if (kind === 'video') sender.track.contentHint = 'motion';
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) continue;
    if (kind === 'video') {
      params.encodings[0].maxBitrate = 3_000_000;
      params.encodings[0].maxFramerate = 30;
      params.degradationPreference = 'maintain-framerate';
    } else {
      params.encodings[0].maxBitrate = 64_000;
    }
    try {
      await sender.setParameters(params);
    } catch {
      /* 老浏览器不支持，忽略 */
    }
  }
}

// 接收侧：抖动缓冲压到最低。
function tuneInbound(pc) {
  for (const receiver of pc.getReceivers()) {
    if ('playoutDelayHint' in receiver) {
      try { receiver.playoutDelayHint = 0; } catch {}
    }
    if ('jitterBufferTarget' in receiver) {
      try { receiver.jitterBufferTarget = 0; } catch {}
    }
  }
}

export class Link {
  /**
   * @param {'send'|'receive'} mode send: 采集本机摄像头并发送；receive: 只接收
   */
  constructor({ mode, send, onLocal, onRemote, onState, onStats }) {
    this.mode = mode;
    this.send = send;
    this.onLocal = onLocal;
    this.onRemote = onRemote;
    this.onState = onState;
    this.onStats = onStats;

    this.pc = null;
    this.stream = null;
    this.pending = [];   // start() 之前收到的信令
    this.iceQueue = [];  // 远端描述未就绪时的候选
    this.chain = Promise.resolve();
    this.statsTimer = 0;
    this.closed = false;
  }

  // isOfferer=true：创建 offer（接听端）；false：等 offer 并应答（发送端）
  async start(isOfferer) {
    const pc = new RTCPeerConnection(ICE);

    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ candidate: e.candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      tuneInbound(pc);
      this.onRemote?.(stream);
    };
    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      this.onState?.(pc.connectionState);
      if (pc.connectionState === 'connected') {
        tuneOutbound(pc);
        tuneInbound(pc);
        this.watchStats();
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (!this.closed && pc.iceConnectionState === 'failed') this.onState?.('failed');
    };

    if (this.mode === 'send') {
      this.stream = await capture();
      for (const track of this.stream.getTracks()) pc.addTrack(track, this.stream);
      preferH264(pc);
      this.onLocal?.(this.stream);
    } else {
      // 接收端不采集任何设备，只声明两条收流方向
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
      preferH264(pc);
    }

    // 媒体就绪后才对外暴露 pc：此前的信令留在 pending，避免 offer 在 addTrack 之前被应答
    this.pc = pc;

    if (isOfferer) {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.send({ sdp: pc.localDescription });
    }

    for (const data of this.pending.splice(0)) this.enqueue(data);
    return this;
  }

  signal(data) {
    if (!data) return Promise.resolve();
    if (!this.pc) this.pending.push(data);
    else this.enqueue(data);
    return this.chain;
  }

  enqueue(data) {
    this.chain = this.chain.then(() => this.apply(data)).catch((err) => console.warn('[rtc]', err));
  }

  async apply(data) {
    const pc = this.pc;
    if (!pc || this.closed) return;
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      for (const candidate of this.iceQueue.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
      if (data.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.send({ sdp: pc.localDescription });
      }
      tuneInbound(pc);
    } else if (data.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
      else this.iceQueue.push(data.candidate);
    }
  }

  // 接听端看收流指标，发送端看本机编码指标
  watchStats() {
    if (this.statsTimer) return;
    let inBytes = 0;
    let inTs = 0;
    let outBytes = 0;
    let outTs = 0;

    const tick = async () => {
      if (this.closed || !this.pc) return;
      try {
        let rtt = null;
        let inbound = null;
        let outbound = null;
        const codecs = new Map();

        for (const r of (await this.pc.getStats()).values()) {
          if (r.type === 'codec') {
            codecs.set(r.id, r.mimeType);
            continue;
          }
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) {
            rtt = r.currentRoundTripTime;
          }
          if (r.kind !== 'video') continue;
          if (r.type === 'inbound-rtp') inbound = r;
          if (r.type === 'outbound-rtp') outbound = r;
        }

        const media = inbound || outbound;
        const codec = shortCodec(media && media.codecId ? codecs.get(media.codecId) : '');
        const parts = [];
        if (codec) parts.push(codec);
        if (rtt != null) parts.push(rtt < 0.001 ? '<1 ms' : `${Math.round(rtt * 1000)} ms`);

        let bps = 0;
        if (inbound) {
          if (inTs) bps = ((inbound.bytesReceived - inBytes) * 8000) / (inbound.timestamp - inTs);
          inBytes = inbound.bytesReceived;
          inTs = inbound.timestamp;
          if (inbound.frameHeight) parts.push(`${inbound.frameHeight}p${Math.round(inbound.framesPerSecond || 0)}`);
        } else if (outbound) {
          if (outTs) bps = ((outbound.bytesSent - outBytes) * 8000) / (outbound.timestamp - outTs);
          outBytes = outbound.bytesSent;
          outTs = outbound.timestamp;
          if (outbound.frameHeight) parts.push(`${outbound.frameHeight}p${Math.round(outbound.framesPerSecond || 0)}`);
        }

        if (bps >= 1e6) parts.push(`${(bps / 1e6).toFixed(1)} Mbps`);
        else if (bps >= 1000) parts.push(`${Math.round(bps / 1000)} kbps`);

        this.onStats?.(parts.join(' · '), {
          codec,
          rtt: rtt != null ? Math.round(rtt * 1000) : null,
          fps: media ? Math.round(media.framesPerSecond || 0) : 0,
          height: media ? media.frameHeight || 0 : 0,
          bps: Math.round(bps),
        });
      } catch {}
      if (!this.closed) this.statsTimer = setTimeout(tick, 1000);
    };
    tick();
  }

  close() {
    this.closed = true;
    clearTimeout(this.statsTimer);
    this.statsTimer = 0;
    if (this.stream) for (const track of this.stream.getTracks()) track.stop();
    this.stream = null;
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    this.pending.length = 0;
    this.iceQueue.length = 0;
  }
}

// 对端画面：自动播放被拦截时静音兜底，再点击画面恢复声音。
export function playRemote(video, stream) {
  video.srcObject = stream;
  video.play().catch(() => {
    video.muted = true;
    video.play().catch(() => {});
  });
  video.addEventListener('click', () => {
    video.muted = false;
    video.play().catch(() => {});
  });
}

// 本机自视：始终静音，避免回声。
export function showSelf(video, stream) {
  video.muted = true;
  video.srcObject = stream;
  video.play().catch(() => {});
}
