// archive-builder.js — Pure builder that constructs updated_logs_v2.zip preserving every untouched
// base member byte-identically, adding only new versioned TXT outputs and (when confirmed) __converter_v2/mapping.json.
// Verifies SHA-256 of each retained TXT member and new output inside the generated ZIP.

import { normalizeNfc } from './safe-path.js';
import { encodeUtf8, sha256Hex } from './encoding.js';
import { V2_MAPPING_ZIP_PATH, serializeMapping } from './mapping.js';
import { openZip, makeZipError } from './zip-reader.js';
import { buildZip } from './zip-writer.js';

/**
 * Assemble and SHA-256 verify the updated ZIP archive.
 * Refuses to build if ANY blocked/unmapped item remains.
 *
 * Returns { zipBytes, verifiedOldCount, verifiedNewCount, memberSha256 }.
 */
export async function buildAndVerifyUpdatedZip({
  baseZip,
  plan,
  effectiveMapping,
  allowMappingUpdate = false,
}) {
  if (!plan || !plan.canSave || plan.blocked.length > 0 || plan.unmapped.length > 0) {
    throw makeZipError('E_SAVE_REFUSED_BLOCKED', '未解決の保留または未登録スレッドがあるため保存できません。');
  }
  if (plan.noChanges) {
    throw makeZipError('E_NO_CHANGES', '変更がないため新しいZIPは生成しません。元ZIPを維持してください。');
  }

  const updateV2Mapping = Boolean(plan.mappingChanged);
  if (updateV2Mapping && plan.hasV2MappingInBase && !allowMappingUpdate) {
    throw makeZipError('E_MAPPING_UPDATE_UNCONFIRMED', '既存の __converter_v2/mapping.json を更新するには明示確認が必要です。');
  }

  const plannedPathsNfc = new Set(plan.planned.map((p) => normalizeNfc(p.output)));
  const retired = new Set(plan.retired);
  let remaining = baseZip.limits.maxTotalReadBytes;
  for (const entry of baseZip.entries) {
    if (retired.has(entry.path)) continue;
    remaining -= entry.compressedSize;
    if (remaining < 0) throw makeZipError('E_ZIP_TOTAL_LIMIT', '既存ZIPのコピー対象が256MiBを超えます。');
  }
  const outItems = [];
  const expectedOldSha = new Map();

  // Copy all entries except verified, superseded conversation versions.
  for (const entry of baseZip.entries) {
    if (retired.has(entry.path)) continue;
    if (entry.isDirectory) {
      outItems.push({ path: entry.path, data: new Uint8Array(0), modTime: entry.modTime, modDate: entry.modDate });
      continue;
    }

    // Never silently overwrite an existing file with a planned TXT output
    if (plannedPathsNfc.has(normalizeNfc(entry.path))) {
      throw makeZipError('E_OUTPUT_COLLISION', `出力パス "${entry.path}" が既存ファイルと衝突しています。`);
    }

    // Reserved metadata replacement ONLY when explicitly updating v2 mapping
    if (entry.path === V2_MAPPING_ZIP_PATH && updateV2Mapping) {
      continue;
    }

    // Raw passthrough keeps untouched compressed/stored bytes identical and avoids inflating huge binary members
    const rawCompressed = await baseZip.readEntryCompressedBytes(entry, {
      maxBytes: baseZip.limits.maxTotalReadBytes,
    });
    outItems.push({
      path: entry.path,
      rawData: rawCompressed,
      method: entry.method,
      crc32: entry.crc32,
      uncompressedSize: entry.uncompressedSize,
      modTime: entry.modTime,
      modDate: entry.modDate,
    });

    if (Object.prototype.hasOwnProperty.call(plan.oldMemberSha256, entry.path)) {
      expectedOldSha.set(entry.path, plan.oldMemberSha256[entry.path]);
    }
  }

  // 2. Add new versioned TXT outputs
  const expectedNewSha = new Map();
  for (const p of plan.planned) {
    outItems.push({ path: p.output, data: p.bytes });
    expectedNewSha.set(p.output, p.sha256);
  }

  // 3. Add / replace __converter_v2/mapping.json when applicable
  let mappingBytes = null;
  if (effectiveMapping && (updateV2Mapping || !plan.hasV2MappingInBase)) {
    if (plan.hasV2MappingInBase && !allowMappingUpdate) {
      throw makeZipError('E_MAPPING_UPDATE_UNCONFIRMED', '既存の __converter_v2/mapping.json を更新するには明示確認が必要です。');
    }
    mappingBytes = encodeUtf8(serializeMapping(effectiveMapping), false);
    outItems.push({ path: V2_MAPPING_ZIP_PATH, data: mappingBytes });
  }

  const zipBytes = buildZip(outItems);

  // 4. Re-open generated ZIP and verify SHA-256 of ALL old tracked members + ALL new TXT outputs!
  const verifyZip = await openZip(zipBytes);
  const memberSha256 = {};
  let verifiedOldCount = 0;
  let verifiedNewCount = 0;

  const verifyMap = new Map(verifyZip.entries.map((e) => [e.path, e]));

  if (verifyMap.size !== outItems.length || outItems.some(item => !verifyMap.has(item.path)) ||
      plan.retired.some(path => verifyMap.has(path))) {
    throw makeZipError('E_VERIFY_MEMBERS', '保存対象と出力ZIPのファイル一覧が一致しません。');
  }

  for (const [oldPath, expectedHash] of expectedOldSha.entries()) {
    const ve = verifyMap.get(oldPath);
    if (!ve) {
      throw makeZipError('E_VERIFY_MISSING_OLD', `検証エラー: 元メンバーが欠落しています (${oldPath})。`);
    }
    const bytes = await verifyZip.readEntryBytes(ve, { trackTotalBudget: false });
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      throw makeZipError('E_VERIFY_OLD_HASH', `検証エラー: 元メンバーのハッシュが変化しました (${oldPath})。`);
    }
    memberSha256[oldPath] = actualHash;
    verifiedOldCount += 1;
  }

  for (const [newPath, expectedHash] of expectedNewSha.entries()) {
    const ve = verifyMap.get(newPath);
    if (!ve) {
      throw makeZipError('E_VERIFY_MISSING_NEW', `検証エラー: 新出力メンバーが欠落しています (${newPath})。`);
    }
    const bytes = await verifyZip.readEntryBytes(ve, { trackTotalBudget: false });
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      throw makeZipError('E_VERIFY_NEW_HASH', `検証エラー: 新出力メンバーのハッシュが一致しません (${newPath})。`);
    }
    memberSha256[newPath] = actualHash;
    verifiedNewCount += 1;
  }

  if (mappingBytes) {
    const ve = verifyMap.get(V2_MAPPING_ZIP_PATH);
    if (!ve) {
      throw makeZipError('E_VERIFY_MISSING_MAPPING', '検証エラー: __converter_v2/mapping.json が欠落しています。');
    }
    const expectedMapHash = await sha256Hex(mappingBytes);
    const actualMapBytes = await verifyZip.readEntryBytes(ve, { trackTotalBudget: false });
    const actualMapHash = await sha256Hex(actualMapBytes);
    if (actualMapHash !== expectedMapHash) {
      throw makeZipError('E_VERIFY_MAPPING_HASH', '検証エラー: 同梱mappingのハッシュが一致しません。');
    }
    memberSha256[V2_MAPPING_ZIP_PATH] = actualMapHash;
  }

  return { zipBytes, verifiedOldCount, verifiedNewCount, memberSha256 };
}
