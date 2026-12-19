import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { openZip } from '../zip-reader.js';
import { buildZip } from '../zip-writer.js';
import { crc32 } from '../encoding.js';
import { validateZipPath } from '../safe-path.js';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder('utf-8').decode(b);

const vectors = JSON.parse(
  fs.readFileSync(new URL('./deflate-vectors.json', import.meta.url), 'utf8')
);

/** Helper to craft raw ZIPs with deliberate anomalies for security testing */
function makeRawSingleEntryZip({
  name = 'ok.txt',
  payload = enc('hello'),
  rawData = null,
  method = 0,
  gpbf = 0x0800,
  crcOverride = null,
  uncompOverride = null,
  lfhNameOverride = null,
  forceZip64 = false,
}) {
  const nameBytes = enc(name);
  const lfhNameBytes = lfhNameOverride !== null ? enc(lfhNameOverride) : nameBytes;
  const data = rawData ?? (method === 8 ? new Uint8Array(deflateRawSync(payload)) : payload);
  const entryCrc = crcOverride !== null ? crcOverride : crc32(payload);
  const uncompSize = uncompOverride !== null ? uncompOverride : payload.byteLength;
  const compSize = data.byteLength;

  const lfhExtra = forceZip64 ? new Uint8Array(20) : new Uint8Array(0);
  if (forceZip64) {
    const ev = new DataView(lfhExtra.buffer);
    ev.setUint16(0, 0x0001, true);
    ev.setUint16(2, 16, true);
    ev.setUint32(4, uncompSize, true);
    ev.setUint32(8, 0, true);
    ev.setUint32(12, compSize, true);
    ev.setUint32(16, 0, true);
  }
  const lfh = new Uint8Array(30 + lfhNameBytes.byteLength + lfhExtra.byteLength);
  const lv = new DataView(lfh.buffer);
  lv.setUint32(0, 0x04034b50, true);
  lv.setUint16(4, forceZip64 ? 45 : 20, true);
  lv.setUint16(6, gpbf, true);
  lv.setUint16(8, method, true);
  lv.setUint32(14, entryCrc, true);
  lv.setUint32(18, forceZip64 ? 0xffffffff : compSize, true);
  lv.setUint32(22, forceZip64 ? 0xffffffff : uncompSize, true);
  lv.setUint16(26, lfhNameBytes.byteLength, true);
  lv.setUint16(28, lfhExtra.byteLength, true);
  lfh.set(lfhNameBytes, 30);
  lfh.set(lfhExtra, 30 + lfhNameBytes.byteLength);

  const cdOffset = lfh.byteLength + data.byteLength;
  const cdExtra = forceZip64 ? new Uint8Array(28) : new Uint8Array(0);
  if (forceZip64) {
    const ev = new DataView(cdExtra.buffer);
    ev.setUint16(0, 0x0001, true);
    ev.setUint16(2, 24, true);
    ev.setUint32(4, uncompSize, true);
    ev.setUint32(8, 0, true);
    ev.setUint32(12, compSize, true);
    ev.setUint32(16, 0, true);
    ev.setUint32(20, 0, true); // lfh offset
    ev.setUint32(24, 0, true);
  }
  const cd = new Uint8Array(46 + nameBytes.byteLength + cdExtra.byteLength);
  const cv = new DataView(cd.buffer);
  cv.setUint32(0, 0x02014b50, true);
  cv.setUint16(4, forceZip64 ? 45 : 20, true);
  cv.setUint16(6, forceZip64 ? 45 : 20, true);
  cv.setUint16(8, gpbf, true);
  cv.setUint16(10, method, true);
  cv.setUint32(16, entryCrc, true);
  cv.setUint32(20, forceZip64 ? 0xffffffff : compSize, true);
  cv.setUint32(24, forceZip64 ? 0xffffffff : uncompSize, true);
  cv.setUint16(28, nameBytes.byteLength, true);
  cv.setUint16(30, cdExtra.byteLength, true);
  cv.setUint32(42, forceZip64 ? 0xffffffff : 0, true);
  cd.set(nameBytes, 46);
  cd.set(cdExtra, 46 + nameBytes.byteLength);

  const parts = [lfh, data, cd];
  if (forceZip64) {
    const z64EocdOffset = cdOffset + cd.byteLength;
    const z64 = new Uint8Array(56);
    const zv = new DataView(z64.buffer);
    zv.setUint32(0, 0x06064b50, true);
    zv.setUint32(4, 44, true);
    zv.setUint16(12, 45, true);
    zv.setUint16(14, 45, true);
    zv.setUint32(24, 1, true);
    zv.setUint32(32, 1, true);
    zv.setUint32(40, cd.byteLength, true);
    zv.setUint32(48, cdOffset, true);
    const loc = new Uint8Array(20);
    const lv2 = new DataView(loc.buffer);
    lv2.setUint32(0, 0x07064b50, true);
    lv2.setUint32(8, z64EocdOffset, true);
    lv2.setUint32(16, 1, true);
    parts.push(z64, loc);
  }
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, forceZip64 ? 0xffff : 1, true);
  ev.setUint16(10, forceZip64 ? 0xffff : 1, true);
  ev.setUint32(12, forceZip64 ? 0xffffffff : cd.byteLength, true);
  ev.setUint32(16, forceZip64 ? 0xffffffff : cdOffset, true);
  parts.push(eocd);

  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

