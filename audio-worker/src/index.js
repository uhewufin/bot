import { createEncoder } from "wasm-media-encoders";
import { Audio, decode as abDecode, encode as abEncode } from "audiobox";
import { decodeOgg } from "./vorbis.js";
import { loudness, truePeak, waveformPng, frame } from "./roblox.js";
import { splitParts, joinAudio } from "./merge.js";

// Encoders only (ogg/mp3). Copied into src/ by the postinstall script.
// Wrangler compiles imported .wasm files ahead of time, which is the only
// way Workers allow WASM. All decoding is pure JS (audiobox + vorbis.js).
import oggWasm from "./ogg.wasm";
import mp3Wasm from "./mp3.wasm";

// Audacity export settings used by /loud
const EXPORT_RATE = 44100;
const OGG_QUALITY = 1; // Vorbis scale is -1..10, same as Audacity's slider
const MP3_BITRATE = 64; // kbit/s, constant so Discord can show the length

// Audacity Wahwah params
const WAH = { freq: 4, phase: 30, depth: 100, res: 10, offset: 100, gainDb: 30 };
const AMP_DB = 20;
const LFO_SKIP = 30;

function sniff(b) {
  const s = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (s(0, 4) === "RIFF" && s(8, 4) === "WAVE") return "wav";
  if (s(0, 4) === "OggS") return "ogg";
  if (s(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "mp3";
  if (s(0, 4) === "fLaC") return "flac";
  return "unknown";
}

async function decode(bytes) {
  const fmt = sniff(bytes);

  if (fmt === "wav") return { ...decodeWav(bytes), fmt };

  // Pure-JS decoders (no WebAssembly): audiobox for mp3/flac, vorbis.js for ogg
  if (fmt === "mp3" || fmt === "flac") {
    const audio = await abDecode(bytes);
    const channels = Array.from({ length: audio.channels }, (_, i) =>
      audio.channelData(i)
    );
    return { channels, sampleRate: audio.sampleRate, fmt };
  }

  if (fmt === "ogg") {
    const r = decodeOgg(bytes);
    let channels = r.channels;
    // Vorbis surround order: take the front left/right pair
    if (channels.length > 2) {
      channels = channels.length === 4 ? [channels[0], channels[1]] : [channels[0], channels[2]];
    }
    return { channels, sampleRate: r.sampleRate, fmt };
  }

  throw new Error("Unrecognised audio format (use mp3, ogg, flac or wav).");
}

// ---------- WAV in ----------

function decodeWav(b) {
  const s = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length < 12 || s(0, 4) !== "RIFF" || s(8, 4) !== "WAVE") {
    throw new Error("Only WAV files are supported.");
  }

  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let pos = 12;
  let fmt = null;
  let data = null;

  while (pos + 8 <= b.length) {
    const id = s(pos, 4);
    const size = dv.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === "fmt ") {
      fmt = {
        tag: dv.getUint16(body, true),
        ch: dv.getUint16(body + 2, true),
        rate: dv.getUint32(body + 4, true),
        bits: dv.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      data = { start: body, len: Math.min(size, b.length - body) };
      break;
    }
    pos = body + size + (size & 1);
  }

  if (!fmt || !data) throw new Error("Invalid WAV file.");

  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.len / (bytes * fmt.ch));
  const channels = Array.from({ length: fmt.ch }, () => new Float32Array(frames));

  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.ch; c++) {
      const o = data.start + (i * fmt.ch + c) * bytes;
      let v;
      if (fmt.tag === 3 && fmt.bits === 32) v = dv.getFloat32(o, true);
      else if (fmt.bits === 16) v = dv.getInt16(o, true) / 32768;
      else if (fmt.bits === 24) {
        v = (dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16)) / 8388608;
      } else if (fmt.bits === 8) v = (dv.getUint8(o) - 128) / 128;
      else throw new Error(`Unsupported WAV bit depth: ${fmt.bits}`);
      channels[c][i] = v;
    }
  }

  return { channels, sampleRate: fmt.rate };
}

// ---------- effects ----------

