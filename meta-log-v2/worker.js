// worker.js — Web Worker handling ZIP reading, Meta parsing, dry-run analysis, SHA-256 verification, and ZIP generation.
// Performs zero network requests and never logs conversation content or raw exceptions.

import { openZip } from './zip-reader.js';
import { decodeUtf8Strict } from './encoding.js';
import {
  V2_MAPPING_ZIP_PATH,
  LEGACY_ROOT_MAPPING_PATH,
  resolveMappingSources,
} from './mapping.js';
import { matchMetaMessagePath, assembleMetaThreads } from './meta-parser.js';
import { analyzeAndPlan, buildAuditReport } from './engine.js';
import { buildAndVerifyUpdatedZip } from './archive-builder.js';

let sessionState = null;

function clearSession() {
  sessionState = null;
}

function sendProgress(message) {
  self.postMessage({ type: 'progress', message });
}

function sanitizeErrorCode(err) {
  if (err && typeof err.code === 'string' && /^[EWU]_[A-Z0-9_]+$/.test(err.code)) {
    return { code: err.code, message: typeof err.message === 'string' ? err.message : err.code };
  }
  return { code: 'E_UNEXPECTED', message: '予期しない処理エラーが発生しました。' };
}

function makePlanSummary(plan) {
  return {
    toolVersion: plan.toolVersion,
    mode: plan.mode,
    mappingSource: plan.mappingSource,
    mappingChanged: plan.mappingChanged,
    hasV2MappingInBase: plan.hasV2MappingInBase,
    canSave: plan.canSave,
    noChanges: plan.noChanges,
    needsWarningConfirm: plan.needsWarningConfirm,
    inventory: plan.inventory,
    retired: plan.retired,
    heldCount: plan.held.length,
    planned: plan.planned.map((p) => ({
      kind: p.kind,
      target: p.target,
      added: p.added,
      isNew: p.isNew,
      oldPath: p.oldPath,
      oldVersion: p.oldVersion,
      output: p.output,
      newVersion: p.newVersion,
      sha256: p.sha256,
    })),
    blocked: plan.blocked,
    unmapped: plan.unmapped,
    ignored: plan.ignored,
    warnings: plan.warnings,
    oldMemberSha256: plan.oldMemberSha256,
    shareableReport: buildAuditReport(plan, { includeDetails: false }),
    detailedReport: buildAuditReport(plan, { includeDetails: true }),
  };
}

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'cancel' || msg.type === 'reset') {
    clearSession();
    self.postMessage({ type: 'cleared' });
    return;
  }

  if (msg.type === 'analyze') {
    clearSession();
    try {
      const { baseFile, sourceItems, mappingFile, overrideMappingJson, mode, allowNewLog } = msg;
      if (!baseFile) {
        self.postMessage({
          type: 'error',
          code: 'E_BASE_REQUIRED',
          message: '既存ログZIPを選択してください。',
        });
        return;
      }

      sendProgress('既存ログZIPの目次を検査しています…');
      const baseZip = await openZip(baseFile);
      let remaining = baseZip.limits.maxTotalReadBytes;
      function reserve(size) {
        if (size > remaining) throw Object.assign(new Error('読み込み累計が256MiBを超えます。'), { code: 'E_ZIP_TOTAL_LIMIT' });
        remaining -= size;
      }
      let mappingText = null;
      if (mappingFile) {
        if (mappingFile.size > baseZip.limits.maxSingleEntryBytes) {
          self.postMessage({ type: 'error', code: 'E_MAPPING_LIMIT', message: '対応表は32MiB以内にしてください。' });
          return;
        }
        reserve(mappingFile.size);
        mappingText = new TextDecoder('utf-8', { fatal: true }).decode(await mappingFile.arrayBuffer());
      }
      for (const entry of baseZip.entries) {
        if (/\.txt$/i.test(entry.path) || [V2_MAPPING_ZIP_PATH, LEGACY_ROOT_MAPPING_PATH].includes(entry.path)) {
          reserve(entry.uncompressedSize);
        }
      }

      // Extract embedded v2 mapping or inspect legacy root mapping (without executing anything)
      let embeddedV2Text = null;
      let embeddedLegacyText = null;
      const v2Entry = baseZip.entries.find((e) => e.path === V2_MAPPING_ZIP_PATH && !e.isDirectory);
      if (v2Entry) {
        const b = await baseZip.readEntryBytes(v2Entry, { trackTotalBudget: false });
        const d = decodeUtf8Strict(b);
        if (!d.ok) {
          self.postMessage({ type: 'error', code: 'E_MAPPING_ENCODING', message: '同梱mappingがUTF-8で読めません。' });
          return;
        }
        embeddedV2Text = d.text;
      }
      const legacyEntry = baseZip.entries.find((e) => e.path === LEGACY_ROOT_MAPPING_PATH && !e.isDirectory);
      if (legacyEntry) {
        const b = await baseZip.readEntryBytes(legacyEntry, { trackTotalBudget: false });
        const d = decodeUtf8Strict(b);
        if (d.ok) embeddedLegacyText = d.text;
      }

      const effectiveExternalText =
        typeof overrideMappingJson === 'string' && overrideMappingJson.trim().length > 0
          ? overrideMappingJson
          : mappingText;

      const resolved = resolveMappingSources({
        externalMappingText: effectiveExternalText,
        embeddedV2Text,
        embeddedLegacyText,
      });

      if (!resolved.ok) {
        self.postMessage({
          type: 'error',
          code: resolved.code,
          message: resolved.message,
        });
        return;
      }

      sendProgress('エクスポート入力を走査しています…');
      const rawPages = [];
      const initialErrors = [];
      const initialWarnings = [];

      // Keep track of shared cumulative budget across all source JSON reads (256 MiB)


      for (const item of sourceItems || []) {
        const account = typeof item.account === 'string' ? item.account.trim() : '';
        if (!account) {
          initialErrors.push({
            code: 'E_ACCOUNT_REQUIRED',
            message: 'すべてのソース入力にアカウントIDを明示指定してください。',
          });
          continue;
        }

        if (item.kind === 'zip') {
          const z = await openZip(item.file, {
            maxTotalReadBytes: remaining,
          });
          const matched = [];
          for (const entry of z.entries) {
            if (entry.isDirectory) continue;
            const meta = matchMetaMessagePath(entry.path);
            if (!meta) continue;
            matched.push({ entry, meta });
          }
          if (matched.length === 0) {
            initialWarnings.push({
              code: 'W_NO_META_JSON_IN_ZIP',
              message: '対象ZIP内に message_N.json が見つかりませんでした。',
              account,
            });
          }
          for (const { entry, meta } of matched) {
            rawPages.push({
              account,
              folder: meta.folder,
              dirPath: meta.dirPath,
              page: meta.page,
              sourceLabel: `${account}:${meta.path}`,
              readBytes: async () => {
                reserve(entry.uncompressedSize);
                return z.readEntryBytes(entry);
              },
            });
          }
        } else if (item.kind === 'json') {
          const folder = typeof item.folder === 'string' ? item.folder.trim() : '';
          const page = Number(item.page);
          if (!folder || !Number.isInteger(page) || page < 1) {
            initialErrors.push({
              code: 'E_INDIVIDUAL_JSON_META',
              message: '個別JSONにはアカウント・スレッド識別・ページ番号(1以上)の明示指定が必要です。',
              account,
            });
            continue;
          }
          rawPages.push({
            account,
            folder,
            dirPath: `individual/${folder}`,
            page,
            sourceLabel: `${account}:individual/${folder}/message_${page}.json`,
            readBytes: async () => {
              if (item.file.size > 32 * 1024 * 1024) {
                const err = new Error('JSON単体サイズが上限(32MiB)を超えています。');
                err.code = 'E_ZIP_ENTRY_LIMIT';
                throw err;
              }
              reserve(item.file.size);
              const buf = await item.file.arrayBuffer();
              return new Uint8Array(buf);
            },
          });
        }
      }

      sendProgress('スレッドを検証・整形しています…');
      const assembled = await assembleMetaThreads(rawPages);
      const allInitialErrors = [...initialErrors, ...(assembled.errors || [])];
      const allInitialWarnings = [...initialWarnings, ...(assembled.warnings || [])];

      sendProgress('既存ログと照合しています…');
      const plan = await analyzeAndPlan({
        threads: assembled.threads || [],
        baseEntries: baseZip.entries,
        // All base TXT sizes were reserved once above. Rechecks read the same immutable File.
        readBaseEntry: (entry) => baseZip.readEntryBytes(entry, { trackTotalBudget: false }),
        mapping: resolved.mapping,
        mode,
        allowNewLog: Boolean(allowNewLog),
        mappingChanged: resolved.changed || Boolean(overrideMappingJson),
        mappingSource: resolved.source,
        initialWarnings: allInitialWarnings,
        initialErrors: allInitialErrors,
      });

      sessionState = {
        baseZip,
        plan,
        effectiveMapping: resolved.mapping,
      };

      self.postMessage({
        type: 'analyzed',
        summary: makePlanSummary(plan),
        effectiveMappingJson: JSON.stringify(resolved.mapping, null, 2),
      });
    } catch (err) {
      clearSession();
      const s = sanitizeErrorCode(err);
      self.postMessage({ type: 'error', code: s.code, message: s.message });
    }
    return;
  }

  if (msg.type === 'buildZip') {
    if (!sessionState) {
      self.postMessage({
        type: 'error',
        code: 'E_NO_SESSION',
        message: '有効な照合結果がありません。先に「調査・照合」を実行してください。',
      });
      return;
    }
    try {
      const { warningsConfirmed, mappingUpdateConfirmed } = msg;
      const { baseZip, plan, effectiveMapping } = sessionState;

      if (plan.needsWarningConfirm && !warningsConfirmed) {
        self.postMessage({
          type: 'error',
          code: 'E_WARNINGS_UNCONFIRMED',
          message: '警告を確認してチェックを入れてから保存してください。',
        });
        return;
      }

      sendProgress('更新ZIPを生成・SHA-256検証しています…');
      const result = await buildAndVerifyUpdatedZip({
        baseZip,
        plan,
        effectiveMapping,
        allowMappingUpdate: Boolean(mappingUpdateConfirmed),
      });

      // Transfer buffer zero-copy and clear session references immediately
      const transferBuf = result.zipBytes.buffer;
      const byteLength = result.zipBytes.byteLength;
      clearSession();

      self.postMessage(
        {
          type: 'zipReady',
          zipBuffer: transferBuf,
          byteLength,
          verifiedOldCount: result.verifiedOldCount,
          verifiedNewCount: result.verifiedNewCount,
          memberSha256: result.memberSha256,
        },
        [transferBuf]
      );
    } catch (err) {
      const s = sanitizeErrorCode(err);
      self.postMessage({ type: 'error', code: s.code, message: s.message });
    }
  }
});
