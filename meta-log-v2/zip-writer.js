// zip-writer.js — Deterministic ZIP / ZIP64 writer.
// Stores new/updated entries cleanly with UTF-8 flag (bit 11) and fixed DOS timestamp.
// Supports raw passthrough of untouched entries from an existing ZIP for speed & byte-exact preservation.

import { validateZipPath } from './safe-path.js';
import { crc32 } from './encoding.js';
import { makeZipError } from './zip-reader.js';

const SIG_LFH = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;

// Fixed deterministic DOS timestamp: 2026-01-01 00:00:00
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

const encoder = new TextEncoder();

function writeU64(view, offset, value) {
  const lo = value >>> 0;
  const hi = Math.floor(value / 0x100000000) >>> 0;
  view.setUint32(offset, lo, true);
  view.setUint32(offset + 4, hi, true);
}

/**
 * Build a ZIP (automatically upgrading to ZIP64 if offsets/sizes/count exceed 32-bit/16-bit limits).
 *
 * Each item in `items` has:
 *   - path: safe relative path string
 *   - data: Uint8Array (uncompressed bytes for STORE method 0)
 *   OR raw passthrough:
 *   - rawData: Uint8Array (already compressed bytes)
 *   - method: 0 | 8
 *   - crc32: uint32
 *   - uncompressedSize: number
 *   - modTime?: number
 *   - modDate?: number
 *
 * Returns Uint8Array containing the complete ZIP archive.
 */
