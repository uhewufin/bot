// Helpers for the /merge route: unpack the framed request body and join
// several decoded files into one buffer. Pure JS, no dependencies.

// Workers have 128 MB of memory and decoded audio is 32-bit float, so cap the
// merged size (samples across all channels). 12M is ~2.3 min of 44.1 kHz stereo.
export const MAX_SAMPLES = 12_000_000;

// Request body: [u32 count], then per file [u32 length][bytes] (big endian).
// Returns views into the body, in play order.
export function splitParts(bytes) {
  if (bytes.length < 4) throw new Error("Bad merge request.");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint32(0);
  if (count > 8) throw new Error("Too many files to merge.");

  const parts = [];
  let pos = 4;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > bytes.length) throw new Error("Bad merge request.");
    const len = dv.getUint32(pos);
    pos += 4;
    if (pos + len > bytes.length) throw new Error("Bad merge request.");
    parts.push(bytes.subarray(pos, pos + len));
    pos += len;
  }
  return parts;
}

function outLength(n, from, to) {
  return from === to ? n : Math.round((n * to) / from);
}

// Linear resample straight into the merged buffer (same maths as resample()
// in index.js, just without the intermediate copy).
function resampleInto(x, from, to, out, offset) {
  if (from === to) {
    out.set(x, offset);
    return;
  }
  const n = outLength(x.length, from, to);
  const ratio = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * ratio;
    const i0 = Math.floor(p);
    const i1 = Math.min(i0 + 1, x.length - 1);
    const t = p - i0;
    out[offset + i] = x[i0] * (1 - t) + x[i1] * t;
  }
}

// parts: [{ channels: Float32Array[], sampleRate }] in play order.
// The merged file takes the sample rate of parts[mainIdx]. Output is stereo if
// any part is stereo (mono parts play in both ears), otherwise mono.
// Entries in `parts` are nulled as they are copied so the memory can be freed.
export function joinAudio(parts, mainIdx) {
  const rate = parts[mainIdx].sampleRate;
  const nch = Math.min(2, Math.max(...parts.map((p) => p.channels.length)));

  const lengths = parts.map((p) => outLength(p.channels[0].length, p.sampleRate, rate));
  const total = lengths.reduce((a, b) => a + b, 0);

  if (total === 0) throw new Error("Those files have no audio in them.");
  if (total * nch > MAX_SAMPLES) {
    const maxSecs = Math.floor(MAX_SAMPLES / nch / rate);
    throw new Error(
      `Too long to merge: ${Math.round(total / rate)}s in total, ` +
        `the limit is about ${maxSecs}s.`
    );
  }

  const channels = Array.from({ length: nch }, () => new Float32Array(total));
  let offset = 0;

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    for (let c = 0; c < nch; c++) {
      const src = p.channels[Math.min(c, p.channels.length - 1)];
      resampleInto(src, p.sampleRate, rate, channels[c], offset);
    }
    offset += lengths[i];
    parts[i] = null;
  }

  return { channels, rate };
}