function wahwah(x, rate, phaseExtra) {
  const lfoskip = (WAH.freq * 2 * Math.PI) / rate;
  const depth = WAH.depth / 100;
  const freqofs = WAH.offset / 100;
  const phase = (WAH.phase * Math.PI) / 180 + phaseExtra;
  const gain = 10 ** (WAH.gainDb / 20);
  const res2 = 2 * WAH.res;

  const out = new Float32Array(x.length);
  let skip = 0;
  let xn1 = 0, xn2 = 0, yn1 = 0, yn2 = 0;
  let b0 = 0, b1 = 0, b2 = 0, a1 = 0, a2 = 0;

  for (let i = 0; i < x.length; i++) {
    const c = skip++;
    if (c % LFO_SKIP === 0) {
      let f = (1 + Math.cos(skip * lfoskip + phase)) / 2;
      f = f * depth * (1 - freqofs) + freqofs;
      f = Math.exp((f - 1) * 6);
      const omega = Math.PI * f;
      const sn = Math.sin(omega);
      const cs = Math.cos(omega);
      const alpha = sn / res2;
      const a0 = 1 + alpha;
      b0 = (1 - cs) / 2 / a0;
      b1 = (1 - cs) / a0;
      b2 = b0;
      a1 = (-2 * cs) / a0;
      a2 = (1 - alpha) / a0;
    }

    const xi = x[i];
    const y = b0 * xi + b1 * xn1 + b2 * xn2 - a1 * yn1 - a2 * yn2;
    xn2 = xn1;
    xn1 = xi;
    yn2 = yn1;
    yn1 = y;
    out[i] = y * gain;
  }

  return out;
}

function amplifyAndClip(x, db) {
  const amp = 10 ** (db / 20);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const v = x[i] * amp;
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v;
  }
  return out;
}

function resample(x, from, to) {
  if (from === to) return x;
  const n = Math.round((x.length * to) / from);
  const out = new Float32Array(n);
  const ratio = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * ratio;
    const i0 = Math.floor(p);
    const i1 = Math.min(i0 + 1, x.length - 1);
    const t = p - i0;
    out[i] = x[i0] * (1 - t) + x[i1] * t;
  }
  return out;
}

// ---------- /adjust: speed + pitch ----------

// speed=2 -> play 2x faster; speed=-2 -> play 2x slower (reciprocal of 2).
function speedRatio(speed) {
  if (speed > 0) return speed;
  if (speed < 0) return 1 / Math.abs(speed);
  throw new Error("Speed can't be 0.");
}

// pitch=2 -> +12 semitones (an octave up); pitch=-2 -> -12 semitones. The
// exponential form falls out naturally for negative values (an octave down
// is exactly the reciprocal frequency ratio of an octave up).
function semitoneRatio(pitch) {
  return 2 ** (pitch / 2);
}

function hannWindow(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

// Granular overlap-add pitch shifter: changes pitch by `ratio` while keeping
// the buffer's length (and therefore duration) the same. Grains are written
// at a fixed output hop but read from the input at hop*ratio, so a higher
// ratio packs more input content into the same output span (higher pitch).
function pitchShift(x, ratio, frameSize = 2048, overlap = 4) {
  if (ratio === 1) return x;

  const hop = Math.floor(frameSize / overlap);
  const win = hannWindow(frameSize);
  const out = new Float32Array(x.length);
  const weight = new Float32Array(x.length);

  let inPos = 0;
  for (let outPos = 0; outPos + frameSize <= x.length; outPos += hop) {
    for (let i = 0; i < frameSize; i++) {
      const src = inPos + i;
      const i0 = Math.floor(src);
      if (i0 < 0 || i0 + 1 >= x.length) continue;
      const frac = src - i0;
      const s = x[i0] * (1 - frac) + x[i0 + 1] * frac;
      out[outPos + i] += s * win[i];
      weight[outPos + i] += win[i];
    }
    inPos += hop * ratio;
  }

  for (let i = 0; i < out.length; i++) {
    if (weight[i] > 1e-6) out[i] /= weight[i];
  }

  return out;
}

// ---------- /amplify ----------

function peakAbs(channels) {
  let peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

// ---------- /distort ----------

function distortChannels(channels, amount) {
  const a = Math.max(0, Math.min(1, amount));
  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) {
      out[i] = ch[i] * (1 - a) + (Math.random() * 2 - 1) * a;
    }
    return out;
  });
}

