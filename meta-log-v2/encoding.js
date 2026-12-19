// encoding.js — Strict UTF-8 decoding, Meta mojibake repair, SHA-256, and line-ending helpers.

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Decode bytes strictly as UTF-8. Detects and records presence of UTF-8 BOM.
 * Returns { ok: true, text, hasBom } or { ok: false, code, reason }.
 */
export function decodeUtf8Strict(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    return { ok: false, code: 'E_ENCODING_INPUT', reason: 'バイト配列ではありません。' };
  }
  let hasBom = false;
  let slice = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    hasBom = true;
    slice = bytes.subarray(3);
  }
  try {
    const text = utf8FatalDecoder.decode(slice);
    return { ok: true, text, hasBom };
  } catch {
    return { ok: false, code: 'E_ENCODING_INVALID_UTF8', reason: 'UTF-8として厳格に復号できないデータです。' };
  }
}

/**
 * Encode string to UTF-8 bytes, optionally prepending UTF-8 BOM.
 */
export function encodeUtf8(text, hasBom = false) {
  const encoder = new TextEncoder();
  const body = encoder.encode(text);
  if (!hasBom) return body;
  const out = new Uint8Array(body.byteLength + 3);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(body, 3);
  return out;
}

/**
 * Strictly repair Meta export mojibake (UTF-8 bytes wrongly decoded as Latin-1).
 * Only converts when:
 *   1. String contains at least one char in 0x80..0xFF.
 *   2. ALL code units are in 0x00..0xFF (Latin-1 range).
 *   3. The resulting raw byte sequence is strictly valid UTF-8.
 *   4. Decoded text differs from input and contains no replacement character U+FFFD.
 * Correct Japanese strings contain code units > 0xFF and are ALWAYS preserved untouched.
 */
export function repairMetaMojibake(value) {
  if (typeof value !== 'string' || value.length === 0) return value;

  let hasHighLatin1 = false;
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0xff) {
      // Contains genuine non-Latin-1 character (e.g., valid Japanese, emoji, etc.).
      return value;
    }
    if (code >= 0x80) {
      hasHighLatin1 = true;
    }
    bytes[i] = code;
  }

  if (!hasHighLatin1) return value;

  try {
    const decoded = utf8FatalDecoder.decode(bytes);
    if (decoded !== value && !decoded.includes('\ufffd')) {
      return decoded;
    }
  } catch {
    // Not valid UTF-8 byte sequence; keep original text intact.
  }
  return value;
}

/**
 * Detect newline style of existing TXT.
 * Mixed CRLF/LF returns { ok: false, code: 'E_MIXED_EOL' } to avoid silent normalization.
 */
export function detectEol(text) {
  const hasCrlf = text.includes('\r\n');
  const withoutCrlf = hasCrlf ? text.replace(/\r\n/g, '') : text;
  const hasLf = withoutCrlf.includes('\n');
  const hasCr = withoutCrlf.includes('\r');

  if (hasCr) {
    return { ok: false, code: 'E_EOL_CR_ONLY', reason: '未対応のCR単独改行が含まれています。' };
  }
  if (hasCrlf && hasLf) {
    return { ok: false, code: 'E_EOL_MIXED', reason: 'CRLFとLFが混在しています。' };
  }
  return { ok: true, eol: hasCrlf ? '\r\n' : '\n' };
}

/**
 * Compute lowercase hex SHA-256 of Uint8Array using Web Crypto API.
 */
export async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('E_CRYPTO_UNAVAILABLE');
  }
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i += 1) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * CRC-32 (IEEE 802.3) table & incremental updater.
 */
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32Update(crc, bytes, start = 0, end = bytes.length) {
  let c = crc >>> 0;
  for (let i = start; i < end; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32(bytes) {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}
