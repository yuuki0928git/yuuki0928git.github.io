// zip-reader.js — Slice-based ZIP & ZIP64 reader with strict security limits.
// Never extracts media files; only reads EOCD, Central Directory, and explicitly requested entries.

import { validateZipPath } from './safe-path.js';
import { crc32 } from './encoding.js';
import { inflateRaw } from './inflate-raw.js';

export const DEFAULT_ZIP_LIMITS = {
  maxArchiveBytes: 5 * 1024 * 1024 * 1024, // 5 GiB
  maxCentralDirBytes: 32 * 1024 * 1024, // 32 MiB
  maxEntries: 100000,
  maxSingleEntryBytes: 32 * 1024 * 1024, // 32 MiB (e.g., single JSON)
  maxTotalReadBytes: 256 * 1024 * 1024, // 256 MiB cumulative read budget
  maxCompressionRatio: 1000, // reject extreme ratio bombs when compressed > 0
};

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CD = 0x02014b50;
const SIG_LFH = 0x04034b50;
const EOCD_MIN_LEN = 22;
const EOCD_MAX_COMMENT = 65535;
const ZIP64_LOCATOR_LEN = 20;
const ZIP64_EOCD_MIN_LEN = 56;
const CD_FIXED_LEN = 46;
const LFH_FIXED_LEN = 30;
const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;

const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function makeZipError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function readU64AsSafeNumber(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  const val = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(val)) {
    throw makeZipError('E_ZIP64_OVERFLOW', 'ZIP64の数値が安全な整数範囲を超えています。');
  }
  return val;
}

/**
 * Wrap a Blob/File or Uint8Array into a uniform random-access slice reader.
 */
function createSliceSource(input) {
  if (input instanceof Uint8Array) {
    return {
      size: input.byteLength,
      async readRange(start, length) {
        if (start < 0 || length < 0 || start + length > input.byteLength) {
          throw makeZipError('E_ZIP_TRUNCATED', 'ZIPデータが途中で終了しています。');
        }
        return input.subarray(start, start + length);
      },
    };
  }
  if (input && typeof input.slice === 'function' && typeof input.size === 'number') {
    return {
      size: input.size,
      async readRange(start, length) {
        if (start < 0 || length < 0 || start + length > input.size) {
          throw makeZipError('E_ZIP_TRUNCATED', 'ZIPデータが途中で終了しています。');
        }
        const blob = input.slice(start, start + length);
        const buf = await blob.arrayBuffer();
        if (buf.byteLength !== length) {
          throw makeZipError('E_ZIP_TRUNCATED', 'ZIP読み込みサイズが不足しています。');
        }
        return new Uint8Array(buf);
      },
    };
  }
  throw makeZipError('E_ZIP_INPUT', '未対応のZIP入力形式です。');
}

function decodeEntryName(nameBytes, isUtf8Flag) {
  try {
    return utf8Fatal.decode(nameBytes);
  } catch {
    if (isUtf8Flag) {
      throw makeZipError('E_ZIP_PATH_ENCODING', 'UTF-8フラグ付きファイル名が不正です。');
    }
    // Check if strictly ASCII; non-UTF-8 legacy names could cause ambiguous collisions.
    for (let i = 0; i < nameBytes.length; i += 1) {
      if (nameBytes[i] > 0x7f) {
        throw makeZipError('E_ZIP_PATH_ENCODING', '非UTF-8のファイル名は安全のため処理できません。');
      }
    }
    return new TextDecoder('ascii').decode(nameBytes);
  }
}

