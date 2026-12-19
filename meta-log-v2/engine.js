// engine.js — Pure, stateless analysis, conversion, verification, and audit engine.
// Zero DOM / Worker / network dependencies. 100% unit-testable in Node.js.

import { compareStrings, normalizeNfc, splitSafePath } from './safe-path.js';
import { decodeUtf8Strict, detectEol, encodeUtf8, sha256Hex } from './encoding.js';
import { canonicalParticipantList } from './meta-parser.js';
import { V2_MAPPING_ZIP_PATH } from './mapping.js';

export const TOOL_VERSION = '2.0.0-alpha.1';
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const MAX_CONTEXT_EVENTS = 12;

const VERSION_RE = /^(.*?)ver(\d+)\.(\d+)\.txt$/;
const DATE_LINE_RE = /^(\d{4})\.(\d{2})\.(\d{2})$/;
const SWITCH_LINE_RE = /^――アカウント切替: (.+?) → (.+?)――$/;
const EVENT_LINE_RE = /^(\d{2}):(\d{2}):(\d{2}) ([^:\r\n]+):(?: (.*))?$/;
const SEPARATE_REACTION_BODY_RE = /^Reacted .+ to your message$/;
const INLINE_REACTION_SUFFIX_RE = / →.+?\(.+?\)$/;

/**
 * Format timestamp_ms as fixed JST (UTC+09:00) { date: 'YYYY.MM.DD', time: 'HH:MM:SS' }.
 */
export function formatJst(timestampMs) {
  const d = new Date(timestampMs + JST_OFFSET_MS);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return { date: `${year}.${month}.${day}`, time: `${hh}:${mm}:${ss}` };
}

/**
 * Parse a JST date + time string back into UTC epoch ms for seam gap calculation.
 */
function parseJstToMs(date, time) {
  const dm = DATE_LINE_RE.exec(date);
  const tm = /^(\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) return null;
  const y = Number(dm[1]);
  const mo = Number(dm[2]) - 1;
  const da = Number(dm[3]);
  const hh = Number(tm[1]);
  const mi = Number(tm[2]);
  const ss = Number(tm[3]);
  return Date.UTC(y, mo, da, hh, mi, ss) - JST_OFFSET_MS;
}

/**
 * Parse versioned log filename `dir/nameverX.Y.txt`.
 */
export function parseVersionedFilename(path) {
  const { dir, base } = splitSafePath(path);
  const m = VERSION_RE.exec(base);
  if (!m) return null;
  return {
    path,
    dir,
    base,
    prefix: m[1],
    targetKey: m[1].replace(/_$/, ''),
    major: Number(m[2]),
    minor: Number(m[3]),
    versionStr: `${Number(m[2])}.${Number(m[3])}`,
  };
}

/**
 * Increment version: Y + 1, rolling 9 -> next major 0 (e.g., 1.9 -> 2.0).
 */
export function bumpVersion(major, minor) {
  if (minor >= 9) {
    return { major: major + 1, minor: 0, versionStr: `${major + 1}.0` };
  }
  return { major, minor: minor + 1, versionStr: `${major}.${minor + 1}` };
}

/**
 * Index base ZIP entries by target name (selecting highest numeric version).
 * Detects duplicate versions for the same target.
 */
export function indexBaseLogs(entries) {
  const byTarget = new Map();
  const allPaths = new Set();
  const allPathsNfc = new Set();
  const errors = [];

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    allPaths.add(entry.path);
    allPathsNfc.add(normalizeNfc(entry.path));

    const v = parseVersionedFilename(entry.path);
    if (!v) continue;

    // Group by normalized prefix (allow both exact prefix and trailing-underscore stripped key)
    const groupKey = normalizeNfc(v.prefix);
    if (!byTarget.has(groupKey)) {
      byTarget.set(groupKey, []);
    }
    byTarget.get(groupKey).push({ ...v, entry });
  }

  const latestByTarget = new Map();
  for (const [groupKey, list] of byTarget.entries()) {
    list.sort((a, b) => {
      if (a.major !== b.major) return a.major - b.major;
      if (a.minor !== b.minor) return a.minor - b.minor;
      return compareStrings(a.path, b.path);
    });

    // Check duplicate numeric version
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].major === list[i - 1].major && list[i].minor === list[i - 1].minor) {
        errors.push({
          code: 'E_VERSION_DUPLICATE',
          message: `同じ数値バージョンのログファイルが重複しています: ${list[i - 1].base} / ${list[i].base}`,
          target: groupKey.replace(/_$/, ''),
        });
      }
    }

    const latest = list[list.length - 1];
    latestByTarget.set(groupKey, latest);
    const stripped = groupKey.replace(/_$/, '');
    if (stripped !== groupKey && !latestByTarget.has(stripped)) {
      latestByTarget.set(stripped, latest);
    } else if (stripped !== groupKey && latestByTarget.has(stripped)) {
      errors.push({
        code: 'E_TARGET_NAME_COLLISION',
        message: `ターゲット名 "${stripped}" に対応するファイル名が衝突しています。`,
        target: stripped,
      });
    }
  }

  return { byTarget, latestByTarget, allPaths, allPathsNfc, errors };
}

// Index the final version once. Match duplicates to distinct positions in order.
function historyIndex(events) {
  const positions = new Map();
  const slots = new Map();
  for (const [i, event] of events.entries()) {
    const key = intKey(event);
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(i);
    const slot = intSlotKey(event);
    slots.set(slot, (slots.get(slot) || 0) + 1);
  }
  return previous => {
    const counts = new Map();
    const matches = new Map();
    const missing = new Set();
    let last = -1;
    let reordered = false;
    for (const event of previous) {
      const key = intKey(event);
      const slot = intSlotKey(event);
      const list = positions.get(key);
      const used = counts.get(key) || 0;
      if (!list || used >= list.length) {
        missing.add(slot);
        continue;
      }
      counts.set(key, used + 1);
      matches.set(slot, (matches.get(slot) || 0) + 1);
      let lo = used, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid] <= last) lo = mid + 1;
        else hi = mid;
      }
      if (lo === list.length) reordered = true;
      else last = list[lo];
    }
    // An unmatched event on both sides of the same slot has competing content.
    for (const slot of missing) {
      if ((slots.get(slot) || 0) > (matches.get(slot) || 0)) return 'conflict';
    }
    if (reordered) return 'conflict';
    return missing.size ? 'incomplete' : 'covered';
  };
}

