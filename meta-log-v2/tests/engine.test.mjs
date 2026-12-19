import { webcrypto } from 'node:crypto';
if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildZip } from '../zip-writer.js';
import { openZip } from '../zip-reader.js';
import { encodeUtf8, decodeUtf8Strict, repairMetaMojibake, sha256Hex } from '../encoding.js';
import { parseAndValidateMapping, resolveMappingSources, V2_MAPPING_ZIP_PATH } from '../mapping.js';
import { matchMetaMessagePath, assembleMetaThreads } from '../meta-parser.js';
import { analyzeAndPlan, buildAuditReport, bumpVersion, formatJst } from '../engine.js';
import { buildAndVerifyUpdatedZip } from '../archive-builder.js';

const enc = (s) => encodeUtf8(s, false);

// Helper: encode UTF-8 text wrongly as Latin-1 string (Meta mojibake)
function toMetaMojibake(utf8Str) {
  const bytes = new TextEncoder().encode(utf8Str);
  let out = '';
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}

function makeSyntheticMapping() {
  return {
    schema_version: 'reconstructed-1.0',
    normal: [
      { target: 'sample', participants: [['合成A', '合成B']], account: 'account-A' },
    ],
    thread_overrides: [],
    ignored_threads: [],
    integrated: {
      target: 'full',
      initial_label: 'IG(A)',
      threads: [
        { account: 'account-A', folder: 'synthetic_a', label: 'IG(A)', rename: {}, normal_target: 'sample' },
        { account: 'account-B', folder: 'synthetic_b', label: 'IG(B)', rename: { '合成別名': '合成B' } },
      ],
    },
    extra_unknown_meta: { preserve_me: true },
  };
}

function jstMs(y, mo, da, hh, mi, ss, ms = 0) {
  return Date.UTC(y, mo - 1, da, hh, mi, ss, ms) - 9 * 3600 * 1000;
}

async function makeZipFromMap(filesObj) {
  const items = Object.entries(filesObj).map(([path, val]) => ({
    path,
    data: val instanceof Uint8Array ? val : enc(typeof val === 'string' ? val : JSON.stringify(val)),
  }));
  return buildZip(items);
}

async function buildSyntheticBaseScenario() {
  const sampleBase =
    '2026.12.18\n' +
    '23:55:00 合成A: おやすみ\n' +
    '23:59:59 合成B: また明日\n';

  const fullBase =
    '2026.12.18\n' +
    '23:55:00 合成A: おやすみ\n' +
    '――アカウント切替: IG(A) → IG(B)――\n' +
    '23:59:59 合成B: 別アカ挨拶\n';

  const untouched = 'そのまま保持するファイル\n';

  const baseZipBytes = await makeZipFromMap({
    'samplever1.9.txt': sampleBase,
    'fullver1.0.txt': fullBase,
    'unchanged/untouchedver1.0.txt': untouched,
  });

  const accAJson = {
    title: '合成B',
    participants: [{ name: '合成A' }, { name: '合成B' }],
    messages: [
      { timestamp_ms: jstMs(2026, 12, 18, 23, 55, 0), sender_name: '合成A', content: 'おやすみ' },
      { timestamp_ms: jstMs(2026, 12, 18, 23, 59, 59), sender_name: '合成B', content: 'また明日' },
      {
        timestamp_ms: jstMs(2026, 12, 19, 0, 0, 5),
        sender_name: '合成A',
        content: '日付またぎ！',
        reactions: [{ reaction: '👍', actor: '合成B' }],
      },
      { timestamp_ms: jstMs(2026, 12, 19, 0, 1, 0), sender_name: '合成B', photos: [{ uri: 'dummy.jpg' }] },
    ],
  };

  const accBJson = {
    title: '合成別名',
    participants: [{ name: '合成A' }, { name: '合成別名' }],
    messages: [
      { timestamp_ms: jstMs(2026, 12, 18, 23, 59, 59), sender_name: '合成別名', content: '別アカ挨拶' },
      { timestamp_ms: jstMs(2026, 12, 19, 0, 2, 0), sender_name: '合成別名', content: 'Bから新着' },
    ],
  };

  const rawPages = [
    {
      account: 'account-A',
      folder: 'synthetic_a',
      dirPath: 'your_instagram_activity/messages/inbox/synthetic_a',
      page: 1,
      readBytes: async () => enc(JSON.stringify(accAJson)),
    },
    {
      account: 'account-B',
      folder: 'synthetic_b',
      dirPath: 'messages/inbox/synthetic_b',
      page: 1,
      readBytes: async () => enc(JSON.stringify(accBJson)),
    },
  ];

  return { baseZipBytes, rawPages, sampleBase, fullBase, untouched, mapping: makeSyntheticMapping() };
}

