// Pure-JS Ogg Vorbis decoder. No WebAssembly, no dependencies.
// Follows the Vorbis I specification. Supports floor type 1 (what every
// common encoder produces) and residue types 0, 1 and 2.
//
//   decodeOgg(Uint8Array) -> { channels: Float32Array[], sampleRate }

const MAX_CHANNELS = 8;

// ---------- small helpers ----------

function ilog(x) {
  let n = 0;
  while (x > 0) {
    n++;
    x = Math.floor(x / 2);
  }
  return n;
}

function float32Unpack(x) {
  let mantissa = x & 0x1fffff;
  const sign = x & 0x80000000;
  const exponent = (x & 0x7fe00000) >>> 21;
  if (sign) mantissa = -mantissa;
  return mantissa * Math.pow(2, exponent - 788);
}

function lookup1Values(entries, dim) {
  let r = Math.floor(Math.pow(entries, 1 / dim));
  while (Math.pow(r + 1, dim) <= entries) r++;
  while (r > 0 && Math.pow(r, dim) > entries) r--;
  return r;
}

// floor1 amplitude table: 255 steps of 0.546875 dB up to 1.0
const INVDB = new Float32Array(256);
for (let i = 0; i < 256; i++) INVDB[i] = Math.pow(10, ((i - 255) * 0.546875) / 20);

const FLOOR1_RANGES = [256, 128, 86, 64];

// ---------- bit reader (LSB first) ----------

class BitReader {
  constructor(buf, start = 0) {
    this.buf = buf;
    this.pos = start;
    this.bit = 0;
    this.eop = false;
  }

  bit1() {
    if (this.pos >= this.buf.length) {
      this.eop = true;
      return 0;
    }
    const v = (this.buf[this.pos] >>> this.bit) & 1;
    if (++this.bit === 8) {
      this.bit = 0;
      this.pos++;
    }
    return v;
  }

  read(n) {
    let v = 0;
    let got = 0;
    while (got < n) {
      if (this.pos >= this.buf.length) {
        this.eop = true;
        return v;
      }
      const avail = 8 - this.bit;
      const take = Math.min(avail, n - got);
      const chunk = (this.buf[this.pos] >>> this.bit) & ((1 << take) - 1);
      v += chunk * Math.pow(2, got);
      got += take;
      this.bit += take;
      if (this.bit === 8) {
        this.bit = 0;
        this.pos++;
      }
    }
    return v;
  }
}

// ---------- Ogg demux ----------