// Only explicitly registered conversations qualify. Never infer a deletion from a suffix alone.
async function planRetirement(index, mapping, planned, read, blocked, held, warnings) {
  const normal = new Set([
    ...(mapping.normal || []).map(x => x.target),
    ...(mapping.thread_overrides || []).map(x => x.target),
    ...(mapping.integrated?.threads || []).map(x => x.normal_target),
  ].filter(Boolean).map(normalizeNfc));
  const integrated = mapping.integrated && normalizeNfc(mapping.integrated.target);
  const targets = new Set(normal);
  if (integrated) targets.add(integrated);
  const updates = new Map(planned.map(p => [normalizeNfc(p.target), p]));
  const retired = [];
  const claimed = new Set();
  for (const target of targets) {
    if (held.some(h => normalizeNfc(h.target) === target)) continue;
    const latest = index.latestByTarget.get(target);
    if (!latest) continue;
    const versions = index.byTarget.get(normalizeNfc(latest.prefix));
    const update = updates.get(target);
    const reject = () => blocked.push({code:'E_HISTORY_UNCERTAIN', target,
      message:'旧版の本文・順序・件数の継承または会話の識別を確認できません。元ZIPを保持してください。'});
    if (claimed.has(latest.path) || (integrated === target && normal.has(target)) ||
        (index.byTarget.has(target) && index.byTarget.has(target + '_')) ||
        versions.some(v => v.dir !== latest.dir || v.prefix !== latest.prefix ||
          !Number.isSafeInteger(v.major) || !Number.isSafeInteger(v.minor)) ||
        (update && update.oldPath !== latest.path)) {
      reject();
      continue;
    }
    claimed.add(latest.path);
    if (versions.length === 1 && !update) continue;
    const parse = target === integrated
      ? bytes => parseIntegratedLog(bytes, mapping.integrated.initial_label)
      : parseNormalLog;
    const isIntegrated = target === integrated;
    const finalBytes = update ? update.bytes : await read(latest.entry);
    const final = parse(finalBytes);
    const compare = final.ok && final.events.length ? historyIndex(final.events) : null;
    const omit = [];
    const keep = [];
    let conflict = false;
    for (const version of versions) {
      if (!update && version === latest) continue;
      const bytes = await read(version.entry);
      const old = parse(bytes);
      const status = compare && old.ok && old.events.length ? compare(old.events) : 'incomplete';
      // Normal logs are append-only. Even formatting and the BOM must survive.
      const prefix = isIntegrated || (bytes.length <= finalBytes.length &&
        bytes.every((byte, i) => finalBytes[i] === byte));
      if (status === 'conflict' || (version === latest && update && (!prefix || status !== 'covered'))) {
        conflict = true;
        break;
      }
      if (status === 'covered' && prefix) omit.push(version.path);
      else keep.push(version.path);
    }
    if (conflict) {
      held.push({target, code:'E_HISTORY_CONFLICT', message:'既存の本文・反応・順序の整合を確認できません。'});
      continue;
    }
    retired.push(...omit);
    for (const path of keep) warnings.push({target, code:'W_HISTORY_RETAINED',
      message:`旧版「${path}」の全情報を最新版で確認できないため、元のまま保持します。`});
  }
  return retired;
}

function isGiphyUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase();
    return host === 'giphy.com' || host.endsWith('.giphy.com');
  } catch {
    return false;
  }
}

function isOnlyGiphyUrl(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return isGiphyUrl(trimmed);
}

/**
 * Determine if a message object has unrecognized attachment keys that should not be silently dropped.
 */
const KNOWN_MSG_KEYS = new Set([
  'sender_name',
  'timestamp_ms',
  'content',
  'reactions',
  'photos',
  'videos',
  'share',
  'audio_files',
  'sticker',
  'gifs',
  'call_duration',
  'is_geoblocked_for_viewer',
  'is_unsent_image_by_messenger_kid_parent',
  'is_unsent',
  'ip',
  'type',
  'missed',
  'users',
  '_inputOrder',
  '_page',
]);

function hasUnknownAttachment(msg) {
  for (const key of Object.keys(msg)) {
    if (!KNOWN_MSG_KEYS.has(key) && msg[key] !== undefined && msg[key] !== null) {
      return key;
    }
  }
  return null;
}

/**
 * Convert a single Meta message into normalized event(s) for NORMAL mode.
 */
function convertMessageForNormal(msg, { reactionFormat, eol }) {
  const unknownKey = hasUnknownAttachment(msg);
  if (unknownKey) {
    return {
      ok: false,
      code: 'E_UNKNOWN_ATTACHMENT',
      message: `未対応の添付フィールド (${unknownKey}) が含まれるため保留しました。`,
    };
  }

  const { date, time } = formatJst(msg.timestamp_ms);
  const sender = typeof msg.sender_name === 'string' ? msg.sender_name : '';
  const warnings = [];

  let body;
  const hasContent = typeof msg.content === 'string' && msg.content.length > 0;
  if (hasContent) {
    // Normalize internal \n to target EOL when rendering multi-line content
    body = msg.content.replace(/\r\n/g, '\n').replace(/\n/g, eol);
  } else if (Array.isArray(msg.photos) && msg.photos.length > 0) {
    body = `[写真 ${msg.photos.length}枚]`;
  } else if (Array.isArray(msg.videos) && msg.videos.length > 0) {
    body = `[動画 ${msg.videos.length}件]`;
  } else if (msg.share && typeof msg.share === 'object') {
    if (typeof msg.share.link === 'string' && msg.share.link.trim()) {
      body = `[シェア: ${msg.share.link.trim()}]`;
    } else if (typeof msg.share.share_text === 'string' && msg.share.share_text.trim()) {
      body = `[シェア: ${msg.share.share_text.trim()}]`;
    } else {
      return {
        ok: false,
        code: 'E_UNKNOWN_ATTACHMENT',
        message: 'URL・本文のないshareオブジェクトのため保留しました。',
      };
    }
  } else if (Array.isArray(msg.audio_files) && msg.audio_files.length > 0) {
    body = '[音声メッセージ]';
  } else if (msg.sticker || (Array.isArray(msg.gifs) && msg.gifs.length > 0)) {
    body = '[スタンプ]';
  } else {
    body = '';
  }

  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  const validReactions = reactions.filter(
    (r) => r && typeof r === 'object' && typeof r.reaction === 'string' && typeof r.actor === 'string'
  );

  if (reactionFormat === 'inline') {
    const suffix = validReactions.map((r) => ` →${r.reaction}(${r.actor})`).join('');
    return {
      ok: true,
      events: [{ date, time, sender, body: body + suffix, timestampMs: msg.timestamp_ms }],
      warnings,
    };
  }

  // Separate (independent line) reaction format
  const events = [{ date, time, sender, body, timestampMs: msg.timestamp_ms }];
  for (const r of validReactions) {
    let rDate = date;
    let rTime = time;
    if (typeof r.timestamp === 'number' && Number.isFinite(r.timestamp)) {
      const rTs = r.timestamp < 1e12 ? r.timestamp * 1000 : r.timestamp;
      const fmt = formatJst(rTs);
      rDate = fmt.date;
      rTime = fmt.time;
    } else {
      warnings.push('W_REACTION_TIME_FALLBACK');
    }
    events.push({
      date: rDate,
      time: rTime,
      sender: r.actor,
      body: `Reacted ${r.reaction} to your message`,
      timestampMs: msg.timestamp_ms,
    });
  }
  return { ok: true, events, warnings };
}

/**
 * Convert a single Meta message into an event for INTEGRATED mode.
 * Always inline reactions. Empty body for attachments without text except share URL & Giphy-only GIF.
 */
function convertMessageForIntegrated(msg, { label, rename, compactBlankLines, eol, sourceOrderIndex, localSeq }) {
  const unknownKey = hasUnknownAttachment(msg);
  if (unknownKey) {
    return {
      ok: false,
      code: 'E_UNKNOWN_ATTACHMENT',
      message: `未対応の添付フィールド (${unknownKey}) が含まれるため保留しました。`,
    };
  }

  const renameMap = rename && typeof rename === 'object' ? rename : {};
  const mapName = (name) => (Object.prototype.hasOwnProperty.call(renameMap, name) ? renameMap[name] : name);

  const { date, time } = formatJst(msg.timestamp_ms);
  const rawSender = typeof msg.sender_name === 'string' ? msg.sender_name : '';
  const sender = mapName(rawSender);

  let body;
  const hasContent = typeof msg.content === 'string' && msg.content.length > 0;
  if (hasContent) {
    let contentText = msg.content.replace(/\r\n/g, '\n');
    if (isOnlyGiphyUrl(contentText)) {
      body = '[スタンプ]';
    } else {
      if (compactBlankLines) {
        contentText = contentText.replace(/\n{2,}/g, '\n');
      }
      body = contentText.replace(/\n/g, eol);
    }
  } else if (msg.share && typeof msg.share === 'object' && typeof msg.share.link === 'string' && msg.share.link.trim()) {
    const link = msg.share.link.trim();
    body = isGiphyUrl(link) ? '[スタンプ]' : `[シェア: ${link}]`;
  } else {
    // Integrated spec: non-text attachments (photo, video, audio, sticker, gifs) are empty body
    body = '';
  }

  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  const suffix = reactions
    .filter((r) => r && typeof r === 'object' && typeof r.reaction === 'string' && typeof r.actor === 'string')
    .map((r) => ` →${r.reaction}(${mapName(r.actor)})`)
    .join('');

  return {
    ok: true,
    event: {
      label,
      date,
      time,
      sender,
      body: body + suffix,
      timestampMs: msg.timestamp_ms,
      sourceOrderIndex,
      localSeq,
    },
  };
}