function parseZip64Extra(extra, flags) {
  let pos = 0;
  while (pos + 4 <= extra.byteLength) {
    const view = new DataView(extra.buffer, extra.byteOffset + pos, 4);
    const id = view.getUint16(0, true);
    const size = view.getUint16(2, true);
    pos += 4;
    if (pos + size > extra.byteLength) {
      throw makeZipError('E_ZIP64_EXTRA', 'ZIP拡張フィールドが壊れています。');
    }
    if (id === 0x0001) {
      const fView = new DataView(extra.buffer, extra.byteOffset + pos, size);
      let cursor = 0;
      const result = {};
      if (flags.needUncompressed) {
        if (cursor + 8 > size) throw makeZipError('E_ZIP64_EXTRA', 'ZIP64非圧縮サイズ情報が不足しています。');
        result.uncompressedSize = readU64AsSafeNumber(fView, cursor);
        cursor += 8;
      }
      if (flags.needCompressed) {
        if (cursor + 8 > size) throw makeZipError('E_ZIP64_EXTRA', 'ZIP64圧縮サイズ情報が不足しています。');
        result.compressedSize = readU64AsSafeNumber(fView, cursor);
        cursor += 8;
      }
      if (flags.needOffset) {
        if (cursor + 8 > size) throw makeZipError('E_ZIP64_EXTRA', 'ZIP64オフセット情報が不足しています。');
        result.localHeaderOffset = readU64AsSafeNumber(fView, cursor);
        cursor += 8;
      }
      if (flags.needDisk) {
        if (cursor + 4 > size) throw makeZipError('E_ZIP64_EXTRA', 'ZIP64ディスク番号情報が不足しています。');
        result.diskNumberStart = fView.getUint32(cursor, true);
        cursor += 4;
      }
      return result;
    }
    pos += size;
  }
  return null;
}

/**
 * Open a ZIP/ZIP64 archive using slice reads only.
 * Validates archive structure, ZIP64 fields, paths, duplicate/NFC collisions, and encryption.
 */