function readOggPackets(b) {
  const packets = [];
  let pos = 0;
  let serial = null;
  let cur = [];
  let lastGranule = -1;

  const u32 = (o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

  while (pos + 27 <= b.length) {
    if (b[pos] !== 0x4f || b[pos + 1] !== 0x67 || b[pos + 2] !== 0x67 || b[pos + 3] !== 0x53) {
      pos++; // resync
      continue;
    }

    const type = b[pos + 5];
    const lo = u32(pos + 6);
    const hi = u32(pos + 10);
    const granule = lo === 0xffffffff && hi === 0xffffffff ? -1 : hi * 4294967296 + lo;
    const ser = u32(pos + 14);
    const nseg = b[pos + 26];
    let dataPos = pos + 27 + nseg;

    if (serial === null) {
      if (!(type & 2)) {
        pos++;
        continue;
      }
      serial = ser;
    }

    if (ser !== serial) {
      // skip pages of other logical streams
      let total = 0;
      for (let i = 0; i < nseg; i++) total += b[pos + 27 + i];
      pos = dataPos + total;
      continue;
    }

    if (!(type & 1) && cur.length) cur = []; // dropped continuation

    for (let i = 0; i < nseg; i++) {
      const l = b[pos + 27 + i];
      cur.push(b.subarray(dataPos, Math.min(dataPos + l, b.length)));
      dataPos += l;
      if (l < 255) {
        let size = 0;
        for (const c of cur) size += c.length;
        const data = new Uint8Array(size);
        let o = 0;
        for (const c of cur) {
          data.set(c, o);
          o += c.length;
        }
        packets.push(data);
        cur = [];
      }
    }

    if (granule >= 0) lastGranule = granule;
    pos = dataPos;
    if (type & 4) break; // end of the first logical stream
  }

  return { packets, lastGranule };
}

// ---------- codebooks ----------

function readCodebook(r) {
  if (r.read(24) !== 0x564342) throw new Error("Vorbis: bad codebook");
  const dim = r.read(16);
  const entries = r.read(24);
  const lengths = new Uint8Array(entries);

  if (!r.read(1)) {
    const sparse = r.read(1);
    for (let i = 0; i < entries; i++) {
      if (sparse) lengths[i] = r.read(1) ? r.read(5) + 1 : 0;
      else lengths[i] = r.read(5) + 1;
    }
  } else {
    let len = r.read(5) + 1;
    let i = 0;
    while (i < entries) {
      const num = r.read(ilog(entries - i));
      if (len > 32 || i + num > entries) throw new Error("Vorbis: bad codebook lengths");
      for (let j = 0; j < num; j++) lengths[i + j] = len;
      i += num;
      len++;
    }
  }

  const lookupType = r.read(4);
  let vq = null;
  if (lookupType === 1 || lookupType === 2) {
    const minimum = float32Unpack(r.read(32));
    const delta = float32Unpack(r.read(32));
    const valueBits = r.read(4) + 1;
    const sequence = r.read(1);
    const lookupValues = lookupType === 1 ? lookup1Values(entries, dim) : entries * dim;
    const mult = new Float64Array(lookupValues);
    for (let i = 0; i < lookupValues; i++) mult[i] = r.read(valueBits);

    vq = new Float32Array(entries * dim);
    for (let e = 0; e < entries; e++) {
      if (!lengths[e]) continue;
      let last = 0;
      let div = 1;
      for (let d = 0; d < dim; d++) {
        let m;
        if (lookupType === 1) {
          m = mult[Math.floor(e / div) % lookupValues];
          div *= lookupValues;
        } else {
          m = mult[e * dim + d];
        }
        const v = m * delta + minimum + last;
        vq[e * dim + d] = v;
        if (sequence) last = v;
      }
    }
  } else if (lookupType !== 0) {
    throw new Error("Vorbis: bad codebook lookup type");
  }

  // assign codewords (left-aligned 32-bit), build a binary decode tree
  const c0 = [-1];
  const c1 = [-1];
  const insert = (entry, code, len) => {
    let n = 0;
    for (let j = 0; j < len; j++) {
      const bit = Math.floor(code / Math.pow(2, 31 - j)) % 2;
      const arr = bit ? c1 : c0;
      if (j === len - 1) {
        arr[n] = -(entry + 2);
      } else {
        if (arr[n] === -1) {
          arr[n] = c0.length;
          c0.push(-1);
          c1.push(-1);
        }
        n = arr[n];
      }
    }
  };

  let first = 0;
  while (first < entries && !lengths[first]) first++;

  if (first < entries) {
    const avail = new Array(33).fill(0);
    insert(first, 0, lengths[first]);
    for (let i = 1; i <= lengths[first]; i++) avail[i] = Math.pow(2, 32 - i);

    for (let i = first + 1; i < entries; i++) {
      const z = lengths[i];
      if (!z) continue;
      let y = z;
      while (y > 0 && !avail[y]) y--;
      if (y === 0) throw new Error("Vorbis: oversubscribed codebook");
      const res = avail[y];
      avail[y] = 0;
      insert(i, res, z);
      for (let k = z; k > y; k--) avail[k] = res + Math.pow(2, 32 - k);
    }
  }

  return {
    dim,
    entries,
    vq,
    decode(rd) {
      let n = 0;
      for (;;) {
        const nx = rd.bit1() ? c1[n] : c0[n];
        if (nx <= -2) return -nx - 2;
        if (nx === -1) {
          if (rd.eop) return 0;
          throw new Error("Vorbis: bad huffman code");
        }
        n = nx;
      }
    },
  };
}

// ---------- setup header ----------

function readSetup(p, channels) {
  const r = new BitReader(p, 7);

  const codebooks = [];
  const nBooks = r.read(8) + 1;
  for (let i = 0; i < nBooks; i++) codebooks.push(readCodebook(r));

  const nTime = r.read(6) + 1;
  for (let i = 0; i < nTime; i++) r.read(16);

  const floors = [];
  const nFloors = r.read(6) + 1;
  for (let i = 0; i < nFloors; i++) {
    const type = r.read(16);
    if (type !== 1) throw new Error("Vorbis: floor type 0 isn't supported");

    const partitions = r.read(5);
    const partClass = [];
    let maxClass = -1;
    for (let j = 0; j < partitions; j++) {
      const c = r.read(4);
      partClass.push(c);
      if (c > maxClass) maxClass = c;
    }

    const classDim = [];
    const classSub = [];
    const classMaster = [];
    const subBooks = [];
    for (let c = 0; c <= maxClass; c++) {
      classDim[c] = r.read(3) + 1;
      classSub[c] = r.read(2);
      classMaster[c] = classSub[c] ? r.read(8) : 0;
      subBooks[c] = [];
      for (let k = 0; k < 1 << classSub[c]; k++) subBooks[c][k] = r.read(8) - 1;
    }

    const multiplier = r.read(2) + 1;
    const rangeBits = r.read(4);
    const X = [0, 1 << rangeBits];
    for (let j = 0; j < partitions; j++) {
      for (let k = 0; k < classDim[partClass[j]]; k++) X.push(r.read(rangeBits));
    }

    const values = X.length;
    const sorted = Array.from({ length: values }, (_, k) => k).sort((a, b) => X[a] - X[b]);

    const low = new Int32Array(values);
    const high = new Int32Array(values);
    for (let k = 2; k < values; k++) {
      let lo = 0;
      let hi = 1;
      let loX = -1;
      let hiX = Infinity;
      for (let m = 0; m < k; m++) {
        if (X[m] < X[k] && X[m] > loX) {
          loX = X[m];
          lo = m;
        }
        if (X[m] > X[k] && X[m] < hiX) {
          hiX = X[m];
          hi = m;
        }
      }
      low[k] = lo;
      high[k] = hi;
    }

    floors.push({ partClass, classDim, classSub, classMaster, subBooks, multiplier, X, values, sorted, low, high });
  }

  const residues = [];
  const nRes = r.read(6) + 1;
  for (let i = 0; i < nRes; i++) {
    const type = r.read(16);
    if (type > 2) throw new Error("Vorbis: bad residue type");
    const begin = r.read(24);
    const end = r.read(24);
    const partSize = r.read(24) + 1;
    const classifications = r.read(6) + 1;
    const classbook = r.read(8);
    const cascade = [];
    for (let c = 0; c < classifications; c++) {
      const lowBits = r.read(3);
      const highBits = r.read(1) ? r.read(5) : 0;
      cascade.push(highBits * 8 + lowBits);
    }
    const books = [];
    for (let c = 0; c < classifications; c++) {
      books[c] = [];
      for (let j = 0; j < 8; j++) books[c][j] = cascade[c] & (1 << j) ? r.read(8) : -1;
    }
    residues.push({ type, begin, end, partSize, classifications, classbook, books });
  }

  const mappings = [];
  const nMaps = r.read(6) + 1;
  for (let i = 0; i < nMaps; i++) {
    if (r.read(16) !== 0) throw new Error("Vorbis: bad mapping type");
    const submaps = r.read(1) ? r.read(4) + 1 : 1;
    const coupling = [];
    if (r.read(1)) {
      const steps = r.read(8) + 1;
      const bits = ilog(channels - 1);
      for (let k = 0; k < steps; k++) {
        const magnitude = r.read(bits);
        const angle = r.read(bits);
        if (magnitude === angle || magnitude >= channels || angle >= channels) {
          throw new Error("Vorbis: bad channel coupling");
        }
        coupling.push({ magnitude, angle });
      }
    }
    if (r.read(2) !== 0) throw new Error("Vorbis: bad mapping");
    const mux = new Array(channels).fill(0);
    if (submaps > 1) for (let c = 0; c < channels; c++) mux[c] = r.read(4);
    const submapFloor = [];
    const submapResidue = [];
    for (let s = 0; s < submaps; s++) {
      r.read(8);
      submapFloor.push(r.read(8));
      submapResidue.push(r.read(8));
    }
    mappings.push({ submaps, coupling, mux, submapFloor, submapResidue });
  }

  const modes = [];
  const nModes = r.read(6) + 1;
  for (let i = 0; i < nModes; i++) {
    const blockflag = r.read(1);
    r.read(16);
    r.read(16);
    const mapping = r.read(8);
    modes.push({ blockflag, mapping });
  }

  return { codebooks, floors, residues, mappings, modes };
}

// ---------- floor 1 ----------

function renderPoint(x0, y0, x1, y1, x) {
  const dy = y1 - y0;
  const adx = x1 - x0;
  const off = Math.trunc((Math.abs(dy) * (x - x0)) / adx);
  return dy < 0 ? y0 - off : y0 + off;
}

function renderLine(x0, y0, x1, y1, out, n2) {
  const adx = x1 - x0;
  if (adx <= 0) return;
  const dy = y1 - y0;
  const base = Math.trunc(dy / adx);
  const sy = dy < 0 ? base - 1 : base + 1;
  const ady = Math.abs(dy) - Math.abs(base) * adx;
  let y = y0;
  let err = 0;
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

  if (x0 < n2) out[x0] = INVDB[clamp(y)];
  for (let x = x0 + 1; x < x1 && x < n2; x++) {
    err += ady;
    if (err >= adx) {
      err -= adx;
      y += sy;
    } else {
      y += base;
    }
    out[x] = INVDB[clamp(y)];
  }
}

function decodeFloor1(fl, r, books, n2) {
  if (!r.read(1)) return null;

  const range = FLOOR1_RANGES[fl.multiplier - 1];
  const Y = new Int32Array(fl.values);
  const yBits = ilog(range - 1);
  Y[0] = r.read(yBits);
  Y[1] = r.read(yBits);

  let off = 2;
  for (let p = 0; p < fl.partClass.length; p++) {
    const cls = fl.partClass[p];
    const cdim = fl.classDim[cls];
    const cbits = fl.classSub[cls];
    const csub = (1 << cbits) - 1;
    let cval = 0;
    if (cbits > 0) cval = books[fl.classMaster[cls]].decode(r);
    for (let j = 0; j < cdim; j++) {
      const book = fl.subBooks[cls][cval & csub];
      cval >>= cbits;
      Y[off + j] = book >= 0 ? books[book].decode(r) : 0;
    }
    off += cdim;
  }

  const final = new Int32Array(fl.values);
  const step2 = new Uint8Array(fl.values);
  final[0] = Y[0];
  final[1] = Y[1];
  step2[0] = 1;
  step2[1] = 1;

  for (let i = 2; i < fl.values; i++) {
    const lo = fl.low[i];
    const hi = fl.high[i];
    const predicted = renderPoint(fl.X[lo], final[lo], fl.X[hi], final[hi], fl.X[i]);
    const val = Y[i];
    const highroom = range - predicted;
    const lowroom = predicted;
    const room = highroom < lowroom ? highroom * 2 : lowroom * 2;

    if (val) {
      step2[lo] = 1;
      step2[hi] = 1;
      step2[i] = 1;
      if (val >= room) {
        final[i] = highroom > lowroom ? val - lowroom + predicted : predicted - val + highroom - 1;
      } else {
        final[i] = val & 1 ? predicted - ((val + 1) >> 1) : predicted + (val >> 1);
      }
    } else {
      step2[i] = 0;
      final[i] = predicted;
    }
  }

  const out = new Float32Array(n2);
  const mult = fl.multiplier;
  const order = fl.sorted;
  let lx = 0;
  let ly = final[order[0]] * mult;
  let hx = 0;
  let hy = 0;
  for (let i = 1; i < fl.values; i++) {
    const idx = order[i];
    if (step2[idx]) {
      hy = final[idx] * mult;
      hx = fl.X[idx];
      renderLine(lx, ly, hx, hy, out, n2);
      lx = hx;
      ly = hy;
    }
  }
  if (hx < n2) renderLine(hx, hy, n2, hy, out, n2);

  return out;
}

// ---------- residue ----------

function decodeResidue(res, books, r, vectors, skip, n2) {
  const type = res.type;
  let vecs = vectors;
  let skipFlags = skip;
  const chCount = vectors.length;

  if (type === 2) {
    if (skip.every(Boolean)) return;
    vecs = [new Float32Array(n2 * chCount)];
    skipFlags = [false];
  }

  const actual = type === 2 ? n2 * chCount : n2;
  const begin = Math.min(res.begin, actual);
  const end = Math.min(res.end, actual);
  const psize = res.partSize;
  const partsToRead = Math.floor((end - begin) / psize);

  if (partsToRead > 0) {
    const classbook = books[res.classbook];
    const cw = classbook.dim;
    const ncls = res.classifications;
    const classifs = vecs.map(() => new Int32Array(partsToRead + cw));

    for (let pass = 0; pass < 8; pass++) {
      let pc = 0;
      while (pc < partsToRead) {
        if (pass === 0) {
          for (let j = 0; j < vecs.length; j++) {
            if (skipFlags[j]) continue;
            let temp = classbook.decode(r);
            for (let i = cw - 1; i >= 0; i--) {
              classifs[j][i + pc] = temp % ncls;
              temp = Math.floor(temp / ncls);
            }
          }
        }

        for (let i = 0; i < cw && pc < partsToRead; i++, pc++) {
          for (let j = 0; j < vecs.length; j++) {
            if (skipFlags[j]) continue;
            const bookIdx = res.books[classifs[j][pc]][pass];
            if (bookIdx < 0) continue;

            const book = books[bookIdx];
            if (!book.vq) throw new Error("Vorbis: residue book has no vectors");
            const v = vecs[j];
            const offset = begin + pc * psize;
            const dim = book.dim;

            if (type === 0) {
              const step = psize / dim;
              for (let k = 0; k < step; k++) {
                const base = book.decode(r) * dim;
                for (let l = 0; l < dim; l++) v[offset + k + l * step] += book.vq[base + l];
              }
            } else {
              for (let k = 0; k < psize; ) {
                const base = book.decode(r) * dim;
                for (let l = 0; l < dim; l++) v[offset + k++] += book.vq[base + l];
              }
            }
          }
        }
      }
    }
  }

  if (type === 2) {
    const big = vecs[0];
    for (let c = 0; c < chCount; c++) {
      const v = vectors[c];
      for (let i = 0; i < n2; i++) v[i] = big[i * chCount + c];
    }
  }
}

// ---------- IMDCT (via DCT-IV and a complex FFT) ----------

const fftCache = new Map();
const dctCache = new Map();

function makeFFT(N) {
  if (fftCache.has(N)) return fftCache.get(N);

  const bits = Math.log2(N);
  const rev = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let x = i;
    let y = 0;
    for (let b = 0; b < bits; b++) {
      y = (y << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = y;
  }
  const cos = new Float64Array(N / 2);
  const sin = new Float64Array(N / 2);
  for (let k = 0; k < N / 2; k++) {
    cos[k] = Math.cos((2 * Math.PI * k) / N);
    sin[k] = -Math.sin((2 * Math.PI * k) / N);
  }

  const fft = (re, im) => {
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j;
          const b = a + half;
          const tr = re[b] * cos[k] - im[b] * sin[k];
          const ti = re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  };

  fftCache.set(N, fft);
  return fft;
}

function makeDct4(M) {
  if (dctCache.has(M)) return dctCache.get(M);

  const h = M / 2;
  const fft = makeFFT(h);
  const tc = new Float64Array(h);
  const ts = new Float64Array(h);
  for (let n = 0; n < h; n++) {
    const a = (-Math.PI * (n + 0.125)) / M;
    tc[n] = Math.cos(a);
    ts[n] = Math.sin(a);
  }
  const re = new Float64Array(h);
  const im = new Float64Array(h);

  const dct = (x, out) => {
    for (let n = 0; n < h; n++) {
      const a = x[2 * n];
      const b = x[M - 1 - 2 * n];
      re[n] = a * tc[n] - b * ts[n];
      im[n] = a * ts[n] + b * tc[n];
    }
    fft(re, im);
    for (let k = 0; k < h; k++) {
      const sr = re[k] * tc[k] - im[k] * ts[k];
      const si = re[k] * ts[k] + im[k] * tc[k];
      out[2 * k] = sr;
      out[M - 1 - 2 * k] = -si;
    }
  };

  dctCache.set(M, dct);
  return dct;
}

// y[i] = sum_k X[k] cos(2pi/n (i + 1/2 + n/4)(k + 1/2)),  n = 2M
function imdct(spec, M, out) {
  const D = new Float64Array(M);
  makeDct4(M)(spec, D);
  const n = 2 * M;
  const half = M / 2;
  for (let i = 0; i < n; i++) {
    const m = i + half;
    out[i] = m < M ? D[m] : m < 2 * M ? -D[2 * M - 1 - m] : -D[m - 2 * M];
  }
}

// ---------- windows ----------

const windowCache = new Map();

function slope(j, len) {
  const s = Math.sin((Math.PI / 2) * ((j + 0.5) / len));
  return Math.sin((Math.PI / 2) * s * s);
}

function getWindow(n, blockflag, prev, next, bs0) {
  const key = `${n}:${blockflag}:${prev}:${next}`;
  if (windowCache.has(key)) return windowCache.get(key);

  const w = new Float32Array(n);
  const n2 = n >> 1;

  let ls = 0;
  let le = n2;
  if (blockflag && !prev) {
    ls = n / 4 - bs0 / 4;
    le = n / 4 + bs0 / 4;
  }
  for (let i = 0; i < n2; i++) w[i] = i < ls ? 0 : i >= le ? 1 : slope(i - ls, le - ls);

  let rs = n2;
  let re = n;
  if (blockflag && !next) {
    rs = (3 * n) / 4 - bs0 / 4;
    re = (3 * n) / 4 + bs0 / 4;
  }
  for (let i = n2; i < n; i++) w[i] = i < rs ? 1 : i >= re ? 0 : slope(re - rs - 1 - (i - rs), re - rs);

  windowCache.set(key, w);
  return w;
}

// ---------- main entry ----------

// Scale applied after the IMDCT so output lands in the usual -1..1 range.
const IMDCT_SCALE = 1;

export function decodeOgg(bytes) {
  const { packets, lastGranule } = readOggPackets(bytes);
  if (packets.length < 3) throw new Error("Ogg: no audio stream found");

  const head = packets[0];
  const tag = (p, s) => s.split("").every((c, i) => p[i + 1] === c.charCodeAt(0));
  if (head[0] !== 1 || !tag(head, "vorbis")) {
    if (String.fromCharCode(...head.subarray(0, 8)) === "OpusHead") {
      throw new Error("Ogg Opus isn't supported (only Ogg Vorbis).");
    }
    throw new Error("Ogg: this isn't a Vorbis stream.");
  }

  // identification header
  const id = new BitReader(head, 7);
  if (id.read(32) !== 0) throw new Error("Vorbis: unsupported version");
  const channels = id.read(8);
  const sampleRate = id.read(32);
  id.read(32);
  id.read(32);
  id.read(32);
  const bs = [1 << id.read(4), 1 << id.read(4)];

  if (channels < 1 || channels > MAX_CHANNELS) throw new Error(`Vorbis: ${channels} channels isn't supported`);
  if (bs[0] > bs[1] || bs[0] < 64 || bs[1] > 8192) throw new Error("Vorbis: bad block sizes");

  const setupPacket = packets[2];
  if (setupPacket[0] !== 5 || !tag(setupPacket, "vorbis")) throw new Error("Vorbis: missing setup header");
  const setup = readSetup(setupPacket, channels);
  const modeBits = ilog(setup.modes.length - 1);

  // pass 1: block sizes and centre positions
  const audio = [];
  const meta = [];
  let center = 0;
  let prevN = 0;
  for (let i = 3; i < packets.length; i++) {
    const p = packets[i];
    if (!p.length) continue;
    const r = new BitReader(p, 0);
    if (r.read(1) !== 0) continue; // not an audio packet
    const mode = r.read(modeBits);
    if (mode >= setup.modes.length) continue;
    const blockflag = setup.modes[mode].blockflag;
    const n = bs[blockflag];
    center = prevN === 0 ? n / 2 : center + prevN / 4 + n / 4;
    audio.push(p);
    meta.push({ mode, blockflag, n, center });
    prevN = n;
  }

  if (audio.length < 2) throw new Error("Ogg: audio stream too short");

  const first = meta[0].center;
  const last = meta[meta.length - 1];
  const buffers = Array.from({ length: channels }, () => new Float32Array(last.center + last.n / 2));

  // pass 2: decode
  const imdctOut = new Float64Array(8192);
  for (let k = 0; k < audio.length; k++) {
    const { mode, blockflag, n, center: c } = meta[k];
    const r = new BitReader(audio[k], 0);
    r.read(1);
    r.read(modeBits);

    let prevFlag = 0;
    let nextFlag = 0;
    if (blockflag) {
      prevFlag = r.read(1);
      nextFlag = r.read(1);
    }

    const n2 = n >> 1;
    const mapping = setup.mappings[setup.modes[mode].mapping];

    const curves = [];
    const nonzero = [];
    for (let ch = 0; ch < channels; ch++) {
      const floor = setup.floors[mapping.submapFloor[mapping.mux[ch]]];
      const curve = decodeFloor1(floor, r, setup.codebooks, n2);
      curves.push(curve);
      nonzero.push(curve !== null);
    }

    const nz = nonzero.slice();
    for (const { magnitude, angle } of mapping.coupling) {
      if (nz[magnitude] || nz[angle]) {
        nz[magnitude] = true;
        nz[angle] = true;
      }
    }

    const spectra = Array.from({ length: channels }, () => new Float32Array(n2));
    for (let s = 0; s < mapping.submaps; s++) {
      const chs = [];
      for (let ch = 0; ch < channels; ch++) if (mapping.mux[ch] === s) chs.push(ch);
      if (!chs.length) continue;
      decodeResidue(
        setup.residues[mapping.submapResidue[s]],
        setup.codebooks,
        r,
        chs.map((ch) => spectra[ch]),
        chs.map((ch) => !nz[ch]),
        n2
      );
    }

    // inverse channel coupling
    for (let s = mapping.coupling.length - 1; s >= 0; s--) {
      const M = spectra[mapping.coupling[s].magnitude];
      const A = spectra[mapping.coupling[s].angle];
      for (let i = 0; i < n2; i++) {
        const m = M[i];
        const a = A[i];
        if (m > 0) {
          if (a > 0) {
            A[i] = m - a;
          } else {
            A[i] = m;
            M[i] = m + a;
          }
        } else if (a > 0) {
          A[i] = m + a;
        } else {
          A[i] = m;
          M[i] = m - a;
        }
      }
    }

    const win = getWindow(n, blockflag, prevFlag, nextFlag, bs[0]);
    const start = c - n2;

    for (let ch = 0; ch < channels; ch++) {
      const curve = curves[ch];
      if (!curve) continue; // channel is silent in this block
      const sp = spectra[ch];
      for (let i = 0; i < n2; i++) sp[i] *= curve[i];
      imdct(sp, n2, imdctOut);
      const buf = buffers[ch];
      for (let i = 0; i < n; i++) buf[start + i] += imdctOut[i] * win[i] * IMDCT_SCALE;
    }
  }

  // trim to the real length given by the last page's granule position
  let total = last.center - first;
  if (lastGranule >= 0 && lastGranule < total) total = lastGranule;

  return {
    channels: buffers.map((b) => b.slice(first, first + total)),
    sampleRate,
  };
}