/**
 * Parse an existing NORMAL TXT log strictly.
 * Returns { ok: true, events, eol, hasBom, trailingNewline, detectedReactionFormat, rawText }
 */
export function parseNormalLog(bytes) {
  const dec = decodeUtf8Strict(bytes);
  if (!dec.ok) return { ok: false, code: dec.code, message: dec.reason };

  const eolCheck = detectEol(dec.text);
  if (!eolCheck.ok) return { ok: false, code: eolCheck.code, message: eolCheck.reason };
  const { eol } = eolCheck;

  const hasTrailingNewline = dec.text.endsWith(eol);
  const lines = dec.text.length === 0 ? [] : dec.text.split(eol);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const events = [];
  let currentDate = null;
  let currentEvent = null;
  let hasSeparateReaction = false;
  let hasInlineReaction = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (DATE_LINE_RE.test(line)) {
      if (currentEvent) {
        events.push(currentEvent);
        currentEvent = null;
      }
      currentDate = line;
      continue;
    }

    const evMatch = EVENT_LINE_RE.exec(line);
    if (evMatch) {
      if (!currentDate) {
        return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: `日付見出しの前にメッセージ行があります (行 ${i + 1})。` };
      }
      if (currentEvent) events.push(currentEvent);
      const body = evMatch[5] !== undefined ? evMatch[5] : '';
      currentEvent = { date: currentDate, time: `${evMatch[1]}:${evMatch[2]}:${evMatch[3]}`, sender: evMatch[4], body };
      if (SEPARATE_REACTION_BODY_RE.test(body)) hasSeparateReaction = true;
      if (INLINE_REACTION_SUFFIX_RE.test(body)) hasInlineReaction = true;
      continue;
    }

    if (line === '') {
      // Blank line between dates or inside multiline body
      if (currentEvent) {
        const nextLine = i + 1 < lines.length ? lines[i + 1] : null;
        if (nextLine === null || DATE_LINE_RE.test(nextLine)) {
          events.push(currentEvent);
          currentEvent = null;
        } else {
          currentEvent.body += eol;
        }
      }
      continue;
    }

    // Continuation line of multiline message
    if (!currentEvent) {
      return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: `解釈できない行があります (行 ${i + 1})。` };
    }
    currentEvent.body += eol + line;
    if (INLINE_REACTION_SUFFIX_RE.test(line)) hasInlineReaction = true;
  }

  if (currentEvent) events.push(currentEvent);

  if (events.length === 0 && dec.text.trim().length > 0) {
    return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: '既存通常ログからイベントを解析できませんでした。' };
  }

  let detectedReactionFormat = null;
  if (hasInlineReaction && !hasSeparateReaction) detectedReactionFormat = 'inline';
  else if (hasSeparateReaction && !hasInlineReaction) detectedReactionFormat = 'separate';

  return {
    ok: true,
    events,
    eol,
    hasBom: dec.hasBom,
    hasTrailingNewline,
    detectedReactionFormat,
    rawText: dec.text,
  };
}

/**
 * Render normal events from scratch (used for new log creation).
 */
export function renderNormalEvents(events, eol = '\n', trailingNewline = true) {
  const lines = [];
  let prevDate = null;
  for (const ev of events) {
    if (ev.date !== prevDate) {
      if (prevDate !== null) lines.push('');
      lines.push(ev.date);
      prevDate = ev.date;
    }
    lines.push(`${ev.time} ${ev.sender}: ${ev.body}`);
  }
  return lines.join(eol) + (trailingNewline && lines.length > 0 ? eol : '');
}

/**
 * Append new normal events to the ORIGINAL rawText without altering existing bytes.
 */
function appendNormalToRawText(parsed, newEvents) {
  if (newEvents.length === 0) return parsed.rawText;
  const { eol, hasTrailingNewline, rawText, events } = parsed;
  let lastDate = events.length > 0 ? events[events.length - 1].date : null;

  const additionLines = [];
  for (const ev of newEvents) {
    if (ev.date !== lastDate) {
      if (lastDate !== null) additionLines.push('');
      additionLines.push(ev.date);
      lastDate = ev.date;
    }
    additionLines.push(`${ev.time} ${ev.sender}: ${ev.body}`);
  }

  const prefix = hasTrailingNewline || rawText.length === 0 ? rawText : rawText + eol;
  return prefix + additionLines.join(eol) + (hasTrailingNewline || rawText.length === 0 ? eol : '');
}

/**
 * Match exact boundary of existing normal log tail inside incoming events.
 * Uses last event exact match, breaking ties with up to 12 events of exact suffix context.
 */
function findNormalBoundary(existingEvents, incomingEvents) {
  if (existingEvents.length === 0) {
    return { ok: true, boundaryIndex: -1, matchLength: 0 };
  }
  const last = existingEvents[existingEvents.length - 1];
  const candidates = [];
  for (let i = 0; i < incomingEvents.length; i += 1) {
    const inc = incomingEvents[i];
    if (inc.date === last.date && inc.time === last.time && inc.sender === last.sender && inc.body === last.body) {
      candidates.push(i);
    }
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'E_BOUNDARY_NOT_FOUND',
      message: '既存ログ末尾と完全一致する境界イベントが新着データ内に見つかりません。',
    };
  }

  if (candidates.length === 1) {
    return { ok: true, boundaryIndex: candidates[0], matchLength: 1 };
  }

  // Tie-break using exact suffix context up to MAX_CONTEXT_EVENTS (12)
  const maxCtx = Math.min(MAX_CONTEXT_EVENTS, existingEvents.length);
  const scored = candidates.map((candIdx) => {
    let matched = 0;
    for (let k = 0; k < maxCtx; k += 1) {
      const eIdx = existingEvents.length - 1 - k;
      const iIdx = candIdx - k;
      if (iIdx < 0) break;
      const ex = existingEvents[eIdx];
      const inc = incomingEvents[iIdx];
      if (ex.date === inc.date && ex.time === inc.time && ex.sender === inc.sender && ex.body === inc.body) {
        matched += 1;
      } else {
        break;
      }
    }
    return { candIdx, matched };
  });

  scored.sort((a, b) => b.matched - a.matched);
  if (scored.length >= 2 && scored[0].matched === scored[1].matched) {
    return {
      ok: false,
      code: 'E_BOUNDARY_AMBIGUOUS',
      message: `既存ログ末尾に一致する候補が複数あり一意に特定できません (一致文脈長=${scored[0].matched})。`,
    };
  }

  return { ok: true, boundaryIndex: scored[0].candIdx, matchLength: scored[0].matched };
}

