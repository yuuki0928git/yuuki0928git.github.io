// mapping.js — Strict mapping validation for schema_version "reconstructed-1.0".
// Rejects legacy schema 1 and old JavaScript schemaVersion 2 without auto-converting.
// Preserves unknown extra fields without dropping them.

import { normalizeNfc, validateIdentifier } from './safe-path.js';

export const SUPPORTED_SCHEMA_VERSION = 'reconstructed-1.0';
export const V2_MAPPING_ZIP_PATH = '__converter_v2/mapping.json';
export const LEGACY_ROOT_MAPPING_PATH = 'mapping.json';
export const LEGACY_PYTHON_PREFIX = '__converter/';

function err(code, message) {
  return { ok: false, code, message };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Parse and strictly validate a mapping JSON string or object.
 * Returns { ok: true, mapping, rawJson } or { ok: false, code, message }.
 */
export function parseAndValidateMapping(input) {
  let obj;
  let rawJson = null;

  if (typeof input === 'string') {
    rawJson = input;
    try {
      obj = JSON.parse(input);
    } catch {
      return err('E_MAPPING_JSON', 'mapping JSONの構文が不正です。');
    }
  } else if (isPlainObject(input)) {
    obj = input;
  } else {
    return err('E_MAPPING_JSON', 'mappingはJSONオブジェクトである必要があります。');
  }

  if (!isPlainObject(obj)) {
    return err('E_MAPPING_JSON', 'mappingのルートはJSONオブジェクトである必要があります。');
  }

  // Detect legacy schemas explicitly — NEVER auto-convert!
  if (obj.schemaVersion === 2 || obj.schemaVersion === 1) {
    return err(
      'E_MAPPING_SCHEMA_LEGACY_JS',
      `旧JavaScript版の設定形式 (schemaVersion: ${obj.schemaVersion}) です。自動変換しません。reconstructed-1.0 形式のmappingを用意してください。`
    );
  }
  if (obj.schema_version === 1 || obj.schema_version === '1' || obj.schema_version === '1.0') {
    return err(
      'E_MAPPING_SCHEMA_V1',
      '旧Python版のschema 1設定です。自動変換しません。reconstructed-1.0 形式のmappingを用意してください。'
    );
  }
  if (obj.schema_version !== SUPPORTED_SCHEMA_VERSION) {
    return err(
      'E_MAPPING_SCHEMA_UNKNOWN',
      `未対応のmappingスキーマです (期待値: "${SUPPORTED_SCHEMA_VERSION}")。`
    );
  }

  // Validate normal rules
  const normal = obj.normal ?? [];
  if (!Array.isArray(normal)) {
    return err('E_MAPPING_NORMAL', 'normal は配列である必要があります。');
  }
  const seenNormalTargets = new Set();
  for (let i = 0; i < normal.length; i += 1) {
    const rule = normal[i];
    if (!isPlainObject(rule)) {
      return err('E_MAPPING_NORMAL', `normal[${i}] はオブジェクトである必要があります。`);
    }
    const targetCheck = validateIdentifier(rule.target);
    if (!targetCheck.ok) {
      return err('E_MAPPING_NORMAL', `normal[${i}].target が不正です。`);
    }
    if (seenNormalTargets.has(targetCheck.value)) {
      return err('E_MAPPING_NORMAL_DUPLICATE', `normal の target "${targetCheck.value}" が重複しています。`);
    }
    seenNormalTargets.add(targetCheck.value);

    if (!Array.isArray(rule.participants) || rule.participants.length === 0) {
      return err('E_MAPPING_NORMAL', `normal[${i}].participants は非空配列である必要があります。`);
    }
    for (const pSet of rule.participants) {
      if (!Array.isArray(pSet) || pSet.length === 0 || pSet.some((n) => typeof n !== 'string' || !n.trim())) {
        return err('E_MAPPING_NORMAL', `normal[${i}].participants の要素は非空文字列配列である必要があります。`);
      }
    }
    if (rule.account !== undefined && rule.account !== null && rule.account !== '') {
      if (!validateIdentifier(rule.account).ok) {
        return err('E_MAPPING_NORMAL', `normal[${i}].account が不正です。`);
      }
    }
    if (rule.title !== undefined && rule.title !== null && typeof rule.title !== 'string') {
      return err('E_MAPPING_NORMAL', `normal[${i}].title は文字列である必要があります。`);
    }
    if (rule.reaction_format !== undefined && rule.reaction_format !== 'inline' && rule.reaction_format !== 'separate') {
      return err('E_MAPPING_NORMAL', `normal[${i}].reaction_format は "inline" または "separate" である必要があります。`);
    }
  }

  // Validate thread_overrides
  const overrides = obj.thread_overrides ?? [];
  if (!Array.isArray(overrides)) {
    return err('E_MAPPING_OVERRIDES', 'thread_overrides は配列である必要があります。');
  }
  const seenOverrideKey = new Set();
  for (let i = 0; i < overrides.length; i += 1) {
    const ov = overrides[i];
    if (!isPlainObject(ov)) {
      return err('E_MAPPING_OVERRIDES', `thread_overrides[${i}] はオブジェクトである必要があります。`);
    }
    const acc = validateIdentifier(ov.account);
    const fld = validateIdentifier(ov.folder);
    const tgt = validateIdentifier(ov.target);
    if (!acc.ok || !fld.ok || !tgt.ok) {
      return err('E_MAPPING_OVERRIDES', `thread_overrides[${i}] の account/folder/target が不正です。`);
    }
    const key = `${normalizeNfc(acc.value)}\0${normalizeNfc(fld.value)}`;
    if (seenOverrideKey.has(key)) {
      return err('E_MAPPING_OVERRIDE_CONFLICT', 'thread_overrides に重複したアカウント/フォルダがあります。');
    }
    seenOverrideKey.add(key);
    if (ov.reaction_format !== undefined && ov.reaction_format !== 'inline' && ov.reaction_format !== 'separate') {
      return err('E_MAPPING_OVERRIDES', `thread_overrides[${i}].reaction_format が不正です。`);
    }
  }

  // Validate ignored_threads
  const ignored = obj.ignored_threads ?? [];
  if (!Array.isArray(ignored)) {
    return err('E_MAPPING_IGNORED', 'ignored_threads は配列である必要があります。');
  }
  for (let i = 0; i < ignored.length; i += 1) {
    const ig = ignored[i];
    if (!isPlainObject(ig)) {
      return err('E_MAPPING_IGNORED', `ignored_threads[${i}] はオブジェクトである必要があります。`);
    }
    if (!validateIdentifier(ig.account).ok || !validateIdentifier(ig.folder).ok) {
      return err('E_MAPPING_IGNORED', `ignored_threads[${i}] の account/folder が不正です。`);
    }
  }

  // Validate integrated
  let integrated = null;
  if (obj.integrated !== undefined && obj.integrated !== null) {
    const ig = obj.integrated;
    if (!isPlainObject(ig)) {
      return err('E_MAPPING_INTEGRATED', 'integrated はオブジェクトである必要があります。');
    }
    const tgt = validateIdentifier(ig.target);
    if (!tgt.ok) {
      return err('E_MAPPING_INTEGRATED', 'integrated.target が不正です。');
    }
    if (typeof ig.initial_label !== 'string' || !ig.initial_label.trim()) {
      return err('E_MAPPING_INTEGRATED', 'integrated.initial_label が不正です。');
    }
    if (!Array.isArray(ig.threads) || ig.threads.length === 0) {
      return err('E_MAPPING_INTEGRATED', 'integrated.threads は非空配列である必要があります。');
    }

    const seenLabels = new Set();
    const seenSources = new Set();
    for (let i = 0; i < ig.threads.length; i += 1) {
      const th = ig.threads[i];
      if (!isPlainObject(th)) {
        return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}] はオブジェクトである必要があります。`);
      }
      const acc = validateIdentifier(th.account);
      const fld = validateIdentifier(th.folder);
      if (!acc.ok || !fld.ok) {
        return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}] の account/folder が不正です。`);
      }
      if (typeof th.label !== 'string' || !th.label.trim()) {
        return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}].label が不正です。`);
      }
      const labelNfc = normalizeNfc(th.label.trim());
      if (seenLabels.has(labelNfc)) {
        return err('E_INTEGRATED_LABEL_CONFLICT', 'integrated.threads 内でラベルが重複しています。');
      }
      seenLabels.add(labelNfc);

      const srcKey = `${normalizeNfc(acc.value)}\0${normalizeNfc(fld.value)}`;
      if (seenSources.has(srcKey)) {
        return err('E_INTEGRATED_SOURCE_CONFLICT', 'integrated.threads 内で同じアカウント/フォルダが重複しています。');
      }
      seenSources.add(srcKey);

      if (th.rename !== undefined && !isPlainObject(th.rename)) {
        return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}].rename はオブジェクトである必要があります。`);
      }
      if (th.rename) {
        for (const [k, v] of Object.entries(th.rename)) {
          if (typeof k !== 'string' || typeof v !== 'string') {
            return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}].rename の値は文字列である必要があります。`);
          }
        }
      }
      if (th.normal_target !== undefined && th.normal_target !== null && th.normal_target !== '') {
        if (!validateIdentifier(th.normal_target).ok) {
          return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}].normal_target が不正です。`);
        }
      }
      if (th.compact_blank_lines !== undefined && typeof th.compact_blank_lines !== 'boolean') {
        return err('E_MAPPING_INTEGRATED', `integrated.threads[${i}].compact_blank_lines は真偽値である必要があります。`);
      }
    }

    if (!seenLabels.has(normalizeNfc(ig.initial_label.trim()))) {
      return err('E_INTEGRATED_INITIAL_LABEL_MISMATCH', 'integrated.initial_label が threads 内のどのラベルとも一致しません。');
    }

    integrated = ig;
  }

  // Deep clone preserving all unknown extra fields verbatim
  const cloned = JSON.parse(JSON.stringify(obj));
  return { ok: true, mapping: cloned, rawJson: rawJson ?? JSON.stringify(cloned, null, 2) };
}

