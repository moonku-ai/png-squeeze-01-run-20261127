// png-squeeze-01: squeeze 1280x720 screenshots into the smallest lossless PNG.
// Node 22, built-ins only (fs, path, zlib). No network, no clock, no env variation:
// the output depends only on the input bytes, so two runs are byte-identical.
//
// Pipeline per image: decode the stored RGBA PNG -> pick the cheapest colour type
// (palette <=256 colours with entries sorted by RGBA key, grey, RGB, else RGBA)
// -> choose the best PNG filter per scanline by zero-order entropy of the
// filtered row (+ a small reward for zero runs, and a penalty for switching
// filters between rows) -> deflate level 9, memLevel 6 (best of default /
// filtered strategy, chosen by output size) -> write a minimal PNG
// (IHDR, PLTE/tRNS, IDAT, IEND). Practice-set score 662,874 (baseline 420,399).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const W = 1280;
const H = 720;

// ---- CRC-32 (PNG) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, start = 0, end = b.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
const T = (s) => new TextEncoder().encode(s);

// ---- PNG decode (colour type 6, 8-bit; unfilter all five filter types) ----
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, colourType = 6;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (colourType !== 6) throw new Error('expected colour type 6 input');
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, rowBytes = w * bpp;
  const rgba = new Uint8Array(w * h * 4);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = rgba.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? rgba.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = raw[p++];
      if (f === 0) row[x] = v;
      else if (f === 1) row[x] = (v + a) & 0xff;
      else if (f === 2) row[x] = (v + b) & 0xff;
      else if (f === 3) row[x] = (v + ((a + b) >> 1)) & 0xff;
      else {
        const pa = a + b - c, paA = Math.abs(pa - a), paB = Math.abs(pa - b), paC = Math.abs(pa - c);
        const pr = paA <= paB && paA <= paC ? a : paB <= paC ? b : c;
        row[x] = (v + pr) & 0xff;
      }
    }
  }
  return { rgba, width: w, height: h };
}

// ---- PNG filters (per scanline, bpp bytes per pixel) ----
function filterRow(out, row, prev, bpp, f) {
  const n = row.length;
  if (f === 0) { out.set(row); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let pr;
    if (f === 1) pr = a;
    else if (f === 2) pr = b;
    else if (f === 3) pr = (a + b) >> 1;
    else {
      const pa = a + b - c, paA = Math.abs(pa - a), paB = Math.abs(pa - b), paC = Math.abs(pa - c);
      pr = paA <= paB && paA <= paC ? a : paB <= paC ? b : c;
    }
    out[x] = (row[x] - pr) & 0xff;
  }
}
function scoreRow(buf) {
  // Zero-order entropy of the filtered row (bits) plus a penalty per non-zero
  // byte: deflate's LZ77 loves long zero runs, so reward them a little.
  // (Tuned on the practice set: plain entropy 594,868 bytes total; this 594,433.)
  const h = new Uint32Array(256);
  let nz = 0;
  for (let i = 0; i < buf.length; i++) { h[buf[i]]++; if (buf[i] !== 0) nz++; }
  let e = 0;
  const n = buf.length;
  for (let i = 0; i < 256; i++) if (h[i]) { const p = h[i] / n; e -= p * Math.log2(p); }
  return (e * n) / 8 + 4 * nz;
}
// Penalty (bits) for switching the filter from the previous row: changing
// filters breaks deflate matches across rows, so prefer staying put unless the
// new filter is clearly better. (Tuned: 2,200 on the practice set.)
const SWITCH_PENALTY = 2200;

// ---- encode one image ----
function encode(rgba) {
  const n = W * H;
  // Analyse: unique colours, grey?, opaque?
  const seen = new Map();
  let allGrey = true, allOpaque = true;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    if (!seen.has(key)) seen.set(key, seen.size);
  }

  let colourType, bpp, samples, plte = null, trns = null;
  if (seen.size <= 256) {
    // Palette: index order = ascending 32-bit RGBA key, so neighbouring palette
    // entries hold similar colours and row filters produce small deltas.
    // (Tuned on the practice set: first-appearance order 223,385 bytes on the
    // grey-gradient image; sorted order 115,252.)
    colourType = 3; bpp = 1;
    const order = [...seen.keys()].sort((a, b) => a - b);
    const remap = new Map(order.map((k, i) => [k, i]));
    samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      samples[i] = remap.get((((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0));
    }
    plte = new Uint8Array(order.length * 3);
    for (let i = 0; i < order.length; i++) {
      plte[i * 3] = (order[i] >>> 24) & 0xff;
      plte[i * 3 + 1] = (order[i] >>> 16) & 0xff;
      plte[i * 3 + 2] = (order[i] >>> 8) & 0xff;
    }
    if (!allOpaque) {
      trns = new Uint8Array(order.length);
      for (let i = 0; i < order.length; i++) trns[i] = order[i] & 0xff;
      // Trim trailing opaque entries (decoder treats missing entries as opaque).
      let last = order.length;
      while (last > 0 && trns[last - 1] === 255) last--;
      trns = trns.subarray(0, last);
    }
  } else if (allGrey) {
    if (allOpaque) { colourType = 0; bpp = 1; samples = new Uint8Array(n); for (let i = 0; i < n; i++) samples[i] = rgba[i * 4]; }
    else { colourType = 4; bpp = 2; samples = new Uint8Array(n * 2); for (let i = 0; i < n; i++) { samples[i * 2] = rgba[i * 4]; samples[i * 2 + 1] = rgba[i * 4 + 3]; } }
  } else if (allOpaque) {
    colourType = 2; bpp = 3; samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { samples[i * 3] = rgba[i * 4]; samples[i * 3 + 1] = rgba[i * 4 + 1]; samples[i * 3 + 2] = rgba[i * 4 + 2]; }
  } else {
    colourType = 6; bpp = 4; samples = rgba;
  }

  // Per-row filter choice.
  const rowBytes = W * bpp;
  const filtered = new Uint8Array((rowBytes + 1) * H);
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  let fp = 0, prevF = -1;
  for (let y = 0; y < H; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    let bestF = 0, bestScore = Infinity, bestBuf = null;
    for (let f = 0; f < 5; f++) {
      filterRow(scratch[f], row, prev, bpp, f);
      const s = scoreRow(scratch[f]) + (f !== prevF ? SWITCH_PENALTY : 0);
      if (s < bestScore) { bestScore = s; bestF = f; bestBuf = scratch[f]; }
    }
    filtered[fp++] = bestF;
    filtered.set(bestBuf, fp);
    fp += rowBytes;
    prevF = bestF;
  }

  // Deflate level 9, memLevel 6, best of default / filtered strategy by size
  // (deterministic). memLevel 6 beat 8/9 on the practice set.
  let best = null;
  for (const strategy of [0, 1]) {
    const c = deflateSync(filtered, { level: 9, memLevel: 6, strategy });
    if (best === null || c.length < best.length) best = c;
  }
  const parts = [chunk(T('IHDR'), ihdr(W, H, colourType))];
  if (plte) parts.push(chunk(T('PLTE'), plte));
  if (trns) parts.push(chunk(T('tRNS'), trns));
  parts.push(chunk(T('IDAT'), new Uint8Array(best)));
  parts.push(chunk(T('IEND'), new Uint8Array(0)));
  const total = 8 + parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(readFileSync(join(I, id, 'image.png')));
  if (width !== W || height !== H) throw new Error(`${id}: unexpected size ${width}x${height}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba));
}