function eventExactKey(ev) {
  return `${ev.date}\0${ev.time}\0${ev.sender}\0${ev.body}`;
}

function hasDuplicateSixWindow(existingEvents, newEvents) {
  if (existingEvents.length < 6 || newEvents.length < 6) return false;
  const tailWindows = new Set();
  const start = Math.max(0, existingEvents.length - 18);
  for (let i = start; i <= existingEvents.length - 6; i += 1) {
    let key = '';
    for (let k = 0; k < 6; k += 1) key += eventExactKey(existingEvents[i + k]) + '\x01';
    tailWindows.add(key);
  }
  for (let i = 0; i <= newEvents.length - 6; i += 1) {
    let key = '';
    for (let k = 0; k < 6; k += 1) key += eventExactKey(newEvents[i + k]) + '\x01';
    if (tailWindows.has(key)) return true;
  }
  return false;
}

/**
 * Parse an existing INTEGRATED TXT log strictly with round-trip verification.
 */
export function parseIntegratedLog(bytes, initialLabel) {
  const dec = decodeUtf8Strict(bytes);
  if (!dec.ok) return { ok: false, code: dec.code, message: dec.reason };

  const eolCheck = detectEol(dec.text);
  if (!eolCheck.ok) return { ok: false, code: eolCheck.code, message: eolCheck.reason };
  const { eol } = eolCheck;

  const hasTrailingNewline = dec.text.endsWith(eol);
  const lines = dec.text.length === 0 ? [] : dec.text.split(eol);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const events = [];
  let currentDate = null;
  let currentLabel = initialLabel;
  let currentEvent = null;
  let pendingSwitch = null;
  let dateBeforeSwitchConvention = true;
  let blankBeforeSwitch = false;
  let sawSwitchAfterDate = false;
  let sawSwitchBeforeDate = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    const swMatch = SWITCH_LINE_RE.exec(line);
    if (swMatch) {
      if (currentEvent) {
        events.push(currentEvent);
        currentEvent = null;
      }
      if (i > 0 && lines[i - 1] === '' && !DATE_LINE_RE.test(lines[i + 1] ?? '')) {
        blankBeforeSwitch = true;
      }
      const prevL = swMatch[1];
      const nextL = swMatch[2];
      if (prevL !== currentLabel) {
        return {
          ok: false,
          code: 'E_INTEGRATED_INITIAL_LABEL_MISMATCH',
          message: `アカウント切替の前ラベルが想定 (${currentLabel}) と一致しません (実際: ${prevL}, 行 ${i + 1})。`,
        };
      }
      currentLabel = nextL;
      pendingSwitch = { prev: prevL, next: nextL, beforeDate: currentDate === null };
      if (i > 0 && DATE_LINE_RE.test(lines[i - 1])) {
        sawSwitchAfterDate = true;
      } else if (i + 1 < lines.length && DATE_LINE_RE.test(lines[i + 1])) {
        sawSwitchBeforeDate = true;
      }
      continue;
    }

    if (DATE_LINE_RE.test(line)) {
      if (currentEvent) {
        events.push(currentEvent);
        currentEvent = null;
      }
      currentDate = line;
      continue;
    }

    const evMatch = EVENT_LINE_RE.exec(line);
    if (evMatch) {
      if (!currentDate) {
        return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: `日付見出しの前にメッセージ行があります (行 ${i + 1})。` };
      }
      if (currentEvent) events.push(currentEvent);
      const body = evMatch[5] !== undefined ? evMatch[5] : '';
      currentEvent = {
        label: currentLabel,
        date: currentDate,
        time: `${evMatch[1]}:${evMatch[2]}:${evMatch[3]}`,
        sender: evMatch[4],
        body,
      };
      pendingSwitch = null;
      continue;
    }

    if (line === '') {
      if (currentEvent) {
        const nextLine = i + 1 < lines.length ? lines[i + 1] : null;
        if (nextLine === null || DATE_LINE_RE.test(nextLine) || SWITCH_LINE_RE.test(nextLine)) {
          events.push(currentEvent);
          currentEvent = null;
        } else {
          currentEvent.body += eol;
        }
      }
      continue;
    }

    if (!currentEvent) {
      return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: `統合ログに解釈できない行があります (行 ${i + 1})。` };
    }
    currentEvent.body += eol + line;
  }

  if (currentEvent) events.push(currentEvent);
  if (pendingSwitch) {
    return { ok: false, code: 'E_LOG_PARSE_AMBIGUOUS', message: 'アカウント切替行の後にメッセージがありません。' };
  }

  if (sawSwitchBeforeDate && !sawSwitchAfterDate) {
    dateBeforeSwitchConvention = false;
  }

  // Strict round-trip verification!
  const rerendered = renderIntegratedEvents(events, {
    initialLabel,
    eol,
    hasTrailingNewline,
    blankBeforeSwitch,
    dateBeforeSwitch: dateBeforeSwitchConvention,
  });
  if (rerendered !== dec.text) {
    return {
      ok: false,
      code: 'E_INTEGRATED_ROUNDTRIP_MISMATCH',
      message: '既存完全統合ログの再描画結果が元ファイルと完全一致しないため停止しました。',
    };
  }

  return {
    ok: true,
    events,
    eol,
    hasBom: dec.hasBom,
    hasTrailingNewline,
    blankBeforeSwitch,
    dateBeforeSwitch: dateBeforeSwitchConvention,
    rawText: dec.text,
  };
}

/**
 * Render integrated log events with exact date headers and account switch markers.
 */
export function renderIntegratedEvents(events, { initialLabel, eol = '\n', hasTrailingNewline = true, dateBeforeSwitch = true, blankBeforeSwitch = false }) {
  const lines = [];
  let prevDate = null;
  let prevLabel = initialLabel;

  for (const ev of events) {
    const dateChanged = ev.date !== prevDate;
    const labelChanged = ev.label !== prevLabel;

    if (dateChanged && labelChanged) {
      if (prevDate !== null) lines.push('');
      if (dateBeforeSwitch) {
        lines.push(ev.date);
        lines.push(`――アカウント切替: ${prevLabel} → ${ev.label}――`);
      } else {
        lines.push(`――アカウント切替: ${prevLabel} → ${ev.label}――`);
        lines.push(ev.date);
      }
      prevDate = ev.date;
      prevLabel = ev.label;
    } else if (dateChanged) {
      if (prevDate !== null) lines.push('');
      lines.push(ev.date);
      prevDate = ev.date;
    } else if (labelChanged) {
      if (blankBeforeSwitch) lines.push('');
      lines.push(`――アカウント切替: ${prevLabel} → ${ev.label}――`);
      prevLabel = ev.label;
    }

    lines.push(`${ev.time} ${ev.sender}: ${ev.body}`);
  }

  return lines.join(eol) + (hasTrailingNewline && lines.length > 0 ? eol : '');
}

function intKey(ev) {
  return JSON.stringify([ev.label, ev.date, ev.time, ev.sender, ev.body]);
}

function intSlotKey(ev) {
  return JSON.stringify([ev.label, ev.date, ev.time, ev.sender]);
}

function cmpDateTime(a, b) {
  if (a.date !== b.date) return compareStrings(a.date, b.date);
  return compareStrings(a.time, b.time);
}

/**
 * Reconcile existing integrated events with incoming events from all configured sources.
 */
