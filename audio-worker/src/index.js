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