export function buildZip(items) {
  if (!Array.isArray(items)) {
    throw makeZipError('E_ZIP_WRITE_INPUT', 'ZIP書き込みリストが不正です。');
  }

  const seenExact = new Set();
  const seenNfc = new Set();
  const chunks = [];
  const cdRecords = [];
  let offset = 0;
  let needZip64Archive = items.length >= MAX_U16;

  for (const item of items) {
    const check = validateZipPath(item.path);
    if (!check.ok) {
      throw makeZipError(check.code, check.reason);
    }
    if (seenExact.has(check.path)) {
      throw makeZipError('E_ZIP_DUPLICATE_ENTRY', '出力ZIPに重複パスがあります。');
    }
    if (seenNfc.has(check.nfcPath)) {
      throw makeZipError('E_ZIP_NFC_COLLISION', '出力ZIPにNFC衝突パスがあります。');
    }
    seenExact.add(check.path);
    seenNfc.add(check.nfcPath);

    const nameBytes = encoder.encode(check.path);
    const isPassthrough = item.rawData instanceof Uint8Array;
    const payload = isPassthrough ? item.rawData : (item.data instanceof Uint8Array ? item.data : new Uint8Array(0));
    const method = isPassthrough ? item.method : 0;
    const uncompressedSize = isPassthrough ? item.uncompressedSize : payload.byteLength;
    const compressedSize = payload.byteLength;
    const entryCrc = isPassthrough ? (item.crc32 >>> 0) : crc32(payload);
    const modTime = Number.isInteger(item.modTime) ? item.modTime : FIXED_DOS_TIME;
    const modDate = Number.isInteger(item.modDate) ? item.modDate : FIXED_DOS_DATE;
    const gpbf = 0x0800; // UTF-8 filename flag (no data descriptor, no encryption)

    const needSizes64 = uncompressedSize >= MAX_U32 || compressedSize >= MAX_U32;
    const needOffset64 = offset >= MAX_U32;
    if (needSizes64 || needOffset64) needZip64Archive = true;

    const versionNeeded = (needSizes64 || needOffset64) ? 45 : 20;

    // LFH ZIP64 extra (contains both uncompressed and compressed if either needs 64-bit)
    let lfhExtra = new Uint8Array(0);
    if (needSizes64) {
      lfhExtra = new Uint8Array(20);
      const ev = new DataView(lfhExtra.buffer);
      ev.setUint16(0, 0x0001, true);
      ev.setUint16(2, 16, true);
      writeU64(ev, 4, uncompressedSize);
      writeU64(ev, 12, compressedSize);
    }

    const lfh = new Uint8Array(30 + nameBytes.byteLength + lfhExtra.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, SIG_LFH, true);
    lv.setUint16(4, versionNeeded, true);
    lv.setUint16(6, gpbf, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, modTime, true);
    lv.setUint16(12, modDate, true);
    lv.setUint32(14, entryCrc, true);
    lv.setUint32(18, needSizes64 ? MAX_U32 : compressedSize, true);
    lv.setUint32(22, needSizes64 ? MAX_U32 : uncompressedSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, lfhExtra.byteLength, true);
    lfh.set(nameBytes, 30);
    if (lfhExtra.byteLength > 0) lfh.set(lfhExtra, 30 + nameBytes.byteLength);

    const localHeaderOffset = offset;
    chunks.push(lfh);
    offset += lfh.byteLength;
    if (payload.byteLength > 0) {
      chunks.push(payload);
      offset += payload.byteLength;
    }

    // CD ZIP64 extra
    const cdExtraFields = [];
    if (needSizes64) cdExtraFields.push(['u64', uncompressedSize], ['u64', compressedSize]);
    if (needOffset64) cdExtraFields.push(['u64', localHeaderOffset]);
    let cdExtra = new Uint8Array(0);
    if (cdExtraFields.length > 0) {
      const dataLen = cdExtraFields.length * 8;
      cdExtra = new Uint8Array(4 + dataLen);
      const ev = new DataView(cdExtra.buffer);
      ev.setUint16(0, 0x0001, true);
      ev.setUint16(2, dataLen, true);
      let cur = 4;
      for (const [, val] of cdExtraFields) {
        writeU64(ev, cur, val);
        cur += 8;
      }
    }

    const cd = new Uint8Array(46 + nameBytes.byteLength + cdExtra.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, SIG_CD, true);
    cv.setUint16(4, versionNeeded, true); // version made by
    cv.setUint16(6, versionNeeded, true); // version needed
    cv.setUint16(8, gpbf, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, modTime, true);
    cv.setUint16(14, modDate, true);
    cv.setUint32(16, entryCrc, true);
    cv.setUint32(20, needSizes64 ? MAX_U32 : compressedSize, true);
    cv.setUint32(24, needSizes64 ? MAX_U32 : uncompressedSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, cdExtra.byteLength, true);
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk number start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, needOffset64 ? MAX_U32 : localHeaderOffset, true);
    cd.set(nameBytes, 46);
    if (cdExtra.byteLength > 0) cd.set(cdExtra, 46 + nameBytes.byteLength);
    cdRecords.push(cd);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const cd of cdRecords) {
    chunks.push(cd);
    cdSize += cd.byteLength;
    offset += cd.byteLength;
  }

  if (cdOffset >= MAX_U32 || cdSize >= MAX_U32) needZip64Archive = true;

  if (needZip64Archive) {
    const z64EocdOffset = offset;
    const z64Eocd = new Uint8Array(56);
    const z64v = new DataView(z64Eocd.buffer);
    z64v.setUint32(0, SIG_ZIP64_EOCD, true);
    writeU64(z64v, 4, 44);
    z64v.setUint16(12, 45, true);
    z64v.setUint16(14, 45, true);
    z64v.setUint32(16, 0, true);
    z64v.setUint32(20, 0, true);
    writeU64(z64v, 24, items.length);
    writeU64(z64v, 32, items.length);
    writeU64(z64v, 40, cdSize);
    writeU64(z64v, 48, cdOffset);
    chunks.push(z64Eocd);
    offset += z64Eocd.byteLength;

    const loc = new Uint8Array(20);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, SIG_ZIP64_LOCATOR, true);
    lv.setUint32(4, 0, true);
    writeU64(lv, 8, z64EocdOffset);
    lv.setUint32(16, 1, true);
    chunks.push(loc);
    offset += loc.byteLength;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, items.length >= MAX_U16 ? MAX_U16 : items.length, true);
  ev.setUint16(10, items.length >= MAX_U16 ? MAX_U16 : items.length, true);
  ev.setUint32(12, cdSize >= MAX_U32 ? MAX_U32 : cdSize, true);
  ev.setUint32(16, cdOffset >= MAX_U32 ? MAX_U32 : cdOffset, true);
  ev.setUint16(20, 0, true);
  chunks.push(eocd);
  offset += eocd.byteLength;

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}
