// DEFLATE encoder for png-squeeze-01: LZ77 with hash chains, a dynamic-programming
// optimal parser (zopfli-style, bounded work, no wall clock), per-block Huffman
// trees (dynamic or fixed, whichever is smaller), and a zlib wrapper. Written
// fresh for this entry; the DEFLATE format follows RFC 1951.

import { adler32 } from './png.ts';

// ---- DEFLATE tables (RFC 1951) ----

/** Length symbol i (257..285): base length, extra bits. */
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];

/** Distance symbol i (0..29): base distance, extra bits. */
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
  2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length symbol for a match length (3..258). */
export function lengthSymbol(len: number): number {
  if (len >= 258) return 285;
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

/** Distance symbol for a match distance (1..32768). */
export function distSymbol(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** For each possible longest-match length L (0..258), the candidate match lengths
 *  the optimal parser tries: the largest length of each length-code range up to L. */
const CANDIDATES: number[][] = (() => {
  const out: number[][] = [];
  for (let L = 0; L <= 258; L++) {
    const c: number[] = [];
    if (L >= 3) {
      for (let s = 0; s < 29; s++) {
        const max = LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
        const v = Math.min(L, max);
        if (v >= 3 && (c.length === 0 || c[c.length - 1] !== v)) c.push(v);
      }
    }
    out.push(c);
  }
  return out;
})();

// ---- Bit writer (DEFLATE packs bits LSB-first) ----

class BitWriter {
  buf: Uint8Array;
  at = 0;
  bitBuf = 0;
  bitLen = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  writeBits(value: number, len: number): void {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }

  /** Align to a byte boundary, flushing any partial byte as zeros. */
  align(): void {
    if (this.bitLen > 0) {
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitLen = 0;
    }
  }

  finish(): Uint8Array {
    this.align();
    return this.buf.subarray(0, this.at);
  }
}

// ---- Huffman codes ----

/** Reverse the low `len` bits of `code` (DEFLATE writes Huffman codes MSB-first). */
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

/**
 * Code lengths from symbol frequencies, capped at `maxBits`, by the classic
 * heap construction with zlib's overflow redistribution. Returns lengths
 * (0 = unused). At least one symbol gets a length when any frequency is > 0.
 */
export function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = 1;
    return lengths;
  }
  // Heap of [frequency, depth-list] nodes; combine the two smallest until one left.
  interface Node {
    f: number;
    syms: number[];
  }
  const heap: Node[] = [];
  const push = (nd: Node) => {
    heap.push(nd);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): Node => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push({ f: freq[i], syms: [i] });
  const depth = new Int32Array(n);
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    for (const s of a.syms) depth[s]++;
    for (const s of b.syms) depth[s]++;
    push({ f: a.f + b.f, syms: a.syms.concat(b.syms) });
  }
  // Cap lengths at maxBits, then repair the Kraft sum to exactly 1 (a complete
  // code) by exact integer arithmetic: S = sum 2^(maxBits - len) must equal
  // 2^maxBits. Each repair step splits a leaf at the deepest sub-max length
  // into two children and drops one leaf at maxBits, reducing S by exactly 1.
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (depth[i] > 0) {
      const d = Math.min(depth[i], maxBits);
      lengths[i] = d;
      blCount[d]++;
    }
  }
  const full = 1 << maxBits;
  let s = 0;
  for (let b = 1; b <= maxBits; b++) s += blCount[b] * (1 << (maxBits - b));
  while (s > full) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0 || blCount[maxBits] === 0) break; // cannot repair further
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    s -= 1;
  }
  // Reassign lengths from the capped counts: shortest lengths to the most frequent symbols.
  const order = [...Array(n).keys()].filter((i) => freq[i] > 0).sort((a, b) => freq[b] - freq[a] || a - b);
  lengths.fill(0);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let j = 0; j < blCount[bits]; j++) lengths[order[k++]] = bits;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: { code, len } per symbol (code already bit-reversed for DEFLATE). */