/**
 * Check compatibility / conflict between an external mapping and an embedded v2 mapping.
 * Returns { ok: true, effectiveMapping, source, changed } or { ok: false, code, message }.
 */
export function resolveMappingSources({ externalMappingText, embeddedV2Text, embeddedLegacyText }) {
  const hasExternal = typeof externalMappingText === 'string' && externalMappingText.trim().length > 0;
  const hasEmbeddedV2 = typeof embeddedV2Text === 'string' && embeddedV2Text.trim().length > 0;
  const hasLegacyRoot = typeof embeddedLegacyText === 'string' && embeddedLegacyText.trim().length > 0;

  if (hasExternal && hasEmbeddedV2) {
    const ext = parseAndValidateMapping(externalMappingText);
    if (!ext.ok) return ext;
    const emb = parseAndValidateMapping(embeddedV2Text);
    if (!emb.ok) return emb;

    const extCanon = JSON.stringify(ext.mapping);
    const embCanon = JSON.stringify(emb.mapping);
    if (extCanon !== embCanon) {
      return {
        ok: false,
        code: 'E_MAPPING_CONFLICT',
        message: '外部指定のmappingと既存ZIP内の __converter_v2/mapping.json の内容が異なります。一致確認または片方のみの指定が必要です。',
      };
    }
    return { ok: true, mapping: ext.mapping, source: 'matched-both', changed: false };
  }

  if (hasExternal) {
    const ext = parseAndValidateMapping(externalMappingText);
    if (!ext.ok) return ext;
    return { ok: true, mapping: ext.mapping, source: 'external', changed: true };
  }

  if (hasEmbeddedV2) {
    const emb = parseAndValidateMapping(embeddedV2Text);
    if (!emb.ok) return emb;
    return { ok: true, mapping: emb.mapping, source: 'embedded-v2', changed: false };
  }

  if (hasLegacyRoot) {
    const leg = parseAndValidateMapping(embeddedLegacyText);
    if (!leg.ok) {
      return {
        ok: false,
        code: 'E_MAPPING_LEGACY_IN_ZIP',
        message: `既存ZIPのルートにある mapping.json はv2非対応です (${leg.code})。元ファイルは保持されますが、reconstructed-1.0 形式のmappingを明示指定してください。`,
      };
    }
    return { ok: true, mapping: leg.mapping, source: 'embedded-root-reconstructed', changed: true };
  }

  return err('E_MAPPING_REQUIRED', 'mapping.json が指定されていません。');
}