function reconcileIntegrated(existingEvents, incomingEvents) {
  const warnings = [];

  // 1. Check existing chronological monotonicity (needed to detect contradictions)
  for (let i = 1; i < existingEvents.length; i += 1) {
    if (cmpDateTime(existingEvents[i], existingEvents[i - 1]) < 0) {
      return {
        ok: false,
        code: 'E_INTEGRATED_ORDER_CONFLICT',
        message: '既存統合ログ内で時刻逆転が検出されたため安全に挿入できません。',
      };
    }
  }

  // Sources have independent clocks. Only compare the order within each label.
  const byLabel = new Map();
  for (const ev of existingEvents) {
    if (!byLabel.has(ev.label)) byLabel.set(ev.label, []);
    byLabel.get(ev.label).push(ev);
  }
  const incomingByLabel = new Map();
  for (const ev of incomingEvents) {
    if (!incomingByLabel.has(ev.label)) incomingByLabel.set(ev.label, []);
    incomingByLabel.get(ev.label).push(ev);
  }
  for (const [label, previous] of byLabel) {
    const incoming = incomingByLabel.get(label);
    if (!incoming) continue;
    const known = new Set(previous.map(intKey));
    if (historyIndex(previous)(incoming.filter(ev => known.has(intKey(ev)))) === 'conflict') {
      return {ok:false, code:'E_INTEGRATED_ORDER_CONFLICT', message:'統合元で既存発言の順序が異なります。'};
    }
  }

  // 2. Multiset counting by full key (label, date, time, sender, body)
  const existingCount = new Map();
  for (const ev of existingEvents) {
    const k = intKey(ev);
    existingCount.set(k, (existingCount.get(k) || 0) + 1);
  }

  const incomingCount = new Map();
  for (const ev of incomingEvents) {
    const k = intKey(ev);
    incomingCount.set(k, (incomingCount.get(k) || 0) + 1);
  }

  // Track which incoming events remain unmatched (need insertion or slot diff inspection)
  const consumeRemaining = new Map(existingCount);
  const unmatchedIncoming = [];
  for (const ev of incomingEvents) {
    const k = intKey(ev);
    const rem = consumeRemaining.get(k) || 0;
    if (rem > 0) {
      consumeRemaining.set(k, rem - 1);
    } else {
      unmatchedIncoming.push(ev);
    }
  }

  // Also track unmatched existing events (for body-diff detection in the same slot)
  const consumeIncRemaining = new Map(incomingCount);
  const unmatchedExisting = [];
  for (const ev of existingEvents) {
    const k = intKey(ev);
    const rem = consumeIncRemaining.get(k) || 0;
    if (rem > 0) {
      consumeIncRemaining.set(k, rem - 1);
    } else {
      unmatchedExisting.push(ev);
    }
  }

  // Never choose between conflicting versions, even when counts happen to match.
  const oldSlots = new Set(unmatchedExisting.map(intSlotKey));
  if (unmatchedIncoming.some(ev => oldSlots.has(intSlotKey(ev)))) {
    return { ok:false, code:'E_INTEGRATED_SLOT_AMBIGUOUS',
      message:'同じラベル・日時・送信者に異なる本文またはリアクションがあります。' };
  }
  const toInsert = unmatchedIncoming;

  if (toInsert.length === 0) {
    return { ok: true, merged: existingEvents, addedCount: 0, warnings };
  }

  // 4. Sort new events deterministically by (timestampMs, sourceOrderIndex, localSeq)
  const sortedInsert = [...toInsert].sort((a, b) => {
    const dt = cmpDateTime(a, b);
    if (dt !== 0) return dt;
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    if (a.sourceOrderIndex !== b.sourceOrderIndex) return a.sourceOrderIndex - b.sourceOrderIndex;
    return a.localSeq - b.localSeq;
  });

  // 5. Merge keeping existing event order intact; insert new events at chronological position
  //    (after existing events of the exact same JST second).
  const merged = [];
  let eIdx = 0;
  let iIdx = 0;
  while (eIdx < existingEvents.length || iIdx < sortedInsert.length) {
    if (eIdx >= existingEvents.length) {
      merged.push(sortedInsert[iIdx]);
      iIdx += 1;
    } else if (iIdx >= sortedInsert.length) {
      merged.push(existingEvents[eIdx]);
      eIdx += 1;
    } else {
      const cmp = cmpDateTime(existingEvents[eIdx], sortedInsert[iIdx]);
      if (cmp <= 0) {
        merged.push(existingEvents[eIdx]);
        eIdx += 1;
      } else {
        merged.push(sortedInsert[iIdx]);
        iIdx += 1;
      }
    }
  }

  return { ok: true, merged, addedCount: sortedInsert.length, warnings };
}

/**
 * Count non-Meta-AI participants in a thread.
 */
function countHumanParticipants(participants) {
  return participants.filter((p) => normalizeNfc(String(p).trim()).toLowerCase() !== 'meta ai').length;
}

/**
 * Match a normal rule against a thread.
 */
function ruleMatchesThread(rule, thread) {
  if (rule.account !== undefined && rule.account !== null && rule.account !== '') {
    if (normalizeNfc(rule.account.trim()) !== normalizeNfc(thread.account.trim())) return false;
  }
  if (rule.title !== undefined && rule.title !== null && rule.title !== '') {
    if (normalizeNfc(rule.title.trim()) !== normalizeNfc(thread.title.trim())) return false;
  }
  const threadPartsKey = JSON.stringify(canonicalParticipantList(thread.participants));
  for (const allowed of rule.participants) {
    if (JSON.stringify(canonicalParticipantList(allowed)) === threadPartsKey) {
      return true;
    }
  }
  return false;
}

/**
 * Main pure analysis & conversion planner.
 *
 * @param {object} params
 * @param {Array} params.threads Assembled Meta threads from assembleMetaThreads()
 * @param {Array} params.baseEntries ZIP entries from base.zip
 * @param {Function} params.readBaseEntry async (entry) => Uint8Array
 * @param {object} params.mapping Validated reconstructed-1.0 mapping object
 * @param {'normal'|'integrated'|'both'} params.mode
 * @param {boolean} [params.allowNewLog=false]
 * @param {boolean} [params.mappingChanged=false]
 * @param {string} [params.mappingSource='external']
 * @param {Array} [params.initialWarnings=[]]
 * @param {Array} [params.initialErrors=[]]
 * @returns {Promise<object>} Complete deterministic plan (no side effects).
 */