export function codesFromLengths(lengths: Uint8Array): { code: Uint16Array; len: Uint8Array } {
  const max = Math.max(0, ...lengths);
  const count = new Int32Array(max + 1);
  for (const l of lengths) if (l > 0) count[l]++;
  const next = new Int32Array(max + 2);
  let code = 0;
  for (let b = 1; b <= max; b++) {
    code = (code + count[b - 1]) << 1;
    next[b] = code;
  }
  const outCode = new Uint16Array(lengths.length);
  const outLen = new Uint8Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) {
      outCode[s] = reverseBits(next[l]++, l);
      outLen[s] = l;
    }
  }
  return { code: outCode, len: outLen };
}

// ---- LZ77 match finding (hash chains) ----

/** 3-byte hash into a 15-bit table. */
function hash3(data: Uint8Array, i: number): number {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
}

interface MatchInfo {
  longest: Int16Array;
  dist: Int32Array;
}

/**
 * Longest match (and its distance) at every position, by hash chains.
 * `maxChain` bounds the walk; a match of `niceLen` or more ends the search early.
 */
export function findMatches(data: Uint8Array, maxChain: number, niceLen: number): MatchInfo {
  const n = data.length;
  const longest = new Int16Array(n);
  const dist = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const maxLen = 258;
  for (let i = 0; i < n; i++) {
    let best = 0;
    let bestDist = 0;
    if (i + 3 <= n) {
      const h = hash3(data, i);
      let cand = head[h];
      let chain = maxChain;
      const limit = Math.min(maxLen, n - i);
      while (cand >= 0 && chain-- > 0) {
        const d = i - cand;
        if (d > 32768) break;
        // Quick reject: the bytes just past the current best must match.
        if (best > 0) {
          if (data[cand + best] !== data[i + best]) {
            cand = prev[cand];
            continue;
          }
        } else if (data[cand] !== data[i]) {
          cand = prev[cand];
          continue;
        }
        let l = 0;
        while (l < limit && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          bestDist = d;
          if (l >= niceLen || l >= limit) break;
          if (l >= 32) chain = Math.min(chain, 32);
        }
        cand = prev[cand];
      }
      prev[i] = head[h];
      head[h] = i;
    }
    longest[i] = best;
    dist[i] = bestDist;
  }
  return { longest, dist };
}

// ---- Lazy parsing (for comparison) ----

/** Standard lazy matching over data[bs, be) using the precomputed matches:
 *  a match is taken unless the next position starts a longer one. */
export function lazyParse(
  data: Uint8Array,
  bs: number,
  be: number,
  longest: Int16Array,
  dist: Int32Array,
): Parse {
  const toks: number[] = [];
  const dists: number[] = [];
  let i = bs;
  while (i < be) {
    // A match must not cross this block's end: the next block parses from be.
    const len = Math.min(longest[i], be - i);
    if (len >= 3 && i + 1 < be && Math.min(longest[i + 1], be - (i + 1)) > len) {
      toks.push(data[i]);
      dists.push(0);
      i++;
    } else if (len >= 3) {
      toks.push(256 + len);
      dists.push(dist[i]);
      i += len;
    } else {
      toks.push(data[i]);
      dists.push(0);
      i++;
    }
  }
  return { toks: Int32Array.from(toks), dists: Int32Array.from(dists), count: toks.length };
}

/** Compress with lazy matching (same matcher and block emission as deflateRaw). */
export function deflateLazy(data: Uint8Array, opts: DeflateOptions = {}): Uint8Array {
  const maxChain = opts.maxChain ?? 256;
  const niceLen = opts.niceLen ?? 128;
  const blockSize = opts.blockSize ?? 131072;
  const n = data.length;
  if (n === 0) return deflateRaw(data, opts);
  const { longest, dist } = findMatches(data, maxChain, niceLen);
  const bw = new BitWriter(n + 1024);
  for (let bs = 0; bs < n; bs += blockSize) {
    const be = Math.min(n, bs + blockSize);
    const p = lazyParse(data, bs, be, longest, dist);
    emitBlock(bw, p.toks, p.dists, data.subarray(bs, be), be === n);
  }
  return bw.finish();
}

// ---- Optimal parsing (dynamic programming, per block) ----

interface Parse {
  /** Token per symbol: < 256 = literal byte, >= 256 = match length (token - 256). */
  toks: Int32Array;
  /** Distance per symbol (0 for literals). */
  dists: Int32Array;
  count: number;
}

