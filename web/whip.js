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

// H.264 优先，OBS / MediaMTX 兼容面最宽；不支持就保持浏览器默认
function preferH264(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !caps.codecs) return;
    const rank = (codec) => (codec.mimeType === 'video/H264' ? 0 : codec.mimeType === 'video/VP8' ? 1 : 2);
    const codecs = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
    for (const transceiver of pc.getTransceivers()) {
      const track = transceiver.sender.track;
      if (track && track.kind === 'video') transceiver.setCodecPreferences(codecs);
    }
  } catch {
    /* 老浏览器不支持，忽略 */
  }
}

export class WhipPublisher {
  constructor({ url = '/whip', onState } = {}) {
    this.url = url;
    this.onState = onState;
    this.pc = null;
    this.location = null;
    this.stopped = false;
  }

  async start(stream) {
    this.onState?.('connecting');

    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    this.pc = pc;

    for (const track of stream.getTracks()) pc.addTrack(track);
    preferH264(pc);

    pc.onconnectionstatechange = () => {
      if (this.stopped) return;
      const state = pc.connectionState;
      if (state === 'connected') this.onState?.('live');
      if (state === 'failed' || state === 'disconnected') this.onState?.('error');
    };

    await pc.setLocalDescription(await pc.createOffer());
    await iceGathered(pc);

    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (!response.ok) throw new Error(`WHIP ${response.status}`);

    this.location = response.headers.get('Location');
    await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() });
    return this;
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;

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