test('T01-proxy & T12: synthetic both-mode update bumps 1.9->2.0, retains unrelated TXT, preserves unknown mapping fields', async () => {
  const sc = await buildSyntheticBaseScenario();
  const baseZip = await openZip(sc.baseZipBytes);
  const assembled = await assembleMetaThreads(sc.rawPages);
  assert.equal(assembled.ok, true);

  const plan = await analyzeAndPlan({
    threads: assembled.threads,
    baseEntries: baseZip.entries,
    readBaseEntry: (e) => baseZip.readEntryBytes(e),
    mapping: sc.mapping,
    mode: 'both',
    mappingChanged: true,
    mappingSource: 'external',
  });

  assert.equal(plan.canSave, true);
  assert.equal(plan.blocked.length, 0);
  assert.equal(plan.unmapped.length, 0);
  assert.equal(plan.planned.length, 2);

  const normalP = plan.planned.find((p) => p.target === 'sample');
  const intP = plan.planned.find((p) => p.target === 'full');
  assert.equal(normalP.output, 'samplever2.0.txt');
  assert.equal(normalP.added, 3); // message + separate reaction + photo
  assert.equal(intP.output, 'fullver1.1.txt');
  assert.equal(intP.added, 4); // 23:59:59 A-side また明日 + inline reaction msg + empty photo + B msg

  const normalText = decodeUtf8Strict(normalP.bytes).text;
  assert.match(normalText, /2026\.12\.19\n00:00:05 合成A: 日付またぎ！\n00:00:05 合成B: Reacted 👍 to your message\n00:01:00 合成B: \[写真 1枚\]\n$/);

  const intText = decodeUtf8Strict(intP.bytes).text;
  assert.match(intText, /00:00:05 合成A: 日付またぎ！ →👍\(合成B\)\n00:01:00 合成B: \n――アカウント切替: IG\(A\) → IG\(B\)――\n00:02:00 合成B: Bから新着\n$/);

  // Build & verify updated ZIP
  const built = await buildAndVerifyUpdatedZip({
    baseZip,
    plan,
    effectiveMapping: sc.mapping,
    allowMappingUpdate: true,
  });
  assert.equal(built.verifiedOldCount, 1);
  assert.equal(built.verifiedNewCount, 2);

  // Confirm embedded v2 mapping preserved unknown extra key
  const outZip = await openZip(built.zipBytes);
  const emb = outZip.entries.find((e) => e.path === V2_MAPPING_ZIP_PATH);
  assert.ok(emb);
  const embMap = JSON.parse(decodeUtf8Strict(await outZip.readEntryBytes(emb)).text);
  assert.equal(embMap.extra_unknown_meta.preserve_me, true);

  // T14: shareable audit report must hide target/folder/account/body
  const shareReport = buildAuditReport(plan, { includeDetails: false });
  const shareStr = JSON.stringify(shareReport);
  assert.equal(shareStr.includes('日付またぎ'), false);
  assert.equal(shareStr.includes('synthetic_a'), false);
  assert.equal(shareStr.includes('account-A'), false);
  assert.equal(shareStr.includes('sample'), false);

  // T02: Re-feeding updated ZIP yields 0 additions and noChanges=true (when mapping unchanged)
  const rePlan = await analyzeAndPlan({
    threads: assembled.threads,
    baseEntries: outZip.entries,
    readBaseEntry: (e) => outZip.readEntryBytes(e),
    mapping: embMap,
    mode: 'both',
    mappingChanged: false,
    mappingSource: 'embedded-v2',
  });
  assert.equal(rePlan.canSave, true);
  assert.equal(rePlan.noChanges, true);
  assert.equal(rePlan.planned.length, 0);
});

test('T03: boundary not found & ambiguous boundary both block saving', async () => {
  const baseZipBytes = await makeZipFromMap({
    'samplever1.0.txt': '2026.01.01\n10:00:00 A: hi\n',
  });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [{ target: 'sample', participants: [['A', 'B']], account: 'account-A' }],
  };

  // Not found
  const nf = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [{ timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'different' }],
    })),
  }]);
  const p1 = await analyzeAndPlan({ threads: nf.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(p1.canSave, false);
  assert.ok(p1.blocked.some((b) => b.code === 'E_BOUNDARY_NOT_FOUND'));

  // Ambiguous (two identical tail candidates with no distinguishing context)
  const amb = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'hi' },
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'hi' },
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 1), sender_name: 'B', content: 'new' },
      ],
    })),
  }]);
  const p2 = await analyzeAndPlan({ threads: amb.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(p2.canSave, false);
  assert.ok(p2.blocked.some((b) => b.code === 'E_BOUNDARY_AMBIGUOUS'));
});

test('T04: preserves legitimate same-second same-text duplicates in normal & integrated modes', async () => {
  const baseZipBytes = await makeZipFromMap({
    'samplever1.0.txt': '2026.01.01\n10:00:00 A: start\n',
  });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [{ target: 'sample', participants: [['A', 'B']], account: 'account-A' }],
  };
  const assembled = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'start' },
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 5), sender_name: 'B', content: 'うん' },
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 5), sender_name: 'B', content: 'うん' },
      ],
    })),
  }]);
  const plan = await analyzeAndPlan({ threads: assembled.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(plan.canSave, true);
  assert.equal(plan.planned[0].added, 2);
});

test('T05: numeric page sorting (1..12) and gap detection', async () => {
  const pages = [];
  for (let p = 1; p <= 12; p += 1) {
    pages.push({
      account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: p,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: 'A' }, { name: 'B' }],
        messages: [{ timestamp_ms: jstMs(2026, 1, 1, 0, p, 0), sender_name: 'A', content: `p${p}` }],
      })),
    });
  }
  const okRes = await assembleMetaThreads(pages.reverse());
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.threads[0].pages, [1,2,3,4,5,6,7,8,9,10,11,12]);
  assert.equal(okRes.threads[0].messages[0].content, 'p1');
  assert.equal(okRes.threads[0].messages[11].content, 'p12');

  // Gap (remove page 3)
  const gapped = pages.filter((p) => p.page !== 3);
  const gapRes = await assembleMetaThreads(gapped);
  assert.equal(gapRes.ok, false);
  assert.ok(gapRes.errors.some((e) => e.code === 'E_PAGE_MISSING'));
});

