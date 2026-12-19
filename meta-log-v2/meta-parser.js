// meta-parser.js — Meta (Instagram / Messenger) export discovery and strict JSON parsing.

import { compareStrings, normalizeNfc, validateIdentifier } from './safe-path.js';
import { decodeUtf8Strict, repairMetaMojibake } from './encoding.js';

// Matches optional wrapper dirs + Instagram/Messenger message_N.json paths
const META_MSG_PATH_RE = /^(?:.+\/)?(?:your_instagram_activity\/)?messages\/(?:inbox|archived_threads|filtered_threads|message_requests|e2ee_cutover)\/([^/]+)\/message_(\d+)\.json$/;

const PAGE_LIMIT_WARNING_COUNT = 10000;

/**
 * Match a ZIP entry path to a Meta message JSON descriptor.
 * Returns null if not a Meta message JSON (e.g., photos, videos, other metadata).
 */
export function matchMetaMessagePath(path) {
  const m = META_MSG_PATH_RE.exec(path);
  if (!m) return null;
  const folder = m[1];
  const pageNum = Number(m[2]);
  if (!Number.isInteger(pageNum) || pageNum < 1) return null;
  const dirPath = path.slice(0, path.lastIndexOf('/'));
  return {
    path,
    dirPath,
    folder,
    folderNfc: normalizeNfc(folder),
    page: pageNum,
  };
}

/**
 * Recursively repair mojibake on relevant string fields of a Meta message object
 * without modifying URLs or non-string fields.
 */
function repairMessageObject(msg) {
  const repaired = { ...msg };
  if (typeof repaired.sender_name === 'string') {
    repaired.sender_name = repairMetaMojibake(repaired.sender_name);
  }
  if (typeof repaired.content === 'string') {
    repaired.content = repairMetaMojibake(repaired.content);
  }
  if (Array.isArray(repaired.reactions)) {
    repaired.reactions = repaired.reactions.map((r) => {
      if (!r || typeof r !== 'object') return r;
      const nr = { ...r };
      if (typeof nr.actor === 'string') nr.actor = repairMetaMojibake(nr.actor);
      if (typeof nr.reaction === 'string') nr.reaction = repairMetaMojibake(nr.reaction);
      return nr;
    });
  }
  if (repaired.share && typeof repaired.share === 'object') {
    const ns = { ...repaired.share };
    if (typeof ns.share_text === 'string') ns.share_text = repairMetaMojibake(ns.share_text);
    // Keep share.link exact (do not alter URLs)
    repaired.share = ns;
  }
  return repaired;
}

/**
 * Build canonical sorted participant key for equality check across pages (NFC + trimmed).
 */
export function canonicalParticipantList(names) {
  return [...names]
    .map((n) => normalizeNfc(String(n).trim()))
    .sort(compareStrings);
}

/**
 * Parse a single Meta message_N.json raw byte array.
 * Returns { ok: true, title, participants, messages, warningCodes } or { ok: false, code, message }.
 */
export function parseMetaMessageJsonBytes(bytes) {
  const dec = decodeUtf8Strict(bytes);
  if (!dec.ok) return { ok: false, code: dec.code, message: dec.reason };

  let data;
  try {
    data = JSON.parse(dec.text);
  } catch {
    return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: 'メッセージJSONの構文が不正です。' };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: 'メッセージJSONの形式が不正です。' };
  }
  if (!Array.isArray(data.participants) || !Array.isArray(data.messages)) {
    return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: 'participants または messages が欠落しています。' };
  }

  const participants = [];
  for (let i = 0; i < data.participants.length; i += 1) {
    const p = data.participants[i];
    if (!p || typeof p !== 'object' || typeof p.name !== 'string') {
      return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: `participants[${i}].name が不正です。` };
    }
    participants.push(repairMetaMojibake(p.name));
  }

  const title = typeof data.title === 'string' ? repairMetaMojibake(data.title) : '';
  const messages = [];
  for (let i = 0; i < data.messages.length; i += 1) {
    const m = data.messages[i];
    if (!m || typeof m !== 'object' || typeof m.timestamp_ms !== 'number' || !Number.isFinite(m.timestamp_ms)) {
      return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: `messages[${i}].timestamp_ms が不正です。` };
    }
    if (m.sender_name !== undefined && typeof m.sender_name !== 'string') {
      return { ok: false, code: 'E_INVALID_MESSAGE_JSON', message: `messages[${i}].sender_name が不正です。` };
    }
    messages.push(repairMessageObject(m));
  }

  const warnings = [];
  if (messages.length >= PAGE_LIMIT_WARNING_COUNT) {
    warnings.push({
      code: 'W_PAGE_LIMIT_10000',
      message: `ページ内メッセージ数が${messages.length}件に達しています。欠落がないか確認してください。`,
    });
  }

  return { ok: true, title, participants, messages, warnings };
}

/**
 * Assemble and validate all discovered pages for source inputs into deterministic threads.
 *
 * Each item in `rawPages` has:
 *   - account: explicit account ID (NEVER inferred)
 *   - folder: folder/thread identifier
 *   - dirPath: directory path (used to detect same-account same-folder different paths)
 *   - page: integer >= 1
 *   - sourceLabel: safe identifier for duplicate input detection
 *   - readBytes: async () => Uint8Array
 *
 * Returns { ok: true, threads, warnings } or { ok: false, errors, warnings }.
 */