export async function openZip(input, customLimits = {}) {
  const limits = { ...DEFAULT_ZIP_LIMITS, ...customLimits };
  const source = createSliceSource(input);
  const archiveSize = source.size;

  if (archiveSize > limits.maxArchiveBytes) {
    throw makeZipError('E_ZIP_ARCHIVE_SIZE', 'ZIPファイルサイズが上限を超えています。');
  }
  if (archiveSize < EOCD_MIN_LEN) {
    throw makeZipError('E_ZIP_INVALID', '有効なZIPファイルではありません。');
  }

  // Locate EOCD at the end of the file
  // Avoid reading nearby media in the common comment-free case.
  const end = await source.readRange(archiveSize - EOCD_MIN_LEN, EOCD_MIN_LEN);
  const endView = new DataView(end.buffer, end.byteOffset, end.byteLength);
  const noComment = endView.getUint32(0, true) === SIG_EOCD && endView.getUint16(20, true) === 0;
  const tailLen = noComment ? EOCD_MIN_LEN : Math.min(archiveSize, EOCD_MIN_LEN + EOCD_MAX_COMMENT);
  const tailStart = archiveSize - tailLen;
  const tail = noComment ? end : await source.readRange(tailStart, tailLen);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocdRel = -1;
  for (let i = tail.byteLength - EOCD_MIN_LEN; i >= 0; i -= 1) {
    if (tailView.getUint32(i, true) === SIG_EOCD) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + EOCD_MIN_LEN + commentLen === tail.byteLength) {
        eocdRel = i;
        break;
      }
    }
  }
  if (eocdRel === -1) {
    throw makeZipError('E_ZIP_INVALID', 'ZIP終端レコード(EOCD)が見つかりません。');
  }

  const eocdAbs = tailStart + eocdRel;
  const diskNum = tailView.getUint16(eocdRel + 4, true);
  const cdDiskNum = tailView.getUint16(eocdRel + 6, true);
  let entriesOnDisk = tailView.getUint16(eocdRel + 8, true);
  let totalEntries = tailView.getUint16(eocdRel + 10, true);
  let cdSize = tailView.getUint32(eocdRel + 12, true);
  let cdOffset = tailView.getUint32(eocdRel + 16, true);

  // Check for ZIP64 locator immediately before EOCD
  let isZip64 = false;
  const looksZip64 =
    entriesOnDisk === MAX_U16 ||
    totalEntries === MAX_U16 ||
    cdSize === MAX_U32 ||
    cdOffset === MAX_U32 ||
    diskNum === MAX_U16 ||
    cdDiskNum === MAX_U16;

  if (eocdAbs >= ZIP64_LOCATOR_LEN) {
    const locBytes = await source.readRange(eocdAbs - ZIP64_LOCATOR_LEN, ZIP64_LOCATOR_LEN);
    const locView = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
    if (locView.getUint32(0, true) === SIG_ZIP64_LOCATOR) {
      isZip64 = true;
      const locDisk = locView.getUint32(4, true);
      const zip64EocdOffset = readU64AsSafeNumber(locView, 8);
      const totalDisks = locView.getUint32(16, true);
      if (locDisk !== 0 || totalDisks > 1) {
        throw makeZipError('E_ZIP_MULTIDISK', '分割ZIPファイルはサポートしていません。');
      }
      if (zip64EocdOffset + ZIP64_EOCD_MIN_LEN > eocdAbs - ZIP64_LOCATOR_LEN) {
        throw makeZipError('E_ZIP64_INVALID', 'ZIP64終端レコードの位置が不正です。');
      }
      const z64Bytes = await source.readRange(zip64EocdOffset, ZIP64_EOCD_MIN_LEN);
      const z64View = new DataView(z64Bytes.buffer, z64Bytes.byteOffset, z64Bytes.byteLength);
      if (z64View.getUint32(0, true) !== SIG_ZIP64_EOCD) {
        throw makeZipError('E_ZIP64_INVALID', 'ZIP64終端レコード署名が不正です。');
      }
      const z64Disk = z64View.getUint32(16, true);
      const z64CdDisk = z64View.getUint32(20, true);
      if (z64Disk !== 0 || z64CdDisk !== 0) {
        throw makeZipError('E_ZIP_MULTIDISK', '分割ZIPファイルはサポートしていません。');
      }
      entriesOnDisk = readU64AsSafeNumber(z64View, 24);
      totalEntries = readU64AsSafeNumber(z64View, 32);
      cdSize = readU64AsSafeNumber(z64View, 40);
      cdOffset = readU64AsSafeNumber(z64View, 48);
    } else if (looksZip64) {
      throw makeZipError('E_ZIP64_MISSING', 'ZIP64拡張レコードが見つかりません。');
    }
  } else if (looksZip64) {
    throw makeZipError('E_ZIP64_MISSING', 'ZIP64拡張レコードが見つかりません。');
  }

  if (!isZip64 && (diskNum !== 0 || cdDiskNum !== 0)) {
    throw makeZipError('E_ZIP_MULTIDISK', '分割ZIPファイルはサポートしていません。');
  }
  if (entriesOnDisk !== totalEntries) {
    throw makeZipError('E_ZIP_MULTIDISK', '分割ZIPファイルはサポートしていません。');
  }
  if (totalEntries > limits.maxEntries) {
    throw makeZipError('E_ZIP_ENTRY_LIMIT', 'ZIP内ファイル数が上限を超えています。');
  }
  if (cdSize > limits.maxCentralDirBytes) {
    throw makeZipError('E_ZIP_CD_LIMIT', 'ZIP目次サイズが上限を超えています。');
  }
  if (cdOffset + cdSize > archiveSize) {
    throw makeZipError('E_ZIP_INVALID', 'ZIP目次の範囲がファイルサイズを超えています。');
  }

  const cdBytes = cdSize > 0 ? await source.readRange(cdOffset, cdSize) : new Uint8Array(0);
  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);

  const entries = [];
  const seenExact = new Set();
  const seenNfc = new Map();
  let offset = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + CD_FIXED_LEN > cdBytes.byteLength) {
      throw makeZipError('E_ZIP_CD_TRUNCATED', 'ZIP目次レコードが不足しています。');
    }
    if (cdView.getUint32(offset, true) !== SIG_CD) {
      throw makeZipError('E_ZIP_CD_INVALID', 'ZIP目次署名が不正です。');
    }

    const gpbf = cdView.getUint16(offset + 8, true);
    const method = cdView.getUint16(offset + 10, true);
    const modTime = cdView.getUint16(offset + 12, true);
    const modDate = cdView.getUint16(offset + 14, true);
    const crc = cdView.getUint32(offset + 16, true);
    let compressedSize = cdView.getUint32(offset + 20, true);
    let uncompressedSize = cdView.getUint32(offset + 24, true);
    const nameLen = cdView.getUint16(offset + 28, true);
    const extraLen = cdView.getUint16(offset + 30, true);
    const commentLen = cdView.getUint16(offset + 32, true);
    let diskStart = cdView.getUint16(offset + 34, true);
    let localHeaderOffset = cdView.getUint32(offset + 42, true);

    const fileType = cdView.getUint16(offset + 40, true) & 0xf000;
    if (fileType === 0xa000) {
      throw makeZipError('E_ZIP_SYMLINK', 'シンボリックリンクは使用できません。');
    }
    offset += CD_FIXED_LEN;
    if (offset + nameLen + extraLen + commentLen > cdBytes.byteLength) {
      throw makeZipError('E_ZIP_CD_TRUNCATED', 'ZIP目次の可変長フィールドが不足しています。');
    }

    const nameBytes = cdBytes.subarray(offset, offset + nameLen);
    offset += nameLen;
    const extraBytes = cdBytes.subarray(offset, offset + extraLen);
    offset += extraLen;
    offset += commentLen;

    if ((gpbf & 0x0001) !== 0) {
      throw makeZipError('E_ZIP_ENCRYPTED', '暗号化ZIPはサポートしていません。');
    }

    const needUncompressed = uncompressedSize === MAX_U32;
    const needCompressed = compressedSize === MAX_U32;
    const needOffset = localHeaderOffset === MAX_U32;
    const needDisk = diskStart === MAX_U16;
    if (needUncompressed || needCompressed || needOffset || needDisk) {
      const z64 = parseZip64Extra(extraBytes, { needUncompressed, needCompressed, needOffset, needDisk });
      if (!z64) {
        throw makeZipError('E_ZIP64_EXTRA_MISSING', 'エントリのZIP64拡張情報が見つかりません。');
      }
      if (needUncompressed) uncompressedSize = z64.uncompressedSize;
      if (needCompressed) compressedSize = z64.compressedSize;
      if (needOffset) localHeaderOffset = z64.localHeaderOffset;
      if (needDisk) diskStart = z64.diskNumberStart;
    }

    if (diskStart !== 0) {
      throw makeZipError('E_ZIP_MULTIDISK', '分割ZIPファイルはサポートしていません。');
    }

    const rawName = decodeEntryName(nameBytes, (gpbf & 0x0800) !== 0);
    const pathCheck = validateZipPath(rawName);
    if (!pathCheck.ok) {
      throw makeZipError(pathCheck.code, pathCheck.reason);
    }

    if (seenExact.has(pathCheck.path)) {
      throw makeZipError('E_ZIP_DUPLICATE_ENTRY', 'ZIP内に重複するパスがあります。');
    }
    if (seenNfc.has(pathCheck.nfcPath)) {
      throw makeZipError('E_ZIP_NFC_COLLISION', 'ZIP内にNFC正規化後に衝突するパスがあります。');
    }
    seenExact.add(pathCheck.path);
    seenNfc.set(pathCheck.nfcPath, pathCheck.path);

    if (localHeaderOffset >= cdOffset || localHeaderOffset + LFH_FIXED_LEN > cdOffset) {
      throw makeZipError('E_ZIP_OFFSET_INVALID', 'ZIPローカルヘッダ位置が不正です。');
    }
    if (method !== 0 && method !== 8) {
      throw makeZipError('E_ZIP_UNSUPPORTED_METHOD', '未対応の圧縮方式が含まれています。');
    }
    if (localHeaderOffset + LFH_FIXED_LEN + compressedSize > cdOffset) {
      throw makeZipError('E_ZIP_SIZE_INVALID', 'エントリサイズがアーカイブ範囲を超えています。');
    }

    entries.push({
      index: i,
      path: pathCheck.path,
      nfcPath: pathCheck.nfcPath,
      isDirectory: pathCheck.isDirectory,
      gpbf,
      wideSizes: needCompressed || needUncompressed,
      method,
      modTime,
      modDate,
      crc32: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  if (offset !== cdBytes.byteLength) {
    throw makeZipError('E_ZIP_CD_TRAILING', 'ZIP目次に不正な余剰データがあります。');
  }

  let cumulativeReadBytes = 0;

  async function readLocalHeaderAndDataRange(entry) {
    const lfhBytes = await source.readRange(entry.localHeaderOffset, LFH_FIXED_LEN);
    const lfhView = new DataView(lfhBytes.buffer, lfhBytes.byteOffset, lfhBytes.byteLength);
    if (lfhView.getUint32(0, true) !== SIG_LFH) {
      throw makeZipError('E_ZIP_LFH_INVALID', 'ローカルファイルヘッダ署名が不正です。');
    }
    const lfhGpbf = lfhView.getUint16(6, true);
    const lfhMethod = lfhView.getUint16(8, true);
    const lfhNameLen = lfhView.getUint16(26, true);
    const lfhExtraLen = lfhView.getUint16(28, true);

    if ((lfhGpbf & 0x0001) !== 0) {
      throw makeZipError('E_ZIP_ENCRYPTED', '暗号化ZIPはサポートしていません。');
    }
    if (lfhGpbf !== entry.gpbf || lfhMethod !== entry.method) {
      throw makeZipError('E_ZIP_LFH_MISMATCH', 'ローカルヘッダと目次の圧縮方式が一致しません。');
    }

    const dataOffset = entry.localHeaderOffset + LFH_FIXED_LEN + lfhNameLen + lfhExtraLen;
    if (dataOffset + entry.compressedSize > cdOffset) {
      throw makeZipError('E_ZIP_TRUNCATED', '圧縮データの範囲が不正です。');
    }

    // Validate LFH filename matches Central Directory filename
    const lfhNameBytes = await source.readRange(entry.localHeaderOffset + LFH_FIXED_LEN, lfhNameLen);
    const lfhName = decodeEntryName(lfhNameBytes, (lfhGpbf & 0x0800) !== 0);
    if (lfhName !== entry.path) {
      throw makeZipError('E_ZIP_LFH_MISMATCH', 'ローカルヘッダと目次のファイル名が一致しません。');
    }

    // Bit 3 puts the CRC and sizes after the payload. The signature is optional.
    if (lfhGpbf & 8) {
      const start = dataOffset + entry.compressedSize;
      const wide = entry.wideSizes || lfhView.getUint32(18, true) === MAX_U32 ||
        lfhView.getUint32(22, true) === MAX_U32;
      const width = wide ? 8 : 4;
      const length = 4 + width * 2;
      const fail = () => makeZipError('E_ZIP_DESCRIPTOR', 'データ記述子と目次のCRCまたはサイズが一致しません。');
      if (cdOffset - start < length) throw fail();
      const bytes = await source.readRange(start, Math.min(cdOffset - start, length + 4));
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const size = i => wide ? view.getBigUint64(i, true) : BigInt(view.getUint32(i, true));
      const matches = i => view.byteLength >= i + length && view.getUint32(i, true) === entry.crc32 &&
        size(i + 4) === BigInt(entry.compressedSize) &&
        size(i + 4 + width) === BigInt(entry.uncompressedSize);
      if (!matches(0) && !(view.getUint32(0, true) === 0x08074b50 && matches(4))) throw fail();
    }
    return { dataOffset, compressedSize: entry.compressedSize };
  }

  async function readEntryCompressedBytes(entry, options = {}) {
    const maxBytes = options.maxBytes ?? limits.maxSingleEntryBytes;
    if (entry.compressedSize > maxBytes) {
      throw makeZipError('E_ZIP_ENTRY_LIMIT', 'エントリ圧縮サイズが上限を超えています。');
    }
    const { dataOffset, compressedSize } = await readLocalHeaderAndDataRange(entry);
    return source.readRange(dataOffset, compressedSize);
  }

  async function readEntryBytes(entry, options = {}) {
    if (entry.isDirectory) return new Uint8Array(0);

    const maxEntryBytes = options.maxEntryBytes ?? limits.maxSingleEntryBytes;
    const checkTotal = options.trackTotalBudget !== false;
    const maxRatio = options.maxCompressionRatio ?? limits.maxCompressionRatio;

    // 1. Pre-decompression limits (declared sizes + ratio check)
    if (entry.compressedSize > limits.maxSingleEntryBytes || entry.uncompressedSize > maxEntryBytes) {
      throw makeZipError('E_ZIP_ENTRY_LIMIT', '展開後サイズが単体上限を超えています。');
    }
    if (checkTotal && cumulativeReadBytes + entry.uncompressedSize > limits.maxTotalReadBytes) {
      throw makeZipError('E_ZIP_TOTAL_LIMIT', '読み込み累計サイズが上限を超えています。');
    }
    if (entry.method === 8 && entry.compressedSize > 0) {
      const ratio = entry.uncompressedSize / entry.compressedSize;
      if (ratio > maxRatio && entry.uncompressedSize > 64 * 1024) {
        throw makeZipError('E_ZIP_BOMB', '圧縮率が異常に高いため展開を停止しました。');
      }
    }

    // Hard budget during inflation: must not exceed declared size OR entry limit OR remaining total budget
    const remainingBudget = checkTotal
      ? Math.max(0, limits.maxTotalReadBytes - cumulativeReadBytes)
      : maxEntryBytes;
    const inflateCap = Math.min(entry.uncompressedSize, maxEntryBytes, remainingBudget);

    const { dataOffset, compressedSize } = await readLocalHeaderAndDataRange(entry);
    const raw = await source.readRange(dataOffset, compressedSize);

    // 2. Decompression with streaming cap enforced byte-by-byte
    let data;
    if (entry.method === 0) {
      if (raw.byteLength !== entry.uncompressedSize) {
        throw makeZipError('E_ZIP_SIZE_MISMATCH', '非圧縮エントリの宣言サイズと実サイズが一致しません。');
      }
      data = raw;
    } else if (entry.method === 8) {
      data = inflateRaw(raw, {
        maxOutputBytes: inflateCap,
        expectedSize: entry.uncompressedSize,
      });
    } else {
      throw makeZipError('E_ZIP_UNSUPPORTED_METHOD', '未対応の圧縮方式です。');
    }

    // 3. Post-decompression size & CRC-32 verification
    if (data.byteLength !== entry.uncompressedSize) {
      throw makeZipError('E_ZIP_SIZE_MISMATCH', '展開サイズと宣言サイズが一致しません。');
    }
    if (checkTotal) {
      cumulativeReadBytes += data.byteLength;
      if (cumulativeReadBytes > limits.maxTotalReadBytes) {
        throw makeZipError('E_ZIP_TOTAL_LIMIT', '読み込み累計サイズが上限を超えています。');
      }
    }

    const actualCrc = crc32(data);
    if (actualCrc !== (entry.crc32 >>> 0)) {
      throw makeZipError('E_ZIP_CRC_MISMATCH', 'CRC-32が一致しません。');
    }

    return data;
  }

  function getCumulativeReadBytes() {
    return cumulativeReadBytes;
  }

  return {
    archiveSize,
    isZip64,
    entries,
    limits,
    readEntryBytes,
    readEntryCompressedBytes,
    getCumulativeReadBytes,
  };
}