test('T06: JST midnight crossing, UTF-8 BOM/CRLF preservation, and strict Meta mojibake repair', async () => {
  assert.equal(repairMetaMojibake(toMetaMojibake('こんにちは🎉')), 'こんにちは🎉');
  assert.equal(repairMetaMojibake('すでに正しい日本語'), 'すでに正しい日本語');
  assert.equal(repairMetaMojibake('plain ASCII'), 'plain ASCII');
  assert.deepEqual(formatJst(Date.UTC(2026, 0, 1, 15, 0, 0)), { date: '2026.01.02', time: '00:00:00' });

  const baseBomCrlf = encodeUtf8('2026.01.01\r\n23:59:59 A: 前日\r\n', true);
  const baseZipBytes = await makeZipFromMap({ 'samplever1.0.txt': baseBomCrlf });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [{ target: 'sample', participants: [['A', 'B']], account: 'account-A' }],
  };
  const assembled = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [
        { timestamp_ms: jstMs(2026, 1, 1, 23, 59, 59), sender_name: 'A', content: toMetaMojibake('前日') },
        { timestamp_ms: jstMs(2026, 1, 2, 0, 0, 1), sender_name: 'B', content: toMetaMojibake('翌日') },
      ],
    })),
  }]);
  const plan = await analyzeAndPlan({ threads: assembled.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(plan.canSave, true);
  const outBytes = plan.planned[0].bytes;
  // BOM preserved!
  assert.equal(outBytes[0], 0xef);
  assert.equal(outBytes[1], 0xbb);
  assert.equal(outBytes[2], 0xbf);
  // CRLF preserved!
  const dec = decodeUtf8Strict(outBytes);
  assert.equal(dec.hasBom, true);
  assert.equal(dec.text, '2026.01.01\r\n23:59:59 A: 前日\r\n\r\n2026.01.02\r\n00:00:01 B: 翌日\r\n');
});

test('T07: attachments (photo, video, audio, share, gif, unknown) & inline/separate reactions', async () => {
  const baseZipBytes = await makeZipFromMap({
    'samplever1.0.txt': '2026.01.01\n10:00:00 A: start\n',
  });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [{ target: 'sample', participants: [['A', 'B']], account: 'account-A' }],
  };
  const msgs = [
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'start' },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 1), sender_name: 'A', photos: [{}, {}] },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 2), sender_name: 'A', videos: [{}] },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 3), sender_name: 'A', audio_files: [{}] },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 4), sender_name: 'A', share: { link: 'https://example.com/post' } },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 5), sender_name: 'A', gifs: [{}] },
    { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 6), sender_name: 'A', content: 'line1\nline2', share: { link: 'https://example.com/ignored' } },
  ];
  const a1 = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({ participants: [{ name: 'A' }, { name: 'B' }], messages: msgs })),
  }]);
  const p1 = await analyzeAndPlan({ threads: a1.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(p1.canSave, true);
  const txt = decodeUtf8Strict(p1.planned[0].bytes).text;
  assert.ok(txt.includes('[写真 2枚]'));
  assert.ok(txt.includes('[動画 1件]'));
  assert.ok(txt.includes('[音声メッセージ]'));
  assert.ok(txt.includes('[シェア: https://example.com/post]'));
  assert.ok(txt.includes('[スタンプ]'));
  assert.ok(txt.includes('line1\nline2'));

  // Unknown attachment field -> hold!
  const aUnk = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'start' },
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 1), sender_name: 'A', mysterious_files: [{ uri: 'x.bin' }] },
      ],
    })),
  }]);
  const pUnk = await analyzeAndPlan({ threads: aUnk.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(pUnk.canSave, false);
  assert.ok(pUnk.blocked.some((b) => b.code === 'E_UNKNOWN_ATTACHMENT'));
});

test('T08: same account folder path conflict & same participants do not auto-merge', async () => {
  const conflict = await assembleMetaThreads([
    {
      account: 'account-A', folder: 'dup_f', dirPath: 'messages/inbox/dup_f', page: 1,
      readBytes: async () => enc(JSON.stringify({ participants: [{ name: 'A' }, { name: 'B' }], messages: [] })),
    },
    {
      account: 'account-A', folder: 'dup_f', dirPath: 'your_instagram_activity/messages/inbox/dup_f', page: 2,
      readBytes: async () => enc(JSON.stringify({ participants: [{ name: 'A' }, { name: 'B' }], messages: [] })),
    },
  ]);
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.code === 'E_FOLDER_PATH_CONFLICT'));
});