test('T11: safe path rejects traversal, absolute, backslash, drive, control chars', () => {
  const bad = [
    ['../evil.txt', 'E_ZIP_PATH_TRAVERSAL'],
    ['a/../../b.txt', 'E_ZIP_PATH_TRAVERSAL'],
    ['/abs/path.txt', 'E_ZIP_PATH_ABSOLUTE'],
    ['a\\b.txt', 'E_ZIP_PATH_BACKSLASH'],
    ['C:/windows/system32', 'E_ZIP_PATH_DRIVE'],
    ['dir/file\x00.txt', 'E_ZIP_PATH_CONTROL'],
    ['dir/file\n.txt', 'E_ZIP_PATH_CONTROL'],
    ['dir//empty.txt', 'E_ZIP_PATH_EMPTY_SEGMENT'],
    ['./dot.txt', 'E_ZIP_PATH_TRAVERSAL'],
  ];
  for (const [p, expectedCode] of bad) {
    const res = validateZipPath(p);
    assert.equal(res.ok, false, `Expected reject for ${JSON.stringify(p)}`);
    assert.equal(res.code, expectedCode);
  }
  assert.equal(validateZipPath('messages/inbox/thread_a/message_1.json').ok, true);
});

test('T11: valid STORE and DEFLATE entries + ZIP64 round-trip', async () => {
  const z64Bytes = makeRawSingleEntryZip({
    name: 'dir/hello.txt',
    payload: enc('こんにちはZIP64!'),
    method: 8,
    forceZip64: true,
  });
  const z = await openZip(z64Bytes);
  assert.equal(z.isZip64, true);
  assert.equal(z.entries.length, 1);
  const data = await z.readEntryBytes(z.entries[0]);
  assert.equal(dec(data), 'こんにちはZIP64!');
});

test('T11: rejects duplicate and NFC-colliding paths', async () => {
  const dup = buildZip([
    { path: 'a.txt', data: enc('1') },
    { path: 'b.txt', data: enc('2') },
  ]);
  // Verify normal passes
  const ok = await openZip(dup);
  assert.equal(ok.entries.length, 2);

  // buildZip itself rejects duplicate & NFC collision
  assert.throws(
    () => buildZip([{ path: 'a.txt', data: enc('1') }, { path: 'a.txt', data: enc('2') }]),
    (err) => err.code === 'E_ZIP_DUPLICATE_ENTRY'
  );
  const nfc = 'が.txt'.normalize('NFC');
  const nfd = 'が.txt'.normalize('NFD');
  assert.notEqual(nfc, nfd);
  assert.throws(
    () => buildZip([{ path: nfc, data: enc('1') }, { path: nfd, data: enc('2') }]),
    (err) => err.code === 'E_ZIP_NFC_COLLISION'
  );
});

test('T11: rejects encrypted ZIP, CRC mismatch, LFH mismatch, undeclared bomb overflow', async () => {
  // Encrypted
  const encZip = makeRawSingleEntryZip({ gpbf: 0x0801 });
  await assert.rejects(() => openZip(encZip), (e) => e.code === 'E_ZIP_ENCRYPTED');

  // CRC mismatch
  const badCrc = makeRawSingleEntryZip({ crcOverride: 0x12345678 });
  const zCrc = await openZip(badCrc);
  await assert.rejects(() => zCrc.readEntryBytes(zCrc.entries[0]), (e) => e.code === 'E_ZIP_CRC_MISMATCH');

  // LFH filename mismatch
  const lfhBad = makeRawSingleEntryZip({ name: 'good.txt', lfhNameOverride: 'evil.txt' });
  const zLfh = await openZip(lfhBad);
  await assert.rejects(() => zLfh.readEntryBytes(zLfh.entries[0]), (e) => e.code === 'E_ZIP_LFH_MISMATCH');

  // Undeclared expansion bomb (declares 100 bytes, actually inflates to 50,000 bytes!)
  const bombRaw = new Uint8Array(Buffer.from(vectors.bomb_50k.comp, 'base64'));
  const bombZip = makeRawSingleEntryZip({
    name: 'bomb.json',
    rawData: bombRaw,
    method: 8,
    crcOverride: 0,
    uncompOverride: 100,
  });
  const zBomb = await openZip(bombZip);
  await assert.rejects(() => zBomb.readEntryBytes(zBomb.entries[0]), (e) => e.code === 'E_ZIP_BOMB');

  // Entry size limit enforcement
  const big = makeRawSingleEntryZip({ name: 'big.json', payload: new Uint8Array(2048), method: 0 });
  const zBig = await openZip(big, { maxSingleEntryBytes: 1024 });
  await assert.rejects(() => zBig.readEntryBytes(zBig.entries[0]), (e) => e.code === 'E_ZIP_ENTRY_LIMIT');
});

