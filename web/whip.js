// WHIP 推流：把接收到的 MediaStream 发布到一个 WHIP 端点（MediaMTX）。
// 非 trickle：等 ICE 收集完再 POST，因此只需要 POST + DELETE，无需 PATCH。

const ICE_WAIT = 1500;

function iceGathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, ICE_WAIT);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

// 推流只用 H.264；浏览器没有 H.264 就保持默认
function preferH264(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !caps.codecs) return;
    const h264 = caps.codecs.filter((codec) => codec.mimeType === 'video/H264');
    if (!h264.length) return;
    for (const transceiver of pc.getTransceivers()) {
      const track = transceiver.sender.track;
      if (track && track.kind === 'video') transceiver.setCodecPreferences(h264);
    }
  } catch {
    /* 老浏览器不支持，忽略 */
  }
}


// 兜底：setCodecPreferences 在某些 WebView 上不生效时，直接从 offer 里删掉非 H.264 的视频负载
function narrowToH264(sdp) {
  const lines = sdp.split('\r\n');
  const mIndex = lines.findIndex((line) => line.startsWith('m=video '));
  if (mIndex < 0) return sdp;

  const head = lines[mIndex].split(' ');
  const payloads = head.slice(3);
  const names = new Map();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(line);
    if (match) names.set(match[1], match[2]);
  }

  const keep = new Set(payloads.filter((pt) => names.get(pt) === 'H264'));
  if (keep.size === 0 || keep.size === payloads.length) return sdp;

  for (const line of lines) {
    const match = /^a=fmtp:(\d+) apt=(\d+)/.exec(line);
    if (match && keep.has(match[2])) keep.add(match[1]);
  }

  lines[mIndex] = [...head.slice(0, 3), ...payloads.filter((pt) => keep.has(pt))].join(' ');
  return lines
    .filter((line) => {
      const match = /^a=(?:rtpmap|fmtp|rtcp-fb|rtcp-fb-trr-int):(\d+)\s/.exec(line);
      return match ? keep.has(match[1]) : true;
    })
    .join('\r\n');
}

// 从本地描述里读出 m=video 用的编码
function codecOf(sdp) {
  const video = sdp.split('m=video ')[1];
  if (!video) return '';
  const payload = video.split('\r\n')[0].split(' ').slice(3)[0];
  const match = new RegExp(`a=rtpmap:${payload} ([^/\\s]+)/`).exec(sdp);
  return match ? match[1] : '';
}

export class WhipPublisher {
  constructor({ url = '/whip', onState, onProgress } = {}) {
    this.url = url;
    this.onState = onState;
    this.onProgress = onProgress;
    this.pc = null;
    this.location = null;
    this.stopped = false;
  }

  async start(stream) {
    this.onState?.('connecting');

    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    this.pc = pc;

    try {
      const caps = RTCRtpSender.getCapabilities('video');
      this.caps = [...new Set((caps && caps.codecs ? caps.codecs : []).map((c) => c.mimeType.replace('video/', '')))];
    } catch {
      this.caps = [];
    }

    for (const track of stream.getTracks()) pc.addTrack(track);
    preferH264(pc);

    pc.onconnectionstatechange = () => {
      if (this.stopped) return;
      const state = pc.connectionState;
      if (state === 'connected') this.onState?.('live');
      if (state === 'failed' || state === 'disconnected') this.onState?.('error');
    };

    const offer = await pc.createOffer();
    const narrowed = narrowToH264(offer.sdp || '');
    this.codec = codecOf(narrowed);

    // 不回退：推流必须是 H.264，浏览器编码不了就直接报错
    if (this.codec !== 'H264') {
      pc.close();
      this.pc = null;
      throw new Error(`浏览器不能编码 H.264（可用：${this.caps.join(' / ') || '未知'}）`);
    }

    offer.sdp = narrowed;
    await pc.setLocalDescription(offer);
    await iceGathered(pc);

    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (!response.ok) throw new Error(`WHIP ${response.status}`);

    this.location = response.headers.get('Location');
    await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() });
    this.watchProgress();
    return this;
  }

  // 推流侧的实际帧率，面板上要能看见"到底有没有编出画面"
  watchProgress() {
    if (this.progressTimer) return;
    const tick = async () => {
      if (this.stopped || !this.pc) return;
      try {
        let fps = 0;
        let frames = 0;
        let width = 0;
        let height = 0;
        for (const r of (await this.pc.getStats()).values()) {
          if (r.type === 'outbound-rtp' && r.kind === 'video') {
            fps = Math.round(r.framesPerSecond || 0);
            frames = r.framesEncoded || 0;
            width = r.frameWidth || 0;
            height = r.frameHeight || 0;
          }
        }
        this.onProgress?.({ fps, frames, width, height });
      } catch {}
      if (!this.stopped) this.progressTimer = setTimeout(tick, 1000);
    };
    tick();
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.progressTimer);
    this.progressTimer = 0;

    const location = this.location;
    this.location = null;
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    if (location) {
      try {
        await fetch(location, { method: 'DELETE' });
      } catch {
        /* 端点已关就忽略 */
      }
    }
    this.onState?.('off');
  }
}