/**
 * Optimal parse of data[bs, be) under the given per-symbol bit costs.
 * litCost: cost of each literal byte (0..255). lenCostByLen: cost of a match of
 * each length (3..258, length-symbol cost + extra bits). distCost: cost of each
 * distance symbol (0..29).
 */
function parseBlock(
  data: Uint8Array,
  bs: number,
  be: number,
  litCost: Uint8Array,
  lenCostByLen: Uint16Array,
  distCost: Uint8Array,
  longest: Int16Array,
  dist: Int32Array,
): Parse {
  const m = be - bs;
  const INF = 1 << 30;
  const dp = new Int32Array(m + 1).fill(INF);
  const choice = new Int32Array(m + 1);
  const choiceDist = new Int32Array(m + 1);
  dp[0] = 0;
  for (let i = 0; i < m; i++) {
    const base = dp[i];
    if (base === INF) continue;
    const pos = bs + i;
    const lit = base + litCost[data[pos]];
    if (lit < dp[i + 1]) {
      dp[i + 1] = lit;
      choice[i + 1] = 0;
    }
    const L = longest[pos];
    if (L >= 3) {
      const ds = distSymbol(dist[pos]);
      const dc = distCost[ds] + DIST_EXTRA[ds];
      const cands = CANDIDATES[L];
      for (let k = 0; k < cands.length; k++) {
        const c = cands[k];
        if (i + c > m) break;
        const cost = base + lenCostByLen[c] + dc;
        if (cost < dp[i + c]) {
          dp[i + c] = cost;
          choice[i + c] = c;
          choiceDist[i + c] = dist[pos];
        }
      }
    }
  }
  // Backtrack.
  const toks: number[] = [];
  const dists: number[] = [];
  let pos = m;
  while (pos > 0) {
    const c = choice[pos];
    if (c === 0) {
      toks.push(data[bs + pos - 1]);
      dists.push(0);
      pos--;
    } else {
      toks.push(256 + c);
      dists.push(choiceDist[pos]);
      pos -= c;
    }
  }
  toks.reverse();
  dists.reverse();
  return { toks: Int32Array.from(toks), dists: Int32Array.from(dists), count: toks.length };
}

// ---- Block emission ----

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Fixed (static) Huffman lengths: literal/length and distance. */
function fixedLengths(): { lit: Uint8Array; dist: Uint8Array } {
  const lit = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Uint8Array(32).fill(5);
  return { lit, dist };
}

/** Bit cost of emitting tokens with the given lengths. */
function symbolBits(
  toks: Int32Array,
  dists: Int32Array,
  litLen: Uint8Array,
  distLen: Uint8Array,
): number {
  let bits = 0;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t < 256) bits += litLen[t];
    else {
      const len = t - 256;
      const s = lengthSymbol(len);
      bits += litLen[s] + LEN_EXTRA[s - 257];
      const d = distSymbol(dists[k]);
      bits += distLen[d] + DIST_EXTRA[d];
    }
  }
  bits += litLen[256]; // end of block
  return bits;
}

/** Run-length encode the code-length sequence (values 0..15) with symbols 16/17/18. */
function rleLengths(seq: Uint8Array): { syms: number[]; extras: number[]; freq: Uint32Array } {
  const syms: number[] = [];
  const extras: number[] = [];
  const freq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v !== 0) {
      syms.push(v);
      freq[v]++;
      i++;
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16);
        extras.push(take - 3);
        freq[16]++;
        i += take;
        run -= take;
      }
      while (run > 0) {
        syms.push(v);
        freq[v]++;
        i++;
        run--;
      }
    } else {
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push(18);
        extras.push(take - 11);
        freq[18]++;
        i += take;
        run -= take;
      }
      if (run >= 3) {
        syms.push(17);
        extras.push(run - 3);
        freq[17]++;
        i += run;
        run = 0;
      }
      while (run > 0) {
        syms.push(0);
        freq[0]++;
        i++;
        run--;
      }
    }
  }
  return { syms, extras, freq };
}

