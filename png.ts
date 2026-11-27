// PNG codec for png-squeeze-01: decode any accepted 8-bit non-interlaced PNG to
// RGBA, write PNGs from chunks, and filter/unfilter rows. Written fresh for
// this entry (algorithms follow the PNG spec and the kit's documented rules).

import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
export const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of chunks, each [type, data]. */
export function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR data: width, height, bit depth 8, colour type, compression 0, filter 0, no interlace. */
export function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** The Paeth predictor of PNG filter 4. */
export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Row `cur` (bpp bytes a pixel, `prev` the row above or null) filtered by `type` into `out`. */
export function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Undo one filtered row in place: `row` holds filter byte + filtered bytes; `prev` the row above (raw samples) or null. */
export function unfilterRow(row: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const type = row[0];
  const n = row.length - 1;
  if (type === 0) return;
  if (type === 1) {
    for (let i = 1; i <= n; i++) {
      const l = i - 1 >= bpp ? row[i - bpp] : 0;
      row[i] = (row[i] + l) & 0xff;
    }
  } else if (type === 2) {
    if (prev !== null) for (let i = 1; i <= n; i++) row[i] = (row[i] + prev[i - 1]) & 0xff;
  } else if (type === 3) {
    for (let i = 1; i <= n; i++) {
      const l = i - 1 >= bpp ? row[i - bpp] : 0;
      const u = prev === null ? 0 : prev[i - 1];
      row[i] = (row[i] + ((l + u) >> 1)) & 0xff;
    }
  } else if (type === 4) {
    for (let i = 1; i <= n; i++) {
      const a = i - 1 >= bpp ? row[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i - 1];
      const c = prev !== null && i - 1 >= bpp ? prev[i - 1 - bpp] : 0;
      row[i] = (row[i] + paeth(a, b, c)) & 0xff;
    }
  } else {
    throw new Error(`unknown filter type ${type}`);
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute value. */
export function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

export interface DecodedPng {
  ok: boolean;
  why: string;
  width: number;
  height: number;
  rgba: Uint8Array;
}

/**
 * Decode an accepted 8-bit non-interlaced PNG (colour types 0, 2, 3, 4, 6;
 * chunks IHDR, PLTE, tRNS, IDAT, IEND only) to RGBA.
 */
export function decodePng(buf: Uint8Array): DecodedPng {
  const bad = (why: string): DecodedPng => ({ ok: false, why, width: 0, height: 0, rgba: new Uint8Array(0) });
  if (buf.length < 8) return bad('short file');
  for (let i = 0; i < 8; i++) if (buf[i] !== SIGNATURE[i]) return bad('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let seenIhdr = false;
  let seenIend = false;
  let seenIdat = false;
  while (at + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    if (at + 12 + len > buf.length) return bad(`chunk ${type} overruns file`);
    const data = buf.subarray(at + 8, at + 8 + len);
    const crc = new DataView(buf.buffer, buf.byteOffset + at + 8 + len, 4).getUint32(0);
    if (crc32(buf, at + 4, at + 8 + len) !== crc) return bad(`chunk ${type} has a bad CRC`);
    if (type === 'IHDR') {
      if (seenIhdr) return bad('two IHDR chunks');
      seenIhdr = true;
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      if (bitDepth !== 8) return bad('bit depth is not 8');
      if (!(colourType in CHANNELS)) return bad(`colour type ${colourType} not accepted`);
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return bad('IHDR method/interlace not accepted');
    } else if (type === 'PLTE') {
      if (colourType !== 3) return bad('PLTE with a non-palette image');
      if (seenIdat) return bad('PLTE after IDAT');
      plte = data;
    } else if (type === 'tRNS') {
      if (seenIdat) return bad('tRNS after IDAT');
      if (colourType === 4 || colourType === 6) return bad('tRNS with an alpha colour type');
      trns = data;
    } else if (type === 'IDAT') {
      seenIdat = true;
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      seenIend = true;
      if (len !== 0) return bad('IEND is not empty');
      at += 12 + len;
      break;
    } else {
      return bad(`chunk ${type} not accepted`);
    }
    at += 12 + len;
  }
  if (!seenIhdr) return bad('no IHDR');
  if (!seenIend) return bad('no IEND');
  if (at !== buf.length) return bad('bytes after IEND');
  if (colourType === 3 && plte === null) return bad('palette image without PLTE');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const idatAll = new Uint8Array(idatLen);
  let o = 0;
  for (const d of idat) {
    idatAll.set(d, o);
    o += d.length;
  }
  let inflated: Uint8Array;
  try {
    inflated = new Uint8Array(inflateSync(idatAll));
  } catch (e) {
    return bad(`IDAT does not inflate: ${(e as Error).message}`);
  }
  if (inflated.length !== raw.length) return bad(`inflated ${inflated.length} bytes, expected ${raw.length}`);
  raw.set(inflated);
  // Unfilter rows, then expand samples to RGBA.
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    unfilterRow(row, prev, bpp);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    out.set(row.subarray(1));
    prev = out;
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 6) {
      const r = (trns[0] << 8) | trns[1];
      const g = (trns[2] << 8) | trns[3];
      const b = (trns[4] << 8) | trns[5];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === r && rgba[d + 1] === g && rgba[d + 2] === b) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const v = samples[i];
      rgba[d] = v;
      rgba[d + 1] = v;
      rgba[d + 2] = v;
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 2) {
      const v = (trns[0] << 8) | trns[1];
      for (let i = 0, d = 0; i < n; i++, d += 4) if (rgba[d] === v) rgba[d + 3] = 0;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const v = samples[s];
      rgba[d] = v;
      rgba[d + 1] = v;
      rgba[d + 2] = v;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // colour type 3: palette
    const entries = plte!.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) return bad('palette index past the palette');
      rgba[d] = plte![idx * 3];
      rgba[d + 1] = plte![idx * 3 + 1];
      rgba[d + 2] = plte![idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, why: '', width, height, rgba };
}
