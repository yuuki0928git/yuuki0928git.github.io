// safe-path.js — Strict path validation and locale-independent sorting helpers.

export const MAX_PATH_BYTES = 1024;
export const MAX_PATH_SEGMENTS = 64;

/**
 * Deterministic, locale-independent UTF-16 code point comparison.
 * Avoids Intl / localeCompare variations across platforms.
 */
export function compareStrings(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

/**
 * Normalize a string to NFC for collision/matching comparison only.
 */
export function normalizeNfc(value) {
  return String(value ?? '').normalize('NFC');
}

/**
 * Validate a ZIP entry path for safety.
 * Rejects traversal, absolute paths, backslashes, Windows drives, control chars,
 * NUL bytes, empty segments, "." segments, and excessive length/depth.
 *
 * Returns { ok: true, path, nfcPath, isDirectory } or { ok: false, code, reason }.
 */
export function validateZipPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { ok: false, code: 'E_ZIP_PATH_EMPTY', reason: 'パスが空です。' };
  }

  // Reject NUL and ASCII control characters (0x00-0x1F, 0x7F)
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return { ok: false, code: 'E_ZIP_PATH_CONTROL', reason: 'パスに制御文字が含まれています。' };
    }
  }

  // Reject backslashes (Windows separators / traversal evasion)
  if (rawPath.includes('\\')) {
    return { ok: false, code: 'E_ZIP_PATH_BACKSLASH', reason: 'パスにバックスラッシュが含まれています。' };
  }

  // Reject absolute paths and drive letters
  if (rawPath.startsWith('/')) {
    return { ok: false, code: 'E_ZIP_PATH_ABSOLUTE', reason: '絶対パスは許可されません。' };
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    return { ok: false, code: 'E_ZIP_PATH_DRIVE', reason: 'ドライブ文字付きパスは許可されません。' };
  }

  const byteLen = new TextEncoder().encode(rawPath).byteLength;
  if (byteLen > MAX_PATH_BYTES) {
    return { ok: false, code: 'E_ZIP_PATH_LENGTH', reason: 'パスが長すぎます。' };
  }

  const isDirectory = rawPath.endsWith('/');
  const trimmed = isDirectory ? rawPath.slice(0, -1) : rawPath;
  if (trimmed.length === 0) {
    return { ok: false, code: 'E_ZIP_PATH_EMPTY', reason: 'パスが空です。' };
  }

  const segments = trimmed.split('/');
  if (segments.length > MAX_PATH_SEGMENTS) {
    return { ok: false, code: 'E_ZIP_PATH_DEPTH', reason: 'パス階層が深すぎます。' };
  }

  for (const seg of segments) {
    if (seg.length === 0) {
      return { ok: false, code: 'E_ZIP_PATH_EMPTY_SEGMENT', reason: 'パスに空の階層があります。' };
    }
    if (seg === '.' || seg === '..') {
      return { ok: false, code: 'E_ZIP_PATH_TRAVERSAL', reason: 'パストラバーサルは許可されません。' };
    }
  }

  const nfcPath = normalizeNfc(rawPath);
  return { ok: true, path: rawPath, nfcPath, isDirectory };
}

/**
 * Split a validated safe file path into { dir, base }.
 * dir includes trailing slash if non-empty.
 */
export function splitSafePath(path) {
  const idx = path.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: path };
  return { dir: path.slice(0, idx + 1), base: path.slice(idx + 1) };
}

/**
 * Validate a user-specified identifier (e.g., account name or folder ID) to ensure
 * it contains no control chars or path traversal.
 */
export function validateIdentifier(value, maxLen = 200) {
  if (typeof value !== 'string') return { ok: false, code: 'E_INVALID_IDENTIFIER' };
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return { ok: false, code: 'E_INVALID_IDENTIFIER' };
  if (trimmed === '.' || trimmed === '..' || /[\\/\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, code: 'E_INVALID_IDENTIFIER' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Extract safe basename from a relative path (no decoding of user content).
 */
export function getFileBaseName(name) {
  if (typeof name !== 'string') return '';
  const cleaned = name.replace(/\\/g, '/');
  const idx = cleaned.lastIndexOf('/');
  return idx === -1 ? cleaned : cleaned.slice(idx + 1);
}
