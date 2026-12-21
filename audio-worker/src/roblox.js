// Helpers for the /roblox route: loudness (ITU-R BS.1770 / EBU R128),
// true peak, a waveform PNG and the framing used to send it all back.
// Pure JS, no dependencies (PNG deflate uses the Workers CompressionStream).

// ---------- loudness ----------

function biquad(x, b0, b1, b2, a1, a2) {
  const out = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi;
    y2 = y1; y1 = y;
    out[i] = y;
  }
  return out;
}

// K-weighting: high shelf, then high-pass (coefficients for any sample rate)
function kWeight(x, rate) {
  let f0 = 1681.974450955533;
  let Q = 0.7071752369554196;
  const G = 3.999843853973347;
  let K = Math.tan((Math.PI * f0) / rate);
  const Vh = 10 ** (G / 20);
  const Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const shelved = biquad(
    x,
    (Vh + (Vb * K) / Q + K * K) / a0,
    (2 * (K * K - Vh)) / a0,
    (Vh - (Vb * K) / Q + K * K) / a0,
    (2 * (K * K - 1)) / a0,
    (1 - K / Q + K * K) / a0
  );

  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / rate);
  a0 = 1 + K / Q + K * K;
  return biquad(shelved, 1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
}

// Integrated loudness in LUFS (400 ms blocks, 75% overlap, -70 abs gate,
// -10 LU relative gate). Returns null when there is nothing to measure.
export function loudness(channels, rate) {
  const chs = channels.slice(0, 2).map((c) => kWeight(c, rate));
  const n = chs[0].length;
  const block = Math.round(0.4 * rate);
  const step = Math.round(0.1 * rate);
  if (n < block) return null;

  const pre = chs.map((c) => {
    const p = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) p[i + 1] = p[i] + c[i] * c[i];
    return p;
  });

  const z = [];
  for (let s = 0; s + block <= n; s += step) {
    let sum = 0;
    for (const p of pre) sum += (p[s + block] - p[s]) / block;
    z.push(sum);
  }

  const lk = (v) => -0.691 + 10 * Math.log10(v);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

  const aboveAbs = z.filter((v) => lk(v) > -70);
  if (!aboveAbs.length) return null;

  const relGate = lk(mean(aboveAbs)) - 10;
  const kept = aboveAbs.filter((v) => lk(v) > relGate);
  return kept.length ? lk(mean(kept)) : null;
}

// ---------- true peak (4x oversampled) ----------

const TP_TAPS = 12;
const TP_FRACS = [0.25, 0.5, 0.75];
const TP_KERNELS = TP_FRACS.map((f) => {
  const k = [];
  for (let j = -TP_TAPS + 1; j <= TP_TAPS; j++) {
    const d = f - j;
    const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
    const win = 0.5 * (1 + Math.cos((Math.PI * d) / (TP_TAPS + 1)));
    k.push(sinc * win);
  }
  return k;
});

// dBFS, or null for digital silence
export function truePeak(channels) {
  const chs = channels.slice(0, 2);
  let peak = 0;
  for (const c of chs) {
    for (let i = 0; i < c.length; i++) {
      const a = Math.abs(c[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak === 0) return null;

  // Only places near the top can hide an inter-sample overshoot
  const thresh = peak * 0.7;
  let tp = peak;
  for (const c of chs) {
    const n = c.length;
    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(c[i]) < thresh && Math.abs(c[i + 1]) < thresh) continue;
      for (const kernel of TP_KERNELS) {
        let v = 0;
        for (let t = 0; t < kernel.length; t++) {
          const j = i - TP_TAPS + 1 + t;
          if (j >= 0 && j < n) v += c[j] * kernel[t];
        }
        const a = Math.abs(v);
        if (a > tp) tp = a;
      }
    }
  }
  return 20 * Math.log10(tp);
}

// ---------- waveform PNG ----------

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlibDeflate(raw) {
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function encodePng(rgb, w, h) {
  const raw = new Uint8Array(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0; // filter: none
    raw.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (1 + w * 3) + 1);
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB

  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", await zlibDeflate(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// Peak envelope (dark blue) with the average level (light blue) on top,
// one band per channel, black background.
export async function waveformPng(channels, w = 1920, h = 660) {
  const chs = channels.slice(0, 2);
  const n = chs[0].length;
  const rgb = new Uint8Array(w * h * 3);
  const band = Math.floor(h / chs.length);
  const PEAK = [0x32, 0x32, 0xc8];
  const AVG = [0x64, 0x64, 0xdc];

  const vline = (x, y0, y1, top, bottom, color) => {
    let a = Math.round(Math.min(y0, y1));
    let b = Math.round(Math.max(y0, y1));
    a = Math.max(top, Math.min(bottom, a));
    b = Math.max(top, Math.min(bottom, b));
    for (let y = a; y <= b; y++) {
      const o = (y * w + x) * 3;
      rgb[o] = color[0];
      rgb[o + 1] = color[1];
      rgb[o + 2] = color[2];
    }
  };

  if (n > 0) {
    chs.forEach((c, ci) => {
      const top = ci * band;
      const bottom = top + band - 1;
      const mid = top + (band - 1) / 2;
      const half = (band - 1) / 2;

      for (let x = 0; x < w; x++) {
        const s0 = Math.min(n - 1, Math.floor((x * n) / w));
        const s1 = Math.min(n, Math.max(s0 + 1, Math.floor(((x + 1) * n) / w)));
        let mn = Infinity, mx = -Infinity, sum = 0;
        for (let i = s0; i < s1; i++) {
          const v = Math.max(-1, Math.min(1, c[i]));
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          sum += Math.abs(v);
        }
        const avg = sum / (s1 - s0);
        vline(x, mid - mx * half, mid - mn * half, top, bottom, PEAK);
        vline(x, mid - avg * half, mid + avg * half, top, bottom, AVG);
      }
    });
  }

  return encodePng(rgb, w, h);
}

// ---------- response framing ----------
// [4 bytes big-endian JSON length][JSON meta][audio bytes][png bytes]

export function frame(meta, audio, png) {
  const head = new TextEncoder().encode(
    JSON.stringify({ ...meta, audioLen: audio.length, pngLen: png.length })
  );
  const out = new Uint8Array(4 + head.length + audio.length + png.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(audio, 4 + head.length);
  out.set(png, 4 + head.length + audio.length);
  return out;
}