test('T09: integrated missing source, group thread mixed in, label collision all block', async () => {
  // Label collision rejected in mapping validation
  const lblBad = parseAndValidateMapping({
    schema_version: 'reconstructed-1.0',
    integrated: {
      target: 'full',
      initial_label: 'IG(A)',
      threads: [
        { account: 'account-A', folder: 'fa', label: 'IG(A)' },
        { account: 'account-B', folder: 'fb', label: 'IG(A)' },
      ],
    },
  });
  assert.equal(lblBad.ok, false);
  assert.equal(lblBad.code, 'E_INTEGRATED_LABEL_CONFLICT');

  // Group thread (3 humans excluding Meta AI) blocked
  const sc = await buildSyntheticBaseScenario();
  const baseZip = await openZip(sc.baseZipBytes);
  const grpPages = [
    {
      account: 'account-A', folder: 'synthetic_a', dirPath: 'messages/inbox/synthetic_a', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: '合成A' }, { name: '合成B' }, { name: '合成C' }, { name: 'Meta AI' }],
        messages: [],
      })),
    },
    sc.rawPages[1],
  ];
  const aGrp = await assembleMetaThreads(grpPages);
  const pGrp = await analyzeAndPlan({ threads: aGrp.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping: sc.mapping, mode: 'integrated' });
  assert.equal(pGrp.canSave, false);
  assert.ok(pGrp.blocked.some((b) => b.code === 'E_INTEGRATED_GROUP_THREAD'));

  // Missing integrated source blocked
  const aMiss = await assembleMetaThreads([sc.rawPages[0]]);
  const pMiss = await analyzeAndPlan({ threads: aMiss.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping: sc.mapping, mode: 'integrated' });
  assert.equal(pMiss.canSave, false);
  assert.ok(pMiss.blocked.some((b) => b.code === 'E_INTEGRATED_SOURCE_MISSING'));
});

test('T10 & T16: unmapped threads, legacy schema 1/2 rejection, mapping conflict, embedded Python preserved without exec', async () => {
  // Reject old JS schemaVersion 2
  const rLegacyJs = parseAndValidateMapping({ schemaVersion: 2, logs: [] });
  assert.equal(rLegacyJs.ok, false);
  assert.equal(rLegacyJs.code, 'E_MAPPING_SCHEMA_LEGACY_JS');

  // Reject old Python schema 1
  const rLegacyPy = parseAndValidateMapping({ schema_version: 1 });
  assert.equal(rLegacyPy.ok, false);
  assert.equal(rLegacyPy.code, 'E_MAPPING_SCHEMA_V1');

  // Conflict between external & embedded v2 mapping
  const m1 = JSON.stringify({ schema_version: 'reconstructed-1.0', normal: [] });
  const m2 = JSON.stringify({ schema_version: 'reconstructed-1.0', normal: [], ignored_threads: [{ account: 'a', folder: 'b' }] });
  const rConf = resolveMappingSources({ externalMappingText: m1, embeddedV2Text: m2 });
  assert.equal(rConf.ok, false);
  assert.equal(rConf.code, 'E_MAPPING_CONFLICT');

  // Embedded legacy Python in ZIP triggers warning W_LEGACY_PYTHON_PRESERVED and keeps bytes identical
  const pyCode = 'raise RuntimeError("MUST NEVER EXECUTE")\n';
  const baseZipBytes = await makeZipFromMap({
    'samplever1.0.txt': '2026.01.01\n10:00:00 A: start\n',
    '__converter/reference_converter.py': pyCode,
    'mapping.json': JSON.stringify({ schema_version: 1 }),
  });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [{ target: 'sample', participants: [['A', 'B']], account: 'account-A' }],
  };
  const a = await assembleMetaThreads([
    {
      account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: 'A' }, { name: 'B' }],
        messages: [
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'start' },
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 1), sender_name: 'B', content: 'new' },
        ],
      })),
    },
    {
      account: 'account-A', folder: 'unregistered_xyz', dirPath: 'messages/inbox/unregistered_xyz', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: 'X' }, { name: 'Y' }],
        messages: [{ timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'X', content: 'secret' }],
      })),
    },
  ]);
  const plan = await analyzeAndPlan({
    threads: a.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal', mappingChanged: true,
  });
  assert.equal(plan.canSave, false);
  assert.equal(plan.unmapped.length, 1);
  assert.ok(plan.warnings.some((w) => w.code === 'W_LEGACY_PYTHON_PRESERVED'));
  // Ensure unmapped thread secret message is NEVER in shareable or detailed report
  assert.equal(JSON.stringify(buildAuditReport(plan, { includeDetails: true })).includes('secret'), false);
});

test('version bump rolls minor 9 -> next major 0', () => {
  assert.deepEqual(bumpVersion(1, 0), { major: 1, minor: 1, versionStr: '1.1' });
  assert.deepEqual(bumpVersion(1, 9), { major: 2, minor: 0, versionStr: '2.0' });
  assert.deepEqual(bumpVersion(2, 9), { major: 3, minor: 0, versionStr: '3.0' });
});


