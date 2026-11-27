// png-squeeze-01 entry: squeeze each 1280x720 screenshot into the smallest
// lossless PNG. Per image: pick the best colour form (palette by count /
// luminance / RGB order, grey, RGB(A), tRNS key), screen filter choices with
// zlib, then compress the winner with a zopfli-style optimal-parse DEFLATE
// (hash-chain matches, dynamic-programming parse, per-block Huffman trees).
// Deterministic: fixed parameters, no clock, no randomness, no network.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.ts';
import { encodeImage } from './encode.ts';

const I = '/input';
const O = '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height).png);
}