export async function assembleMetaThreads(rawPages) {
  const errors = [];
  const warnings = [];
  const threadBuckets = new Map();

  for (const item of rawPages) {
    const accCheck = validateIdentifier(item.account);
    if (!accCheck.ok) {
      errors.push({ code: 'E_ACCOUNT_REQUIRED', message: 'すべての入力にソースアカウントを明示指定してください。' });
      continue;
    }
    const fldCheck = validateIdentifier(item.folder);
    if (!fldCheck.ok) {
      errors.push({ code: 'E_INVALID_FOLDER', message: 'スレッドのフォルダIDが不正です。' });
      continue;
    }
    if (!Number.isInteger(item.page) || item.page < 1) {
      errors.push({ code: 'E_INVALID_PAGE', message: 'ページ番号が不正です。' });
      continue;
    }

    const accountNfc = normalizeNfc(accCheck.value);
    const folderNfc = normalizeNfc(fldCheck.value);
    const key = `${accountNfc}\0${folderNfc}`;

    if (!threadBuckets.has(key)) {
      threadBuckets.set(key, {
        key,
        account: accCheck.value,
        folder: fldCheck.value,
        dirPath: item.dirPath,
        pages: [],
        seenPages: new Set(),
      });
    }
    const bucket = threadBuckets.get(key);

    // Same account + same folder name at DIFFERENT paths -> STOP
    if (normalizeNfc(bucket.dirPath) !== normalizeNfc(item.dirPath)) {
      errors.push({
        code: 'E_FOLDER_PATH_CONFLICT',
        message: '同一アカウント内で同じフォルダ名が異なるパスに存在します。',
        account: accCheck.value,
        folder: fldCheck.value,
      });
      continue;
    }

    // Duplicate page number -> STOP
    if (bucket.seenPages.has(item.page)) {
      errors.push({
        code: 'E_DUPLICATE_PAGE',
        message: `重複ページ (message_${item.page}.json) が検出されました。`,
        account: accCheck.value,
        folder: fldCheck.value,
        page: item.page,
      });
      continue;
    }
    bucket.seenPages.add(item.page);
    bucket.pages.push(item);
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, threads: [] };
  }

  const threads = [];
  const sortedKeys = [...threadBuckets.keys()].sort(compareStrings);

  for (const key of sortedKeys) {
    const bucket = threadBuckets.get(key);
    // Numeric page order (1, 2, ..., 9, 10, 11, 12)
    bucket.pages.sort((a, b) => a.page - b.page);

    // Check continuity from message_1 with NO gaps
    for (let i = 0; i < bucket.pages.length; i += 1) {
      const expected = i + 1;
      if (bucket.pages[i].page !== expected) {
        errors.push({
          code: 'E_PAGE_MISSING',
          message: `message_${expected}.json が欠番しています (page ${bucket.pages[i].page} が見つかりました)。`,
          account: bucket.account,
          folder: bucket.folder,
        });
        break;
      }
    }
    if (errors.some((e) => e.account === bucket.account && e.folder === bucket.folder)) {
      continue;
    }

    let refParticipantsKey = null;
    let participants = [];
    let title = '';
    const collected = [];
    let inputOrder = 0;

    for (const p of bucket.pages) {
      let bytes;
      try {
        bytes = await p.readBytes();
      } catch (e) {
        errors.push({
          code: e?.code || 'E_SOURCE_READ',
          message: e?.code ? e.message : 'ソースJSONの読み込みに失敗しました。',
          account: bucket.account,
          folder: bucket.folder,
          page: p.page,
        });
        break;
      }
      const parsed = parseMetaMessageJsonBytes(bytes);
      if (!parsed.ok) {
        errors.push({
          code: parsed.code,
          message: parsed.message,
          account: bucket.account,
          folder: bucket.folder,
          page: p.page,
        });
        break;
      }

      const partKey = JSON.stringify(canonicalParticipantList(parsed.participants));
      if (refParticipantsKey === null) {
        refParticipantsKey = partKey;
        participants = parsed.participants;
        title = parsed.title;
      } else if (partKey !== refParticipantsKey) {
        errors.push({
          code: 'E_PARTICIPANT_MISMATCH',
          message: `message_${p.page}.json の参加者が他のページと一致しません。`,
          account: bucket.account,
          folder: bucket.folder,
          page: p.page,
        });
        break;
      }

      for (const w of parsed.warnings) {
        warnings.push({
          code: w.code,
          message: w.message,
          account: bucket.account,
          folder: bucket.folder,
          page: p.page,
        });
      }

      for (const msg of parsed.messages) {
        collected.push({
          ...msg,
          _inputOrder: inputOrder,
          _page: p.page,
        });
        inputOrder += 1;
      }
    }

    if (errors.some((e) => e.account === bucket.account && e.folder === bucket.folder)) {
      continue;
    }

    // Stable sort by timestamp_ms ascending; ties preserve deterministic input order
    collected.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) return a.timestamp_ms - b.timestamp_ms;
      return a._inputOrder - b._inputOrder;
    });

    const minTs = collected.length > 0 ? collected[0].timestamp_ms : null;
    const maxTs = collected.length > 0 ? collected[collected.length - 1].timestamp_ms : null;

    threads.push({
      account: bucket.account,
      folder: bucket.folder,
      dirPath: bucket.dirPath,
      pageCount: bucket.pages.length,
      pages: bucket.pages.map((p) => p.page),
      title,
      participants,
      messages: collected,
      minTs,
      maxTs,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, threads };
  }
  return { ok: true, threads, warnings, errors: [] };
}