/**
 * Emit one DEFLATE block for `toks`/`dists` (symbols of data[bs, be)) as dynamic,
 * fixed or stored, whichever is smallest. `bw` receives the bits (without the
 * 3-bit block header's BFINAL, which the caller writes via `isLast`).
 */
function emitBlock(
  bw: BitWriter,
  toks: Int32Array,
  dists: Int32Array,
  raw: Uint8Array,
  isLast: boolean,
): void {
  // Frequencies.
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t < 256) litFreq[t]++;
    else {
      litFreq[lengthSymbol(t - 256)]++;
      distFreq[distSymbol(dists[k])]++;
    }
  }
  litFreq[256]++;

  // Dynamic lengths.
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  if (distLen.every((l) => l === 0)) distLen[0] = 1; // no matches: declare one dist code
  let hlit = 257;
  for (let i = 287; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 31; i >= 1; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLen.subarray(0, hlit));
  seq.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(seq);
  let clLen = huffmanLengths(rle.freq, 7);
  // A code-length code of one symbol is not a complete code: add a dummy length-1 symbol.
  let clUsed = 0;
  for (const l of clLen) if (l > 0) clUsed++;
  if (clUsed === 1) {
    for (const s of CL_ORDER) {
      if (clLen[s] === 0) {
        clLen[s] = 1;
        break;
      }
    }
  }
  let hclen = 4;
  for (let i = 18; i >= 4; i--) if (clLen[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  const cl = codesFromLengths(clLen);
  let dynHeaderBits = 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    dynHeaderBits += cl.len[s];
    if (s === 16) dynHeaderBits += 2;
    else if (s === 17) dynHeaderBits += 3;
    else if (s === 18) dynHeaderBits += 7;
  }
  const dynBits = 3 + dynHeaderBits + symbolBits(toks, dists, litLen, distLen);

  // Fixed lengths.
  const fixed = fixedLengths();
  const fixBits = 3 + symbolBits(toks, dists, fixed.lit, fixed.dist);

  // Stored: 3 bits + alignment + 5 bytes per 64 KiB chunk + data.
  const storedBits = 3 + 7 + Math.ceil(raw.length / 65535) * 40 + raw.length * 8;

  if (storedBits <= dynBits && storedBits <= fixBits) {
    for (let at = 0; at < raw.length; at += 65535) {
      const chunk = raw.subarray(at, Math.min(raw.length, at + 65535));
      const last = at + 65535 >= raw.length && isLast;
      bw.writeBits(last ? 1 : 0, 1);
      bw.writeBits(0, 2);
      bw.align();
      const len = chunk.length;
      bw.buf[bw.at++] = len & 0xff;
      bw.buf[bw.at++] = (len >>> 8) & 0xff;
      bw.buf[bw.at++] = ~len & 0xff;
      bw.buf[bw.at++] = (~len >>> 8) & 0xff;
      bw.buf.set(chunk, bw.at);
      bw.at += len;
    }
    return;
  }

  if (fixBits <= dynBits) {
    bw.writeBits(isLast ? 1 : 0, 1);
    bw.writeBits(1, 2);
    const litC = codesFromLengths(fixed.lit);
    const distC = codesFromLengths(fixed.dist);
    writeSymbols(bw, toks, dists, litC, distC);
    return;
  }

  // Dynamic.
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  let e = 0;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    bw.writeBits(cl.code[s], cl.len[s]);
    if (s === 16) bw.writeBits(rle.extras[e++], 2);
    else if (s === 17) bw.writeBits(rle.extras[e++], 3);
    else if (s === 18) bw.writeBits(rle.extras[e++], 7);
  }
  const litC = codesFromLengths(litLen);
  const distC = codesFromLengths(distLen);
  writeSymbols(bw, toks, dists, litC, distC);
}

