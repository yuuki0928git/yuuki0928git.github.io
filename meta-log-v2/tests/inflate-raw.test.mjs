import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inflateRaw } from '../inflate-raw.js';

const vectors = JSON.parse(
  fs.readFileSync(new URL('./deflate-vectors.json', import.meta.url), 'utf8')
);

function b64(s) {
  return new Uint8Array(Buffer.from(s, 'base64'));
}

test('inflateRaw: stored block (type 0)', () => {
  const expected = b64(vectors.stored.raw);
  const actual = inflateRaw(b64(vectors.stored.comp), { maxOutputBytes: expected.byteLength });
  assert.deepEqual(actual, expected);
});

test('inflateRaw: fixed Huffman (type 1)', () => {
  const expected = b64(vectors.fixed.raw);
  const actual = inflateRaw(b64(vectors.fixed.comp), { maxOutputBytes: expected.byteLength });
  assert.deepEqual(actual, expected);
});

test('inflateRaw: dynamic Huffman UTF-8 JSON (type 2)', () => {
  const expected = b64(vectors.dynamic_utf8.raw);
  const actual = inflateRaw(b64(vectors.dynamic_utf8.comp), { maxOutputBytes: expected.byteLength });
  assert.deepEqual(actual, expected);
});

test('inflateRaw: multi-block stream', () => {
  const expected = b64(vectors.multiblock.raw);
  const actual = inflateRaw(b64(vectors.multiblock.comp), { maxOutputBytes: expected.byteLength });
  assert.deepEqual(actual, expected);
});

test('inflateRaw: stops compression bomb during inflation when exceeding maxOutputBytes', () => {
  const comp = b64(vectors.bomb_50k.comp);
  assert.throws(
    () => inflateRaw(comp, { maxOutputBytes: 4096 }),
    (err) => err.code === 'E_ZIP_BOMB'
  );
  // Exact size succeeds
  const full = inflateRaw(comp, { maxOutputBytes: vectors.bomb_50k.rawLen });
  assert.equal(full.byteLength, vectors.bomb_50k.rawLen);
  assert.equal(full[0], 0x41);
  assert.equal(full[49999], 0x41);
});

test('inflateRaw: rejects truncated stream', () => {
  const comp = b64(vectors.dynamic_utf8.comp).subarray(0, 10);
  assert.throws(
    () => inflateRaw(comp, { maxOutputBytes: 1024 * 1024 }),
    (err) => err.code === 'E_ZIP_CORRUPT'
  );
});

test('T11: seeded zlib differential and truncation, stored/fixed/default', async () => {
  const {deflateRawSync, constants} = await import('node:zlib');
  let state = 42;
  for (let i = 0; i < 120; i++) {
    const data = Buffer.alloc([1,258,32768,65537,99000][i % 5]);
    for (let j = 0; j < data.length; j++) {
      state = (Math.imul(state,1664525) + 1013904223) >>> 0;
      data[j] = state >>> (i % 2 ? 24 : 29);
    }
    const encoded = deflateRawSync(data,[{level:0},{strategy:constants.Z_FIXED},{}][i % 3]);
    const options = {maxOutputBytes:data.length};
    assert(data.equals(inflateRaw(encoded,options)));
    assert.throws(()=>inflateRaw(encoded.subarray(0,-1),options));
  }
});