/**
 * Serialize mapping preserving all fields (including unknown extra keys).
 */
export function serializeMapping(mapping) {
  return JSON.stringify(mapping, null, 2) + '\n';
}

/**
 * Apply explicit user override or ignore choice to a cloned mapping.
 */
export function addUserOverrideOrIgnore(mapping, action) {
  const next = JSON.parse(JSON.stringify(mapping));
  if (!Array.isArray(next.thread_overrides)) next.thread_overrides = [];
  if (!Array.isArray(next.ignored_threads)) next.ignored_threads = [];

  const accNfc = normalizeNfc(action.account);
  const fldNfc = normalizeNfc(action.folder);

  next.thread_overrides = next.thread_overrides.filter(
    (o) => !(normalizeNfc(o.account) === accNfc && normalizeNfc(o.folder) === fldNfc)
  );
  next.ignored_threads = next.ignored_threads.filter(
    (o) => !(normalizeNfc(o.account) === accNfc && normalizeNfc(o.folder) === fldNfc)
  );

  if (action.type === 'override' && action.target) {
    next.thread_overrides.push({
      account: action.account,
      folder: action.folder,
      target: action.target,
    });
  } else if (action.type === 'ignore') {
    next.ignored_threads.push({
      account: action.account,
      folder: action.folder,
      reason: action.reason ?? 'user_excluded',
    });
  }
  return next;
}