function writeSymbols(
  bw: BitWriter,
  toks: Int32Array,
  dists: Int32Array,
  litC: { code: Uint16Array; len: Uint8Array },
  distC: { code: Uint16Array; len: Uint8Array },
): void {
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t < 256) {
      bw.writeBits(litC.code[t], litC.len[t]);
    } else {
      const len = t - 256;
      const s = lengthSymbol(len);
      bw.writeBits(litC.code[s], litC.len[s]);
      if (LEN_EXTRA[s - 257] > 0) bw.writeBits(len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const d = distSymbol(dists[k]);
      bw.writeBits(distC.code[d], distC.len[d]);
      if (DIST_EXTRA[d] > 0) bw.writeBits(dists[k] - DIST_BASE[d], DIST_EXTRA[d]);
    }
  }
  bw.writeBits(litC.code[256], litC.len[256]);
}

// ---- Top level ----

export interface DeflateOptions {
  maxChain?: number;
  niceLen?: number;
  blockSize?: number;
  iterations?: number;
  /** How the DP's first cost model is built: 'fixed' (static Huffman lengths)
   *  or 'lazy' (lengths from a lazy parse of the block). */
  initCost?: 'fixed' | 'lazy';
}

/**
 * Compress `data` to a raw DEFLATE stream (no zlib wrapper). Deterministic:
 * fixed parameters, no clock, no randomness.
 */
export function deflateRaw(data: Uint8Array, opts: DeflateOptions = {}): Uint8Array {
  const maxChain = opts.maxChain ?? 256;
  const niceLen = opts.niceLen ?? 128;
  const blockSize = opts.blockSize ?? 131072;
  const iterations = opts.iterations ?? 2;
  const initCost = opts.initCost ?? 'fixed';
  const n = data.length;
  if (n === 0) {
    const bw = new BitWriter(8);
    bw.writeBits(1, 1);
    bw.writeBits(1, 2);
    const fixed = fixedLengths();
    const litC = codesFromLengths(fixed.lit);
    bw.writeBits(litC.code[256], litC.len[256]);
    return bw.finish();
  }
  const { longest, dist } = findMatches(data, maxChain, niceLen);
  const bw = new BitWriter(n + 1024);
  // Cost models.
  const fixed = fixedLengths();
  const litCost = new Uint8Array(288);
  const distCost = new Uint8Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = fixed.lit[i];
  distCost.fill(5);
  const lenCostByLen = new Uint16Array(259);
  const rebuildLenCost = () => {
    for (let len = 3; len <= 258; len++) {
      const s = lengthSymbol(len);
      lenCostByLen[len] = litCost[s] + LEN_EXTRA[s - 257];
    }
  };
  rebuildLenCost();

  /** Rebuild the DP cost model from a token stream's frequencies. Symbols the
   *  tokens never use keep their static-Huffman cost (a moderate penalty that
   *  never locks the parser out of them). */
  const costsFromTokens = (toks: Int32Array, dists: Int32Array) => {
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(32);
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t < 256) litFreq[t]++;
      else {
        litFreq[lengthSymbol(t - 256)]++;
        distFreq[distSymbol(dists[k])]++;
      }
    }
    litFreq[256]++;
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    for (let i = 0; i < 288; i++) litCost[i] = ll[i] === 0 ? fixed.lit[i] : ll[i];
    for (let i = 0; i < 30; i++) distCost[i] = dl[i] === 0 ? 5 : dl[i];
    rebuildLenCost();
  };

  for (let bs = 0; bs < n; bs += blockSize) {
    const be = Math.min(n, bs + blockSize);
    const isLast = be === n;
    let toks: Int32Array = new Int32Array(0);
    let dists: Int32Array = new Int32Array(0);
    // A lazy parse first gives the cost model a realistic starting point.
    if (initCost === 'lazy') {
      const lp = lazyParse(data, bs, be, longest, dist);
      costsFromTokens(lp.toks, lp.dists);
    }
    // Parse, then refine the cost model from the parse's frequencies, and parse again.
    for (let it = 0; it < iterations; it++) {
      const p = parseBlock(data, bs, be, litCost, lenCostByLen, distCost, longest, dist);
      toks = p.toks;
      dists = p.dists;
      if (it + 1 < iterations) costsFromTokens(toks, dists);
    }
    emitBlock(bw, toks, dists, data.subarray(bs, be), isLast);
  }
  return bw.finish();
}

/** A raw DEFLATE stream wrapped as a zlib stream (header 0x78 0x9C + Adler-32). */
export function zlibWrap(rawDeflate: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(data));
  return out;
}