export async function analyzeAndPlan({
  threads,
  baseEntries,
  readBaseEntry,
  mapping,
  mode = 'both',
  allowNewLog = false,
  mappingChanged = false,
  mappingSource = 'external',
  initialWarnings = [],
  initialErrors = [],
}) {
  const warnings = [...initialWarnings];
  const blocked = [...initialErrors];
  const held = [];
  const unmapped = [];
  const ignored = [];
  const planned = [];
  const inventory = [];

  if (!['normal', 'integrated', 'both'].includes(mode)) {
    blocked.push({ code: 'E_INVALID_MODE', message: `未対応のモードです: ${mode}` });
  }

  const baseIndex = indexBaseLogs(baseEntries);
  for (const err of baseIndex.errors) blocked.push(err);

  // Record old member SHA-256s for TXT / base members (excluding huge unrelated non-TXT if needed; compute for all base TXT)
  const oldMemberSha256 = {};
  for (const entry of baseEntries) {
    if (entry.isDirectory) continue;
    if (entry.path.toLowerCase().endsWith('.txt')) {
      try {
        const bytes = await readBaseEntry(entry);
        oldMemberSha256[entry.path] = await sha256Hex(bytes);
      } catch (e) {
        blocked.push({
          code: e?.code || 'E_BASE_READ',
          message: `既存ログの読み込みに失敗しました: ${entry.path}`,
        });
      }
    }
  }

  // Record inventory (NO message body!)
  for (const th of threads) {
    const minFmt = th.minTs !== null ? formatJst(th.minTs) : null;
    const maxFmt = th.maxTs !== null ? formatJst(th.maxTs) : null;
    inventory.push({
      account: th.account,
      folder: th.folder,
      title: th.title,
      participantCount: th.participants.length,
      messageCount: th.messages.length,
      pageCount: th.pageCount,
      pages: th.pages,
      rangeStart: minFmt ? `${minFmt.date} ${minFmt.time}` : null,
      rangeEnd: maxFmt ? `${maxFmt.date} ${maxFmt.time}` : null,
    });
  }

  // Detect embedded legacy Python/mapping in base ZIP (informational warning — never executed!)
  const hasLegacyPython = baseEntries.some((e) => e.path.startsWith('__converter/') && e.path.endsWith('.py'));
  if (hasLegacyPython) {
    warnings.push({
      code: 'W_LEGACY_PYTHON_PRESERVED',
      message: '既存ZIP内の旧参照Pythonファイルは実行せず、バイト同一で保持します。',
    });
  }

  // Lookup maps from mapping
  const ignoredSet = new Set(
    (mapping.ignored_threads || []).map((x) => `${normalizeNfc(x.account)}\0${normalizeNfc(x.folder)}`)
  );
  const overrideMap = new Map();
  for (const ov of mapping.thread_overrides || []) {
    overrideMap.set(`${normalizeNfc(ov.account)}\0${normalizeNfc(ov.folder)}`, ov);
  }
  const integratedThreadMap = new Map();
  if (mapping.integrated && Array.isArray(mapping.integrated.threads)) {
    mapping.integrated.threads.forEach((cfg, idx) => {
      integratedThreadMap.set(`${normalizeNfc(cfg.account)}\0${normalizeNfc(cfg.folder)}`, { cfg, idx });
    });
  }

  // Resolve each thread deterministically
  const normalAssignments = new Map(); // target -> Array<{ thread, reactionFormatOverride }>
  const integratedAssignments = new Map(); // `${acc}\0${fld}` -> { thread, cfg, idx }

  for (const th of threads) {
    const key = `${normalizeNfc(th.account)}\0${normalizeNfc(th.folder)}`;

    if (ignoredSet.has(key)) {
      ignored.push({ account: th.account, folder: th.folder, reason: 'ignored_threads' });
      continue;
    }

    let assignedNormal = false;
    let assignedIntegrated = false;

    // 1. Explicit thread_overrides takes highest priority for normal log
    if (overrideMap.has(key)) {
      const ov = overrideMap.get(key);
      if (!normalAssignments.has(ov.target)) normalAssignments.set(ov.target, []);
      normalAssignments.get(ov.target).push({
        thread: th,
        reactionFormatOverride: ov.reaction_format ?? null,
        source: 'thread_override',
      });
      assignedNormal = true;
    }

    // 2. Integrated thread definition
    if (integratedThreadMap.has(key)) {
      const { cfg, idx } = integratedThreadMap.get(key);
      integratedAssignments.set(key, { thread: th, cfg, idx });
      assignedIntegrated = true;

      if (!assignedNormal && cfg.normal_target) {
        if (!normalAssignments.has(cfg.normal_target)) normalAssignments.set(cfg.normal_target, []);
        normalAssignments.get(cfg.normal_target).push({
          thread: th,
          reactionFormatOverride: cfg.reaction_format ?? null,
          source: 'integrated_normal_target',
        });
        assignedNormal = true;
      }
    }

    // 3. Normal participant/account/title rule matching
    if (!assignedNormal && !assignedIntegrated) {
      const matchedRules = (mapping.normal || []).filter((rule) => ruleMatchesThread(rule, th));
      if (matchedRules.length > 1) {
        blocked.push({
          code: 'E_NORMAL_MATCH_AMBIGUOUS',
          message: '複数のnormalルールに一致するスレッドがあります。thread_overridesで明示指定してください。',
          account: th.account,
          folder: th.folder,
        });
        continue;
      }
      if (matchedRules.length === 1) {
        const rule = matchedRules[0];
        if (!normalAssignments.has(rule.target)) normalAssignments.set(rule.target, []);
        normalAssignments.get(rule.target).push({
          thread: th,
          reactionFormatOverride: rule.reaction_format ?? null,
          source: 'normal_rule',
        });
        assignedNormal = true;
      }
    }

    if (!assignedNormal && !assignedIntegrated) {
      unmapped.push({
        code: 'U_UNMAPPED_THREAD',
        account: th.account,
        folder: th.folder,
        title: th.title,
        participantCount: th.participants.length,
        messageCount: th.messages.length,
        reason: '対応表に登録されていないスレッドです。自動命名・自動統合しません。',
      });
    }
  }

  // ---- NORMAL MODE PROCESSING ----
  if (mode === 'normal' || mode === 'both') {
    const sortedTargets = [...normalAssignments.keys()].sort(compareStrings);
    for (const target of sortedTargets) {
      const assigns = normalAssignments.get(target);
      if (assigns.length > 1) {
        blocked.push({
          code: 'E_MULTIPLE_THREADS_SAME_TARGET',
          message: `複数のスレッドが同じ通常ログ "${target}" に割り当てられています。`,
          target,
        });
        continue;
      }

      const { thread, reactionFormatOverride } = assigns[0];
      const latest = baseIndex.latestByTarget.get(normalizeNfc(target));

      if (!latest) {
        if (!allowNewLog) {
          blocked.push({
            code: 'E_NEW_LOG_FORBIDDEN',
            message: `既存通常ログ "${target}" が存在しません。新規作成は既定で禁止されています。`,
            target,
          });
          continue;
        }
        // Explicitly permitted new normal log creation
        const rf = reactionFormatOverride || 'separate';
        const converted = [];
        let convFailed = false;
        let hasReactionFallback = false;
        for (const msg of thread.messages) {
          const r = convertMessageForNormal(msg, { reactionFormat: rf, eol: '\n' });
          if (!r.ok) {
            blocked.push({ code: r.code, message: r.message, target });
            convFailed = true;
            break;
          }
          if (r.warnings.includes('W_REACTION_TIME_FALLBACK')) hasReactionFallback = true;
          converted.push(...r.events);
        }
        if (convFailed) continue;
        if (hasReactionFallback) {
          warnings.push({
            code: 'W_REACTION_TIME_FALLBACK',
            message: `${target}: 反応時刻が不明なリアクションには対象メッセージ時刻を表示に利用しています。`,
            target,
          });
        }
        const outputName = `${target}ver1.0.txt`;
        if (baseIndex.allPathsNfc.has(normalizeNfc(outputName))) {
          blocked.push({ code: 'E_OUTPUT_COLLISION', message: `出力パス "${outputName}" が既存ファイルと衝突しています。`, target });
          continue;
        }
        const text = renderNormalEvents(converted, '\n', true);
        const outBytes = encodeUtf8(text, false);
        const sha = await sha256Hex(outBytes);
        planned.push({
          kind: 'normal',
          target,
          added: converted.length,
          isNew: true,
          oldPath: null,
          oldVersion: null,
          output: outputName,
          newVersion: '1.0',
          sha256: sha,
          bytes: outBytes,
        });
        continue;
      }

      // Existing normal log update
      let baseBytes;
      try {
        baseBytes = await readBaseEntry(latest.entry);
      } catch (e) {
        blocked.push({ code: e?.code || 'E_BASE_READ', message: `既存通常ログの読み込みに失敗しました: ${target}`, target });
        continue;
      }
      const parsed = parseNormalLog(baseBytes);
      if (!parsed.ok) {
        held.push({ code: parsed.code, message: parsed.message, target });
        continue;
      }

      const rf = reactionFormatOverride || parsed.detectedReactionFormat || 'separate';
      const converted = [];
      let convFailed = false;
      let hasReactionFallback = false;
      for (const msg of thread.messages) {
        const r = convertMessageForNormal(msg, { reactionFormat: rf, eol: parsed.eol });
        if (!r.ok) {
          blocked.push({ code: r.code, message: r.message, target });
          convFailed = true;
          break;
        }
        if (r.warnings.includes('W_REACTION_TIME_FALLBACK')) hasReactionFallback = true;
        converted.push(...r.events);
      }
      if (convFailed) continue;

      const boundary = findNormalBoundary(parsed.events, converted);
      if (!boundary.ok) {
        held.push({ code: boundary.code, message: boundary.message, target });
        continue;
      }

      if (historyIndex(parsed.events)(converted.slice(0, boundary.boundaryIndex + 1)) === 'conflict') {
        held.push({target, code:'E_HISTORY_CONFLICT', message:'追記境界以前の本文・反応・順序に矛盾があります。'});
        continue;
      }
      const newEvents = converted.slice(boundary.boundaryIndex + 1);
      if (newEvents.length === 0) {
        // No change: do NOT bump version!
        continue;
      }

      // Time reversal check against boundary event
      const boundaryEv = parsed.events[parsed.events.length - 1];
      let reversal = false;
      for (const ev of newEvents) {
        if (cmpDateTime(ev, boundaryEv) < 0) {
          held.push({
            code: 'E_TIME_REVERSAL',
            message: `${target}: 境界より過去の時刻イベントが後続に存在するため停止しました。`,
            target,
          });
          reversal = true;
          break;
        }
      }
      if (reversal) continue;

      // Seam gap >= 6 hours warning
      const bMs = parseJstToMs(boundaryEv.date, boundaryEv.time);
      const fMs = parseJstToMs(newEvents[0].date, newEvents[0].time);
      if (bMs !== null && fMs !== null && fMs - bMs >= SIX_HOURS_MS) {
        warnings.push({
          code: 'W_TIME_GAP_6H',
          message: `${target}: 境界の前後で6時間以上の間隔があります。欠落がないか確認してください。`,
          target,
        });
      }

      // 6-event duplicate window warning
      if (hasDuplicateSixWindow(parsed.events, newEvents)) {
        warnings.push({
          code: 'W_DUP_WINDOW_6',
          message: `${target}: 既存末尾と重複する6イベント連続窓が検出されました。`,
          target,
        });
      }

      if (hasReactionFallback && newEvents.some((ev) => SEPARATE_REACTION_BODY_RE.test(ev.body))) {
        warnings.push({
          code: 'W_REACTION_TIME_FALLBACK',
          message: `${target}: 反応時刻が不明なリアクションには対象メッセージ時刻を表示に利用しています。`,
          target,
        });
      }

      const bumped = bumpVersion(latest.major, latest.minor);
      const outputName = `${latest.dir}${latest.prefix}ver${bumped.versionStr}.txt`;
      if (baseIndex.allPathsNfc.has(normalizeNfc(outputName))) {
        blocked.push({
          code: 'E_OUTPUT_COLLISION',
          message: `出力パス "${outputName}" が既存ファイルと衝突しています。`,
          target,
        });
        continue;
      }

      const outText = appendNormalToRawText(parsed, newEvents);
      const outBytes = encodeUtf8(outText, parsed.hasBom);
      const roundTrip = parseNormalLog(outBytes);
      const expected = parsed.events.concat(newEvents);
      if (!roundTrip.ok || roundTrip.events.length !== expected.length ||
          roundTrip.events.some((event, i) => intKey(event) !== intKey(expected[i]))) {
        held.push({target, code:'E_NORMAL_VERIFY_FAILED', message:'追記前後の発言を正確に再現できません。'});
        continue;
      }
      const sha = await sha256Hex(outBytes);

      planned.push({
        kind: 'normal',
        target,
        added: newEvents.length,
        isNew: false,
        oldPath: latest.path,
        oldVersion: latest.versionStr,
        output: outputName,
        newVersion: bumped.versionStr,
        sha256: sha,
        bytes: outBytes,
      });
    }
  }

  // ---- INTEGRATED MODE PROCESSING ----
  if ((mode === 'integrated' || mode === 'both') && mapping.integrated) {
    const igCfg = mapping.integrated;
    const target = igCfg.target;
    const latest = baseIndex.latestByTarget.get(normalizeNfc(target));

    let igBlocked = false;

    // 1. Check ALL configured integrated sources are present
    const missingSources = [];
    for (let i = 0; i < igCfg.threads.length; i += 1) {
      const cfg = igCfg.threads[i];
      const key = `${normalizeNfc(cfg.account)}\0${normalizeNfc(cfg.folder)}`;
      if (!integratedAssignments.has(key)) {
        missingSources.push({ account: cfg.account, folder: cfg.folder, label: cfg.label });
      }
    }
    if (missingSources.length > 0) {
      blocked.push({
        code: 'E_INTEGRATED_SOURCE_MISSING',
        message: `完全統合に必要なソースが不足しています (${missingSources.length}件)。フォルダID変更時は手動確認が必要です。`,
        target,
      });
      // Hint possible folder ID change if unmapped thread exists in the same account
      for (const ms of missingSources) {
        if (unmapped.some((u) => normalizeNfc(u.account) === normalizeNfc(ms.account))) {
          warnings.push({
            code: 'W_POSSIBLE_FOLDER_CHANGE',
            message: `${target}: 同一アカウントに未登録スレッドがあります。フォルダID変更の可能性があります。`,
            target,
          });
          break;
        }
      }
      igBlocked = true;
    }

    // 2. Check each integrated thread is strictly 1-on-1 (excluding Meta AI)
    if (!igBlocked) {
      for (const cfg of igCfg.threads) {
        const key = `${normalizeNfc(cfg.account)}\0${normalizeNfc(cfg.folder)}`;
        const { thread } = integratedAssignments.get(key);
        const humanCount = countHumanParticipants(thread.participants);
        if (humanCount !== 2) {
          blocked.push({
            code: 'E_INTEGRATED_GROUP_THREAD',
            message: `完全統合ソースに1対1以外のスレッド (Meta AI除く参加者数: ${humanCount}) が含まれています。`,
            target,
            account: cfg.account,
            folder: cfg.folder,
          });
          igBlocked = true;
        }
      }
    }

    // 3. Load and strictly parse existing integrated log
    let parsedIg = null;
    if (!igBlocked) {
      if (!latest) {
        blocked.push({
          code: 'E_INTEGRATED_BASE_MISSING',
          message: `既存完全統合ログ "${target}" が見つかりません。`,
          target,
        });
        igBlocked = true;
      } else {
        try {
          const baseBytes = await readBaseEntry(latest.entry);
          parsedIg = parseIntegratedLog(baseBytes, igCfg.initial_label);
          if (!parsedIg.ok) {
            held.push({ code: parsedIg.code, message: parsedIg.message, target });
            igBlocked = true;
          }
        } catch (e) {
          blocked.push({ code: e?.code || 'E_BASE_READ', message: `既存完全統合ログの読み込みに失敗しました: ${target}`, target });
          igBlocked = true;
        }
      }
    }

    // 4. Convert all sources and reconcile
    if (!igBlocked && parsedIg) {
      const incomingAll = [];
      for (let i = 0; i < igCfg.threads.length; i += 1) {
        const cfg = igCfg.threads[i];
        const key = `${normalizeNfc(cfg.account)}\0${normalizeNfc(cfg.folder)}`;
        const { thread } = integratedAssignments.get(key);
        for (let mIdx = 0; mIdx < thread.messages.length; mIdx += 1) {
          const r = convertMessageForIntegrated(thread.messages[mIdx], {
            label: cfg.label,
            rename: cfg.rename,
            compactBlankLines: cfg.compact_blank_lines === true,
            eol: parsedIg.eol,
            sourceOrderIndex: i,
            localSeq: mIdx,
          });
          if (!r.ok) {
            blocked.push({ code: r.code, message: r.message, target });
            igBlocked = true;
            break;
          }
          incomingAll.push(r.event);
        }
        if (igBlocked) break;
      }

      if (!igBlocked) {
        const rec = reconcileIntegrated(parsedIg.events, incomingAll);
        if (!rec.ok) {
          held.push({ code: rec.code, message: rec.message, target });
        } else {
          for (const w of rec.warnings) warnings.push({ ...w, target });
          if (rec.addedCount > 0) {
            const bumped = bumpVersion(latest.major, latest.minor);
            const outputName = `${latest.dir}${latest.prefix}ver${bumped.versionStr}.txt`;
            if (baseIndex.allPathsNfc.has(normalizeNfc(outputName))) {
              blocked.push({
                code: 'E_OUTPUT_COLLISION',
                message: `出力パス "${outputName}" が既存ファイルと衝突しています。`,
                target,
              });
            } else {
              const outText = renderIntegratedEvents(rec.merged, {
                initialLabel: igCfg.initial_label,
                eol: parsedIg.eol,
                hasTrailingNewline: parsedIg.hasTrailingNewline,
                dateBeforeSwitch: parsedIg.dateBeforeSwitch,
                blankBeforeSwitch: parsedIg.blankBeforeSwitch,
              });
              const outBytes = encodeUtf8(outText, parsedIg.hasBom);

              // Strict re-parse verification!
              const verify = parseIntegratedLog(outBytes, igCfg.initial_label);
              if (!verify.ok || verify.events.length !== rec.merged.length ||
                  verify.events.some((ev,i) => intKey(ev) !== intKey(rec.merged[i]))) {
                blocked.push({
                  code: 'E_INTEGRATED_VERIFY_FAILED',
                  message: '生成された完全統合ログの再パース検証に失敗しました。',
                  target,
                });
              } else {
                // Verify per-label counts match
                const expectedCounts = new Map();
                const actualCounts = new Map();
                for (const ev of rec.merged) expectedCounts.set(ev.label, (expectedCounts.get(ev.label) || 0) + 1);
                for (const ev of verify.events) actualCounts.set(ev.label, (actualCounts.get(ev.label) || 0) + 1);
                let labelMismatch = expectedCounts.size !== actualCounts.size;
                for (const [lbl, cnt] of expectedCounts.entries()) {
                  if (actualCounts.get(lbl) !== cnt) labelMismatch = true;
                }
                if (labelMismatch) {
                  blocked.push({
                    code: 'E_INTEGRATED_VERIFY_FAILED',
                    message: '完全統合ログの再パース後にソースラベル別件数が一致しません。',
                    target,
                  });
                } else {
                  const sha = await sha256Hex(outBytes);
                  planned.push({
                    kind: 'integrated',
                    target,
                    added: rec.addedCount,
                    isNew: false,
                    oldPath: latest.path,
                    oldVersion: latest.versionStr,
                    output: outputName,
                    newVersion: bumped.versionStr,
                    sha256: sha,
                    bytes: outBytes,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // Check output path collision against reserved v2 metadata path
  const hasV2MappingInBase = baseEntries.some((e) => e.path === V2_MAPPING_ZIP_PATH);
  const retired = blocked.length || unmapped.length ? [] :
    await planRetirement(baseIndex, mapping, planned, readBaseEntry, blocked, held, warnings);
  if (held.length) {
    const excluded = new Set(held.map(h => normalizeNfc(h.target)));
    for (let i = planned.length - 1; i >= 0; i--) {
      if (excluded.has(normalizeNfc(planned[i].target))) planned.splice(i, 1);
    }
    for (const h of held) warnings.push({target:h.target, code:'W_HISTORY_HELD',
      message:`「${h.target}」を保留し全版を保持します。${h.message}`});
    if (!planned.length && !retired.length) blocked.push(...held);
  }
  const canSave = blocked.length === 0 && unmapped.length === 0;
  const noChanges = canSave && planned.length === 0 && !retired.length && !mappingChanged;

  return {
    toolVersion: TOOL_VERSION,
    mode,
    mappingSource,
    mappingChanged,
    hasV2MappingInBase,
    canSave,
    noChanges,
    needsWarningConfirm: warnings.length > 0,
    inventory,
    retired,
    held,
    planned,
    blocked,
    unmapped,
    ignored,
    warnings,
    oldMemberSha256,
  };
}

/**
 * Generate a JSON audit report.
 * By default (`includeDetails: false`), hides individual conversation names, folder IDs,
 * account IDs, titles, and NEVER includes message bodies, device paths, or emails.
 */
export function buildAuditReport(plan, { includeDetails = false } = {}) {
  const uniqueWarningCodes = [...new Set(plan.warnings.map((w) => w.code))].sort(compareStrings);
  const uniqueBlockedCodes = [...new Set(plan.blocked.map((b) => b.code))].sort(compareStrings);

  const report = {
    toolVersion: plan.toolVersion,
    mode: plan.mode,
    status: !plan.canSave
      ? 'blocked'
      : plan.noChanges
        ? 'no_changes'
        : 'ready',
    counts: {
      planned: plan.planned.length,
      totalAddedEvents: plan.planned.reduce((sum, p) => sum + p.added, 0),
      blocked: plan.blocked.length,
      unmapped: plan.unmapped.length,
      ignored: plan.ignored.length,
      warnings: plan.warnings.length,
      held: plan.held.length,
      retiredTxtMembers: plan.retired.length,
      oldTxtMembers: Object.keys(plan.oldMemberSha256).length,
    },
    errorCodes: uniqueBlockedCodes,
    warningCodes: uniqueWarningCodes,
    planned: plan.planned.map((p, idx) =>
      includeDetails
        ? {
            kind: p.kind,
            target: p.target,
            added: p.added,
            oldVersion: p.oldVersion,
            newVersion: p.newVersion,
            output: p.output,
            sha256: p.sha256,
          }
        : {
            index: idx,
            kind: p.kind,
            added: p.added,
            oldVersion: p.oldVersion,
            newVersion: p.newVersion,
            sha256: p.sha256,
          }
    ),
  };

  if (includeDetails) {
    report.inventory = plan.inventory;
    report.held = plan.held;
    report.blocked = plan.blocked.map((b) => ({
      code: b.code,
      target: b.target ?? null,
      account: b.account ?? null,
      folder: b.folder ?? null,
      message: b.message,
    }));
    report.unmapped = plan.unmapped.map((u) => ({
      code: u.code,
      account: u.account,
      folder: u.folder,
      participantCount: u.participantCount,
      messageCount: u.messageCount,
    }));
    report.ignored = plan.ignored;
    report.warnings = plan.warnings.map((w) => ({
      code: w.code,
      target: w.target ?? null,
      message: w.message,
    }));
    report.oldMemberSha256 = plan.oldMemberSha256;
  }

  return report;
}