// ---------- WAV out (16-bit PCM) ----------

function encodeWav(channels, rate) {
  const nch = channels.length;
  const frames = channels[0].length;
  const dataLen = frames * nch * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const dv = new DataView(buf);
  const w = (o, str) => [...str].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));

  w(0, "RIFF");
  dv.setUint32(4, 36 + dataLen, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, nch, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * nch * 2, true);
  dv.setUint16(32, nch * 2, true);
  dv.setUint16(34, 16, true);
  w(36, "data");
  dv.setUint32(40, dataLen, true);

  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      dv.setInt16(o, Math.round(v * 32767), true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

// 32-bit float WAV: doesn't clamp, so a signal pushed past 0 dBFS (amplitude
// > 1) is stored intact instead of being squashed. Only used by /amplify
// when clipping wasn't limited.
function encodeWavFloat32(channels, rate) {
  const nch = channels.length;
  const frames = channels[0].length;
  const dataLen = frames * nch * 4;
  const buf = new ArrayBuffer(44 + dataLen);
  const dv = new DataView(buf);
  const w = (o, str) => [...str].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));

  w(0, "RIFF");
  dv.setUint32(4, 36 + dataLen, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 3, true); // 3 = IEEE float
  dv.setUint16(22, nch, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * nch * 4, true);
  dv.setUint16(32, nch * 4, true);
  dv.setUint16(34, 32, true);
  w(36, "data");
  dv.setUint32(40, dataLen, true);

  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      dv.setFloat32(o, channels[c][i], true);
      o += 4;
    }
  }
  return new Uint8Array(buf);
}

// ---------- encoding ----------

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function runEncoder(enc, channels) {
  const total = channels[0].length;
  const BLOCK = 1 << 16;
  const parts = [];

  for (let o = 0; o < total; o += BLOCK) {
    const chunk = channels.map((c) => c.subarray(o, Math.min(o + BLOCK, total)));
    // encode() returns memory owned by the encoder, so it must be copied
    parts.push(enc.encode(chunk).slice());
  }
  parts.push(enc.finalize().slice());

  return concat(parts);
}

async function encode(fmt, channels, rate, opts = {}) {
  channels = channels.slice(0, 2); // encoders support mono or stereo

  if (fmt === "wav") return encodeWav(channels, rate);

  if (fmt === "flac") {
    return abEncode(new Audio(channels, rate), "flac", { compressionLevel: 5 });
  }

  if (fmt === "ogg") {
    const enc = await createEncoder("audio/ogg", oggWasm);
    enc.configure({
      channels: channels.length,
      sampleRate: rate,
      vbrQuality: opts.oggQuality ?? 3,
    });
    return runEncoder(enc, channels);
  }

  if (fmt === "mp3") {
    const enc = await createEncoder("audio/mpeg", mp3Wasm);
    enc.configure({
      channels: channels.length,
      sampleRate: rate,
      bitrate: opts.mp3Bitrate ?? 128,
      ...(opts.mp3OutRate ? { outputSampleRate: opts.mp3OutRate } : {}),
    });
    return runEncoder(enc, channels);
  }

  throw new Error(`Can't encode ${fmt}`);
}

// ---------- routes ----------

async function loud(audio) {
  const processed = audio.channels.slice(0, 2).map((ch, i) => {
    // Audacity adds pi to the phase on the right channel
    const wet = wahwah(ch, audio.sampleRate, i % 2 === 1 ? Math.PI : 0);
    return resample(amplifyAndClip(wet, AMP_DB), audio.sampleRate, EXPORT_RATE);
  });

  // Same format out as in
  return encode(audio.fmt, processed, EXPORT_RATE, {
    oggQuality: OGG_QUALITY,
    mp3Bitrate: MP3_BITRATE,
    mp3OutRate: EXPORT_RATE,
  });
}

// Float -> 16-bit PCM -> float, like ffmpeg's aformat=sample_fmts=s16
function quantize16(channels) {
  return channels.map((c) => {
    const out = new Float32Array(c.length);
    for (let i = 0; i < c.length; i++) {
      out[i] = Math.max(-32768, Math.min(32767, Math.round(c[i] * 32768))) / 32768;
    }
    return out;
  });
}

