// 遮罩坐标：u、v、r 都是相对视频帧的归一化值（r = 半径 / 帧宽）。
// 两端视频都用 object-fit: cover 填满卡片，所以帧内容会按同一比例裁切，
// 只要卡片比例一致，两端的取景就完全一致。

export function clamp(value, lo = 0, hi = 1) {
  return Math.min(hi, Math.max(lo, value));
}

// 帧内容在元素中的像素矩形（cover 时可能超出元素边界，负数即为被裁掉的部分）
export function frameBox(el) {
  const vw = el.videoWidth || 4;
  const vh = el.videoHeight || 3;
  const ew = el.clientWidth;
  const eh = el.clientHeight;
  if (!ew || !eh) return { x: 0, y: 0, w: 0, h: 0 };
  const scale = Math.max(ew / vw, eh / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: (ew - w) / 2, y: (eh - h) / 2, w, h };
}

// 归一化遮罩 -> 元素像素；mirrored 用于发送端的镜像自视
export function maskToBox(el, mask, mirrored = false) {
  const frame = frameBox(el);
  const size = Math.max(0, mask.r * frame.w * 2);
  const u = mirrored ? 1 - mask.u : mask.u;
  return {
    left: frame.x + u * frame.w - size / 2,
    top: frame.y + mask.v * frame.h - size / 2,
    size,
  };
}

// 指针坐标 -> 归一化帧坐标；限制在卡片可见范围内（cover 会裁掉边缘）
export function pointToFrame(el, clientX, clientY) {
  const frame = frameBox(el);
  if (!frame.w || !frame.h) return { u: 0.5, v: 0.5 };
  const rect = el.getBoundingClientRect();
  const uMin = (0 - frame.x) / frame.w;
  const uMax = (el.clientWidth - frame.x) / frame.w;
  const vMin = (0 - frame.y) / frame.h;
  const vMax = (el.clientHeight - frame.y) / frame.h;
  return {
    u: clamp((clientX - rect.left - frame.x) / frame.w, uMin, uMax),
    v: clamp((clientY - rect.top - frame.y) / frame.h, vMin, vMax),
  };
}