test('T11: Blob-like slice reader never reads dummy media photo payload', async () => {
  const jsonPayload = enc(JSON.stringify({ participants: [{ name: 'A' }, { name: 'B' }], messages: [] }));
  const photoPayload = new Uint8Array(64 * 1024).fill(0x55);
  const archive = buildZip([
    { path: 'messages/inbox/t1/message_1.json', data: jsonPayload },
    { path: 'messages/inbox/t1/photos/dummy.jpg', data: photoPayload },
  ]);

  let maxReadLength = 0;
  let totalReadBytes = 0;
  const mockBlob = {
    size: archive.byteLength,
    slice(start, end) {
      const len = end - start;
      if (len > maxReadLength) maxReadLength = len;
      totalReadBytes += len;
      const sub = archive.slice(start, end);
      return { arrayBuffer: async () => sub.buffer };
    },
  };

  const z = await openZip(mockBlob);
  assert.equal(z.entries.length, 2);
  const jEntry = z.entries.find((e) => e.path.endsWith('.json'));
  const readJson = await z.readEntryBytes(jEntry);
  assert.deepEqual(readJson, jsonPayload);
  assert(totalReadBytes < 10000);
  assert.equal(z.getCumulativeReadBytes(), jsonPayload.byteLength);
});

test('T11: refuse Unix symlink and excessive compressed input before reading', async () => {
  const bytes = Buffer.from(makeRawSingleEntryZip({}));
  const cd = bytes.indexOf(Buffer.from('504b0102','hex'));
  bytes[cd+5] = 3;
  bytes.writeUInt32LE(0xa1ff0000, cd+38);
  await assert.rejects(openZip(bytes), {code:'E_ZIP_SYMLINK'});
  const zip = await openZip(makeRawSingleEntryZip({method:8}), {maxSingleEntryBytes:5});
  await assert.rejects(zip.readEntryBytes(zip.entries[0]), {code:'E_ZIP_ENTRY_LIMIT'});
});

test('T11: virtual ZIP64 central directory beyond 4 GiB reads under 10 KB', async () => {
  const bytes = Buffer.from(makeRawSingleEntryZip({forceZip64:true,method:8}));
  const cd = bytes.indexOf(Buffer.from('504b0102','hex'));
  const tail = bytes.subarray(cd);
  const position = 2 ** 32 + 4096;
  const record = tail.length - 22 - 20 - 56;
  tail.writeBigUInt64LE(BigInt(position),record+48);
  tail.writeBigUInt64LE(BigInt(position+record),record+56+8);
  let total = 0;
  const virtual = {size:position+tail.length,slice(a,b){
    total += b-a;
    assert(b-a < 1024*1024);
    const data = Buffer.alloc(b-a);
    for (const [start,part] of [[0,bytes.subarray(0,cd)],[position,tail]]) {
      const low = Math.max(start,a), high = Math.min(start+part.length,b);
      if (high>low) part.copy(data,low-a,low-start,high-start);
    }
    return new Blob([data]);
  }};
  const z = await openZip(virtual);
  assert.equal(dec(await z.readEntryBytes(z.entries[0])),'hello');
  assert(total < 10000, String(total));
});

test('T11: signed and unsigned data descriptors must agree with the directory', async () => {
  for (const signed of [false,true]) {
    const base = Buffer.from(makeRawSingleEntryZip({gpbf:8}));
    const cd = base.readUInt32LE(base.length-6);
    const descriptor = Buffer.alloc(signed ? 16 : 12);
    if (signed) descriptor.writeUInt32LE(0x08074b50);
    base.copy(descriptor,signed?4:0,14,26);
    base.fill(0,14,26);
    const bytes = Buffer.concat([base.subarray(0,cd),descriptor,base.subarray(cd)]);
    bytes.writeUInt32LE(cd+descriptor.length,bytes.length-6);
    const zip = await openZip(bytes);
    assert.equal(dec(await zip.readEntryBytes(zip.entries[0])),'hello');
    for (const offset of [0,4,8]) {
      const bad = Buffer.from(bytes);
      bad[cd+(signed?4:0)+offset] ^= 1;
      const archive = await openZip(bad);
      await assert.rejects(archive.readEntryBytes(archive.entries[0]),{code:'E_ZIP_DESCRIPTOR'});
    }
  }
});