// Discord's upload limit for bots without boosts
const ROBLOX_MAX_BYTES = 10 * 1024 * 1024;

// 16-bit PCM WAV from floats that quantize16() already rounded
function encodeWavPcm16(channels, rate) {
  const nch = channels.length;
  const frames = channels[0].length;
  const dataLen = frames * nch * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const dv = new DataView(buf);
  const w = (o, str) => [...str].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));

  w(0, "RIFF");
  dv.setUint32(4, 36 + dataLen, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, nch, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * nch * 2, true);
  dv.setUint16(32, nch * 2, true);
  dv.setUint16(34, 16, true);
  w(36, "data");
  dv.setUint32(40, dataLen, true);

  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      dv.setInt16(o, Math.round(channels[c][i] * 32768), true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

// Just a 16-bit conversion (like ffmpeg's aformat=sample_fmts=s16): no lossy
// re-encode. Returns the WAV plus loudness stats and a waveform.
async function roblox(audio) {
  const nch = Math.min(2, audio.channels.length);
  const frames = audio.channels[0].length;
  const wavBytes = 44 + frames * nch * 2;
  if (wavBytes > ROBLOX_MAX_BYTES) {
    throw new Error(
      `A 16-bit WAV of this file would be ${(wavBytes / 1048576).toFixed(1)} MB, ` +
        `over Discord's ${ROBLOX_MAX_BYTES / 1048576} MB upload limit. Use a shorter clip.`
    );
  }

  const channels = quantize16(audio.channels.slice(0, nch));
  const wav = encodeWavPcm16(channels, audio.sampleRate);
  const duration = frames / audio.sampleRate;
  const png = await waveformPng(channels);

  return frame(
    {
      duration,
      bitrate: duration > 0 ? Math.round((wav.length * 8) / duration / 1000) : 0,
      sampleRate: audio.sampleRate,
      lufs: loudness(channels, audio.sampleRate),
      peak: truePeak(channels),
    },
    wav,
    png
  );
}

async function convert(audio, to) {
  if (!["ogg", "mp3", "wav", "flac"].includes(to)) {
    throw new Error("Format must be ogg, mp3, wav or flac.");
  }
  return encode(to, audio.channels, audio.sampleRate);
}

// Re-encode as ogg vorbis at a chosen sample rate and vorbis quality
// (-1..10, Audacity's vorbis quality slider scale).
async function exportAudio(audio, hz, quality) {
  if (!(hz > 0)) throw new Error("hz must be a positive number.");
  const channels = audio.channels.map((ch) => resample(ch, audio.sampleRate, hz));
  return encode("ogg", channels, hz, { oggQuality: quality });
}

// Several files in, one file out in the format of the main (middle) file.
async function merge(input, mainIdx) {
  const views = splitParts(input);
  if (views.length < 2) throw new Error("Need at least two files to merge.");
  if (!(mainIdx >= 0 && mainIdx < views.length)) mainIdx = 0;

  // slice() gives each decoder its own buffer (no byteOffset to trip over)
  const decoded = [];
  for (const v of views) decoded.push(await decode(v.slice()));

  const fmt = decoded[mainIdx].fmt;
  const { channels, rate } = joinAudio(decoded, mainIdx);
  return { out: await encode(fmt, channels, rate), fmt };
}

async function adjust(audio, speed, pitch) {
  const sRatio = speedRatio(speed);
  const pRatio = semitoneRatio(pitch);

  let channels = audio.channels;
  if (pRatio !== 1) channels = channels.map((ch) => pitchShift(ch, pRatio));
  if (sRatio !== 1) channels = channels.map((ch) => resample(ch, sRatio, 1));

  return encode(audio.fmt, channels, audio.sampleRate);
}

// start/end are seconds, either may be null (meaning "from the very start" /
// "to the very end"). part picks which side of the two cut points to keep.
async function cutAudio(audio, start, end, part) {
  const rate = audio.sampleRate;
  const total = audio.channels[0].length;
  const duration = total / rate;

  let s = start == null ? 0 : Math.max(0, Math.min(duration, start));
  let e = end == null ? duration : Math.max(0, Math.min(duration, end));
  if (e < s) [s, e] = [e, s];

  let from, to;
  if (part === "left") {
    from = 0;
    to = s;
  } else if (part === "right") {
    from = e;
    to = duration;
  } else {
    from = s;
    to = e;
  }

  const i0 = Math.round(from * rate);
  const i1 = Math.round(to * rate);
  if (i1 <= i0) throw new Error("That cut is empty — check the timestamps.");

  const channels = audio.channels.map((ch) => ch.slice(i0, i1));
  return encode(audio.fmt, channels, rate);
}

async function amplify(audio, db, allowClipping) {
  const requestedGain = 10 ** (db / 20);
  const peak = peakAbs(audio.channels);

  // ogg/wav can represent a signal past 0 dBFS without hard-clipping it, so
  // the auto-limiter (Audacity-style: cap the gain so the peak lands at
  // exactly 0 dBFS) only kicks in for other formats, and only when clipping
  // wasn't explicitly allowed.
  const exempt = audio.fmt === "ogg" || audio.fmt === "wav";
  const limited = !allowClipping && !exempt;

  let gain = requestedGain;
  if (limited && peak > 0 && requestedGain > 1 / peak) {
    gain = 1 / peak;
  }

  const channels = audio.channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) out[i] = ch[i] * gain;
    return out;
  });

  if (audio.fmt === "wav" && !limited) {
    return encodeWavFloat32(channels, audio.sampleRate);
  }

  return encode(audio.fmt, channels, audio.sampleRate);
}