test('integrated mid-history insertion, Giphy stamp, compact_blank_lines, rename isolation, and slot body diff', async () => {
  const fullBase =
    '2026.01.01\n' +
    '10:00:00 合成A: first\n' +
    '10:00:10 合成A: third\n';
  const baseZipBytes = await makeZipFromMap({ 'fullver1.0.txt': fullBase });
  const baseZip = await openZip(baseZipBytes);

  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [],
    thread_overrides: [],
    ignored_threads: [],
    integrated: {
      target: 'full',
      initial_label: 'IG(A)',
      threads: [
        { account: 'account-A', folder: 'fa', label: 'IG(A)', rename: { '別名A': '合成A' }, compact_blank_lines: true },
        { account: 'account-B', folder: 'fb', label: 'IG(B)', rename: {} },
      ],
    },
  };

  const a1 = await assembleMetaThreads([
    {
      account: 'account-A', folder: 'fa', dirPath: 'messages/inbox/fa', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: '別名A' }, { name: '合成B' }],
        messages: [
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: '別名A', content: 'first' },
          // Missing mid-history event with compact_blank_lines + reaction using renamed actor
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 5), sender_name: '別名A', content: 'a\n\nb', reactions: [{ reaction: '❤️', actor: '別名A' }] },
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 10), sender_name: '別名A', content: 'third' },
        ],
      })),
    },
    {
      account: 'account-B', folder: 'fb', dirPath: 'messages/inbox/fb', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: '合成A' }, { name: '合成B' }],
        messages: [
          // Giphy-only share -> [スタンプ]
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 5), sender_name: '別名A', share: { link: 'https://media.giphy.com/media/abc/giphy.gif' } },
          // Non-Giphy share -> [シェア: URL]
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 6), sender_name: '合成B', share: { link: 'https://example.org/x' } },
        ],
      })),
    },
  ]);

  const plan = await analyzeAndPlan({ threads: a1.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'integrated' });
  assert.equal(plan.canSave, true);
  assert.equal(plan.planned[0].added, 3);
  const txt = decodeUtf8Strict(plan.planned[0].bytes).text;
  // Rename of 別名A -> 合成A applied in IG(A) ONLY, NOT in IG(B)!
  assert.ok(txt.includes('10:00:05 合成A: a\nb →❤️(合成A)'));
  assert.ok(txt.includes('――アカウント切替: IG(A) → IG(B)――\n10:00:05 別名A: [スタンプ]'));
  assert.ok(txt.includes('10:00:06 合成B: [シェア: https://example.org/x]'));

  // Slot body diff: equal count still requires a hold
  const diffKeep = await assembleMetaThreads([
    {
      account: 'account-A', folder: 'fa', dirPath: 'messages/inbox/fa', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: '別名A' }, { name: '合成B' }],
        messages: [
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: '別名A', content: 'first_edited' },
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 10), sender_name: '別名A', content: 'third' },
        ],
      })),
    },
    {
      account: 'account-B', folder: 'fb', dirPath: 'messages/inbox/fb', page: 1,
      readBytes: async () => enc(JSON.stringify({ participants: [{ name: '合成A' }, { name: '合成B' }], messages: [] })),
    },
  ]);
  const pKeep = await analyzeAndPlan({ threads: diffKeep.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'integrated' });
  assert.equal(pKeep.canSave, false);
  assert.equal(pKeep.needsWarningConfirm, true);
  assert.ok(pKeep.held.some(h => h.code === 'E_INTEGRATED_SLOT_AMBIGUOUS'));

  // Slot body diff: existing count insufficient -> block E_INTEGRATED_SLOT_AMBIGUOUS
  const diffAmb = await assembleMetaThreads([
    {
      account: 'account-A', folder: 'fa', dirPath: 'messages/inbox/fa', page: 1,
      readBytes: async () => enc(JSON.stringify({
        participants: [{ name: '別名A' }, { name: '合成B' }],
        messages: [
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: '別名A', content: 'first_edited_1' },
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: '別名A', content: 'first_edited_2' },
          { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 10), sender_name: '別名A', content: 'third' },
        ],
      })),
    },
    {
      account: 'account-B', folder: 'fb', dirPath: 'messages/inbox/fb', page: 1,
      readBytes: async () => enc(JSON.stringify({ participants: [{ name: '合成A' }, { name: '合成B' }], messages: [] })),
    },
  ]);
  const pAmb = await analyzeAndPlan({ threads: diffAmb.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'integrated' });
  assert.equal(pAmb.canSave, false);
  assert.ok(pAmb.blocked.some((b) => b.code === 'E_INTEGRATED_SLOT_AMBIGUOUS'));
});