async function distortRoute(audio, amount) {
  const channels = distortChannels(audio.channels, amount);
  return encode(audio.fmt, channels, audio.sampleRate);
}

export default {
  async fetch(request) {
    if (request.method !== "POST") {
      return new Response("POST only", { status: 405 });
    }

    const url = new URL(request.url);
    const input = new Uint8Array(await request.arrayBuffer());

    try {
      if (url.pathname === "/merge") {
        const { out, fmt } = await merge(input, Number(url.searchParams.get("main") || 0));
        return new Response(out, {
          headers: { "Content-Type": "application/octet-stream", "X-Format": fmt },
        });
      }

      const audio = await decode(input);
      let out;
      let fmt;

      if (url.pathname === "/loud") {
        out = await loud(audio);
        fmt = audio.fmt;
      } else if (url.pathname === "/roblox") {
        out = await roblox(audio);
        fmt = "wav";
      } else if (url.pathname === "/convert") {
        fmt = url.searchParams.get("to") || "";
        out = await convert(audio, fmt);
      } else if (url.pathname === "/adjust") {
        const speed = Number(url.searchParams.get("speed") ?? 1);
        const pitch = Number(url.searchParams.get("pitch") ?? 0);
        out = await adjust(audio, speed, pitch);
        fmt = audio.fmt;
      } else if (url.pathname === "/cut") {
        const rawStart = url.searchParams.get("start");
        const rawEnd = url.searchParams.get("end");
        const start = rawStart === null ? null : Number(rawStart);
        const end = rawEnd === null ? null : Number(rawEnd);
        const part = url.searchParams.get("part") || "middle";
        out = await cutAudio(audio, start, end, part);
        fmt = audio.fmt;
      } else if (url.pathname === "/amplify") {
        const db = Number(url.searchParams.get("db") || 0);
        const allowClipping = url.searchParams.get("clipping") === "1";
        out = await amplify(audio, db, allowClipping);
        fmt = audio.fmt;
      } else if (url.pathname === "/distort") {
        const amount = Number(url.searchParams.get("amount") ?? 0);
        out = await distortRoute(audio, amount);
        fmt = audio.fmt;
      } else if (url.pathname === "/export") {
        const hz = Number(url.searchParams.get("hz") || 0);
        const quality = Number(url.searchParams.get("quality") ?? 3);
        out = await exportAudio(audio, hz, quality);
        fmt = "ogg";
      } else {
        return new Response("Not found", { status: 404 });
      }

      return new Response(out, {
        headers: { "Content-Type": "application/octet-stream", "X-Format": fmt },
      });
    } catch (e) {
      return new Response(String(e && e.message ? e.message : e), { status: 422 });
    }
  },
};