test('normal log: inline reaction auto-detect, 6h seam warning, time reversal block, new log forbidden vs allowed, and version duplicate block', async () => {
  const inlineBase = '2026.01.01\n10:00:00 A: hi →👍(B)\n';
  const baseZipBytes = await makeZipFromMap({ 'samplever1.0.txt': inlineBase });
  const baseZip = await openZip(baseZipBytes);
  const mapping = {
    schema_version: 'reconstructed-1.0',
    normal: [
      { target: 'sample', participants: [['A', 'B']], account: 'account-A' },
      { target: 'newchat', participants: [['A', 'C']], account: 'account-A' },
    ],
  };

  // Inline reaction + 7 hour seam warning
  const a1 = await assembleMetaThreads([{
    account: 'account-A', folder: 'f1', dirPath: 'messages/inbox/f1', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'B' }],
      messages: [
        { timestamp_ms: jstMs(2026, 1, 1, 10, 0, 0), sender_name: 'A', content: 'hi', reactions: [{ reaction: '👍', actor: 'B' }] },
        { timestamp_ms: jstMs(2026, 1, 1, 17, 0, 0), sender_name: 'B', content: 'later', reactions: [{ reaction: '😊', actor: 'A' }] },
      ],
    })),
  }]);
  const p1 = await analyzeAndPlan({ threads: a1.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(p1.canSave, true);
  assert.ok(p1.warnings.some((w) => w.code === 'W_TIME_GAP_6H'));
  const txt = decodeUtf8Strict(p1.planned[0].bytes).text;
  assert.ok(txt.includes('17:00:00 B: later →😊(A)'));

  // New log forbidden by default, allowed when opted in
  const aNew = await assembleMetaThreads([{
    account: 'account-A', folder: 'fnew', dirPath: 'messages/inbox/fnew', page: 1,
    readBytes: async () => enc(JSON.stringify({
      participants: [{ name: 'A' }, { name: 'C' }],
      messages: [{ timestamp_ms: jstMs(2026, 1, 1, 12, 0, 0), sender_name: 'A', content: 'hello new' }],
    })),
  }]);
  const pDeny = await analyzeAndPlan({ threads: aNew.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal', allowNewLog: false });
  assert.equal(pDeny.canSave, false);
  assert.ok(pDeny.blocked.some((b) => b.code === 'E_NEW_LOG_FORBIDDEN'));

  const pAllow = await analyzeAndPlan({ threads: aNew.threads, baseEntries: baseZip.entries, readBaseEntry: (e) => baseZip.readEntryBytes(e), mapping, mode: 'normal', allowNewLog: true });
  assert.equal(pAllow.canSave, true);
  assert.equal(pAllow.planned[0].output, 'newchatver1.0.txt');

  // Duplicate numeric version in base ZIP blocks
  const dupZipBytes = await makeZipFromMap({
    'samplever1.0.txt': '2026.01.01\n10:00:00 A: a\n',
    'sub/samplever1.0.txt': '2026.01.01\n10:00:00 A: b\n',
  });
  const dupZip = await openZip(dupZipBytes);
  const pDup = await analyzeAndPlan({ threads: [], baseEntries: dupZip.entries, readBaseEntry: (e) => dupZip.readEntryBytes(e), mapping, mode: 'normal' });
  assert.equal(pDup.canSave, false);
  assert.ok(pDup.blocked.some((b) => b.code === 'E_VERSION_DUPLICATE'));

  // 10,000-message page warning
  const tenK = [];
  const baseTs = jstMs(2026, 1, 1, 0, 0, 0);
  for (let i = 0; i < 10000; i += 1) {
    tenK.push({ timestamp_ms: baseTs + i * 1000, sender_name: 'A', content: `m${i}` });
  }
  const a10k = await assembleMetaThreads([{
    account: 'account-A', folder: 'f10k', dirPath: 'messages/inbox/f10k', page: 1,
    readBytes: async () => enc(JSON.stringify({ participants: [{ name: 'A' }, { name: 'B' }], messages: tenK })),
  }]);
  assert.equal(a10k.ok, true);
  assert.ok(a10k.warnings.some((w) => w.code === 'W_PAGE_LIMIT_10000'));
});

test('path matching accepts wrapper dirs, your_instagram_activity, and Messenger paths', () => {
  assert.equal(matchMetaMessagePath('messages/inbox/abc/message_1.json')?.folder, 'abc');
  assert.equal(matchMetaMessagePath('your_instagram_activity/messages/inbox/abc/message_12.json')?.page, 12);
  assert.equal(matchMetaMessagePath('export_root/your_instagram_activity/messages/inbox/abc/message_2.json')?.folder, 'abc');
  assert.equal(matchMetaMessagePath('wrapper/messages/e2ee_cutover/msg_thread/message_3.json')?.page, 3);
  assert.equal(matchMetaMessagePath('messages/inbox/abc/photos/img.jpg'), null);
});

test('T04: integrated duplicate count survives identical milliseconds', async () => {
  const sc = await buildSyntheticBaseScenario();
  const base = await openZip(sc.baseZipBytes);
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const a = threads.find(t => t.account === 'account-A');
  a.messages.push({...a.messages.at(-1)});
  const plan = await analyzeAndPlan({threads, mapping:sc.mapping, mode:'integrated',
    baseEntries:base.entries, readBaseEntry:e=>base.readEntryBytes(e)});
  assert.equal(plan.canSave, true);
  assert.equal(plan.planned[0].added, 5);
});

test('T08: two folders matching the same participant rule cannot merge', async () => {
  const sc = await buildSyntheticBaseScenario();
  const base = await openZip(sc.baseZipBytes);
  const first = sc.rawPages[0];
  const data = await assembleMetaThreads([first, {...first, folder:'different', dirPath:'messages/inbox/different'}]);
  assert.equal(data.threads.length, 2);
  delete sc.mapping.integrated;
  const plan = await analyzeAndPlan({threads:data.threads, mapping:sc.mapping, mode:'normal',
    baseEntries:base.entries, readBaseEntry:e=>base.readEntryBytes(e)});
  assert.equal(plan.canSave, false);
  assert(plan.blocked.some(b => b.code === 'E_MULTIPLE_THREADS_SAME_TARGET'));
});

test('T16: preserve legacy payload bytes after successful save', async () => {
  const sc = await buildSyntheticBaseScenario();
  const code = enc('raise RuntimeError("never execute")');
  const baseZip = await openZip(await makeZipFromMap({
    'samplever1.9.txt':sc.sampleBase, 'fullver1.0.txt':sc.fullBase,
    '__converter/reference_converter.py':code, 'mapping.json':'{"schema_version":1}'
  }));
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const plan = await analyzeAndPlan({threads,baseEntries:baseZip.entries,
    readBaseEntry:e=>baseZip.readEntryBytes(e),mapping:sc.mapping,mode:'both',mappingChanged:true});
  const result = await buildAndVerifyUpdatedZip({baseZip,plan,effectiveMapping:sc.mapping});
  const out = await openZip(result.zipBytes);
  for (const e of baseZip.entries) {
    if (plan.retired.includes(e.path)) continue;
    assert.deepEqual(await out.readEntryBytes(out.entries.find(x=>x.path===e.path)),await baseZip.readEntryBytes(e));
  }
});

test('latest only: compact registered histories even without new messages, retain unrelated data', async () => {
  const sc = await buildSyntheticBaseScenario();
  const input = await makeZipFromMap({
    'logs/samplever1.9.txt':sc.sampleBase, 'logs/samplever1.10.txt':sc.sampleBase,
    'docs/notever1.0.txt':'unrelated', 'docs/notever2.0.txt':'other',
    'logs/photo.bin':new Uint8Array([0,255]), 'logs/sample.txt':'notes'
  });
  const original = input.slice();
  const baseZip = await openZip(input);
  const plan = await analyzeAndPlan({threads:[],mapping:sc.mapping,mode:'normal',
    baseEntries:baseZip.entries,readBaseEntry:e=>baseZip.readEntryBytes(e)});
  assert.equal(plan.noChanges,false);
  assert.deepEqual(plan.retired,['logs/samplever1.9.txt']);
  const built = await buildAndVerifyUpdatedZip({baseZip,plan,effectiveMapping:sc.mapping});
  const out = await openZip(built.zipBytes);
  for (const e of baseZip.entries) {
    const copy = out.entries.find(x=>x.path===e.path);
    if (plan.retired.includes(e.path)) assert.equal(copy,undefined);
    else assert.deepEqual(await out.readEntryBytes(copy),await baseZip.readEntryBytes(e));
  }
  assert.deepEqual(input,original);
});

test('history: warn on old-only information, block ambiguous directory', async () => {
  const sc = await buildSyntheticBaseScenario();
  for (const [name,body] of [
    ['samplever1.1.txt','2026.12.18\n23:00:00 A: missing\n'],
    ['samplever1.1.txt',sc.sampleBase+'23:59:59 合成B: また明日\n'],
    ['other/samplever1.1.txt',sc.sampleBase]
  ]) {
    const base = await openZip(await makeZipFromMap({[name]:body,'samplever1.9.txt':sc.sampleBase}));
    const plan = await analyzeAndPlan({threads:[],mapping:sc.mapping,mode:'normal',
      baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
    if (name.startsWith('other/')) {
      assert.equal(plan.canSave,false);
      assert(plan.blocked.some(b=>b.code==='E_HISTORY_UNCERTAIN'));
    } else {
      assert(plan.canSave && plan.noChanges);
      assert(plan.warnings.some(w=>w.code==='W_HISTORY_RETAINED'));
      assert.deepEqual(plan.retired,[]);
    }
  }
});

test('latest only: preserve all generations through an integrated insertion and a normal append', async () => {
  const sc = await buildSyntheticBaseScenario();
  const first = '2026.12.18\n23:55:00 合成A: おやすみ\n';
  const input = await makeZipFromMap({
    'samplever1.8.txt': first, 'samplever1.9.txt': sc.sampleBase,
    'fullver0.9.txt': first, 'fullver1.0.txt': sc.fullBase,
    'external/releasever1.1.txt': 'keep'
  });
  const snapshot = input.slice();
  const baseZip = await openZip(input);
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const plan = await analyzeAndPlan({threads,mapping:sc.mapping,mode:'both',
    baseEntries:baseZip.entries,readBaseEntry:e=>baseZip.readEntryBytes(e)});
  assert.equal(plan.retired.length,4);
  const built = await buildAndVerifyUpdatedZip({baseZip,plan,effectiveMapping:sc.mapping});
  const out = await openZip(built.zipBytes);
  assert.deepEqual(out.entries.filter(e=>e.path.endsWith('.txt')).map(e=>e.path).sort(),
    ['external/releasever1.1.txt','fullver1.1.txt','samplever2.0.txt']);
  for (const item of plan.planned) {
    const content = decodeUtf8Strict(await out.readEntryBytes(out.entries.find(e=>e.path===item.output))).text;
    assert(content.startsWith(first));
    assert(content.includes(item.kind==='normal'?'また明日':'別アカ挨拶'));
  }
  assert.deepEqual(input,snapshot);
});

test('history: keep unverifiable or unique older versions and warn, while safely appending', async () => {
  const sc = await buildSyntheticBaseScenario();
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const files = {
    'samplever1.5.txt':'unrecognized history',
    'samplever1.6.txt':'2026.12.18\n22:00:00 合成B: only here →👍(合成A)\n',
    'samplever1.7.txt':sc.sampleBase+'23:59:59 合成B: また明日\n',
    'samplever1.8.txt':sc.sampleBase,
    'samplever1.9.txt':sc.sampleBase,
    'fullver1.0.txt':sc.fullBase
  };
  const baseZip = await openZip(await makeZipFromMap(files));
  const plan = await analyzeAndPlan({threads, mapping:sc.mapping, mode:'both',
    baseEntries:baseZip.entries,readBaseEntry:e=>baseZip.readEntryBytes(e)});
  assert(plan.canSave && plan.needsWarningConfirm);
  assert.equal(plan.warnings.filter(w=>w.code==='W_HISTORY_RETAINED').length,3);
  const result = await buildAndVerifyUpdatedZip({baseZip,plan,effectiveMapping:sc.mapping});
  const out = await openZip(result.zipBytes);
  const read = async path=>out.readEntryBytes(out.entries.find(e=>e.path===path));
  for (const name of Object.keys(files).slice(0,3)) assert.deepEqual(await read(name),enc(files[name]));
  assert.deepEqual((await read('samplever2.0.txt')).slice(0,enc(sc.sampleBase).length),enc(sc.sampleBase));
  assert(!out.entries.some(e=>/samplever1\.[89]/.test(e.path)));
});

test('history: conflicting reaction holds just that conversation and preserves all its versions', async () => {
  const sc = await buildSyntheticBaseScenario();
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const files = {'samplever1.8.txt':sc.sampleBase.replace('おやすみ','おやすみ →👍(合成B)'),
    'samplever1.9.txt':sc.sampleBase,'fullver1.0.txt':sc.fullBase};
  const baseZip = await openZip(await makeZipFromMap(files));
  const plan = await analyzeAndPlan({threads,mapping:sc.mapping,mode:'both',
    baseEntries:baseZip.entries,readBaseEntry:e=>baseZip.readEntryBytes(e)});
  assert.deepEqual(plan.planned.map(p=>p.target),['full']);
  assert(plan.canSave && plan.needsWarningConfirm);
  assert.deepEqual(plan.held.map(h=>h.target),['sample']);
  const result = await buildAndVerifyUpdatedZip({baseZip,plan,effectiveMapping:sc.mapping});
  const out = await openZip(result.zipBytes);
  for (const name of ['samplever1.8.txt','samplever1.9.txt']) {
    assert.deepEqual(await out.readEntryBytes(out.entries.find(e=>e.path===name)),enc(files[name]));
  }
});

test('history: ordinary insertion retains the older TXT, integrated chronological insertion covers it', async () => {
  const sc = await buildSyntheticBaseScenario();
  const first = '2026.12.18\n23:55:00 合成A: one →👍(合成B)\n';
  const last = '23:59:59 合成B: two\n';
  const old = first+last;
  const current = first+'23:57:00 合成B: inserted\n'+last;
  const base = await openZip(await makeZipFromMap({
    'samplever1.0.txt':old,'samplever1.1.txt':current,
    'fullver1.0.txt':old,'fullver1.1.txt':current
  }));
  const plan = await analyzeAndPlan({threads:[],mapping:sc.mapping,mode:'normal',
    baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
  assert.deepEqual(plan.retired,['fullver1.0.txt']);
  assert(plan.warnings.some(w=>w.code==='W_HISTORY_RETAINED' && w.target==='sample'));
});

test('history: changing sender, time, order or reaction never qualifies for omission', async () => {
  const sc = await buildSyntheticBaseScenario();
  const day = '2026.12.18\n';
  const one = '23:55:00 合成A: one →👍(合成B)\n';
  const two = '23:55:00 合成B: two\n';
  for (const [old,conflict] of [[one.replace('合成A','other')+two,false],
    [one.replace('23:55','23:54')+two,false],[two+one,true],[one.replace('👍','❤️')+two,true]]) {
    const base = await openZip(await makeZipFromMap({'fullver1.0.txt':day+old,'fullver1.1.txt':day+one+two}));
    const plan = await analyzeAndPlan({threads:[],mapping:sc.mapping,mode:'normal',
      baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
    assert.deepEqual(plan.retired,[]);
    assert.equal(plan.held.length,Number(conflict));
    assert(plan.needsWarningConfirm);
  }
});

test('history: contradictory source before an exact normal boundary prevents append', async () => {
  const sc = await buildSyntheticBaseScenario();
  const base = await openZip(sc.baseZipBytes);
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const msg = threads.find(t=>t.account==='account-A').messages.find(m=>m.content==='おやすみ');
  msg.content = 'edited';
  const plan = await analyzeAndPlan({threads,mapping:sc.mapping,mode:'normal',
    baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
  assert.equal(plan.canSave,false);
  assert.deepEqual(plan.planned,[]);
  assert(plan.held.some(h=>h.code==='E_HISTORY_CONFLICT'));
});

test('history: hold a normal append that would parse multiline content as another sender', async () => {
  const sc = await buildSyntheticBaseScenario();
  const base = await openZip(sc.baseZipBytes);
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const message = threads.find(t=>t.account==='account-A').messages.find(m=>m.content==='日付またぎ！');
  message.content += '\n00:00:06 A: not a separate message';
  const plan = await analyzeAndPlan({threads,mapping:sc.mapping,mode:'normal',
    baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
  assert(plan.held.some(h=>h.code==='E_NORMAL_VERIFY_FAILED'));
  assert.equal(plan.canSave,false);
  assert.deepEqual(plan.retired,[]);
});

test('history: conflicting equal-second integrated order cannot be merged', async () => {
  const sc = await buildSyntheticBaseScenario();
  const base = await openZip(await makeZipFromMap({
    'fullver1.0.txt':'2026.12.18\n23:55:00 合成A: one\n23:55:00 合成A: two\n'
  }));
  const {threads} = await assembleMetaThreads(sc.rawPages);
  const thread = threads.find(t=>t.account==='account-A');
  thread.messages = ['two','one'].map(content=>({...thread.messages[0],content}));
  const plan = await analyzeAndPlan({threads,mapping:sc.mapping,mode:'integrated',
    baseEntries:base.entries,readBaseEntry:e=>base.readEntryBytes(e)});
  assert(plan.held.some(h=>h.code==='E_INTEGRATED_ORDER_CONFLICT'));
  assert.equal(plan.canSave,false);
});
