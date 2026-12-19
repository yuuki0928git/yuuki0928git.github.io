// fixed-fixture.test.mjs — Exact T01 acceptance test against the official synthetic fixtures/.
// Run with: FIXTURES_DIR=/path/to/fixtures node --test tests/fixed-fixture.test.mjs
// Skips cleanly if binary fixture ZIPs are not present.

import { webcrypto } from 'node:crypto';
if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openZip } from '../zip-reader.js';
import { sha256Hex } from '../encoding.js';
import { parseAndValidateMapping } from '../mapping.js';
import { matchMetaMessagePath, assembleMetaThreads } from '../meta-parser.js';
import { analyzeAndPlan } from '../engine.js';
import { buildAndVerifyUpdatedZip } from '../archive-builder.js';

const fixturesDir = process.env.FIXTURES_DIR || path.resolve('..', 'fixtures');
const requiredFiles = ['base.zip', 'account-A.zip', 'account-B.zip', 'mapping.synthetic.json', 'expected.json'];
const hasAllFixtures = requiredFiles.every((f) => fs.existsSync(path.join(fixturesDir, f)));

test('T01: exact match against official synthetic fixtures & expected.json SHA-256s', { skip: !hasAllFixtures && 'fixtures binary ZIPs not present in this environment' }, async () => {
  const expected = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'expected.json'), 'utf8'));
  const mappingText = fs.readFileSync(path.join(fixturesDir, 'mapping.synthetic.json'), 'utf8');
  const mapRes = parseAndValidateMapping(mappingText);
  assert.equal(mapRes.ok, true, `Mapping validation failed: ${mapRes.code}`);

  const baseZip = await openZip(new Uint8Array(fs.readFileSync(path.join(fixturesDir, 'base.zip'))));
  const rawPages = [];
  for (const [account, zipName] of [['account-A', 'account-A.zip'], ['account-B', 'account-B.zip']]) {
    const z = await openZip(new Uint8Array(fs.readFileSync(path.join(fixturesDir, zipName))));
    for (const entry of z.entries) {
      if (entry.isDirectory) continue;
      const meta = matchMetaMessagePath(entry.path);
      if (!meta) continue;
      rawPages.push({
        account,
        folder: meta.folder,
        dirPath: meta.dirPath,
        page: meta.page,
        readBytes: () => z.readEntryBytes(entry),
      });
    }
  }

  const assembled = await assembleMetaThreads(rawPages);
  assert.equal(assembled.ok, true, JSON.stringify(assembled.errors));

  const plan = await analyzeAndPlan({
    threads: assembled.threads,
    baseEntries: baseZip.entries,
    readBaseEntry: (e) => baseZip.readEntryBytes(e),
    mapping: mapRes.mapping,
    mode: 'both',
    mappingChanged: true,
    mappingSource: 'external',
  });

  assert.equal(plan.blocked.length, expected.blocked.length);
  assert.equal(plan.unmapped.length, expected.unmapped.length);
  assert.equal(plan.canSave, true);

  for (const exp of expected.planned) {
    const act = plan.planned.find((p) => p.target === exp.target);
    assert.ok(act, `Missing planned target ${exp.target}`);
    assert.equal(act.added, exp.added);
    assert.equal(act.output, exp.output);
    assert.equal(act.sha256, exp.sha256);
  }

  const built = await buildAndVerifyUpdatedZip({
    baseZip,
    plan,
    effectiveMapping: mapRes.mapping,
    allowMappingUpdate: true,
  });

  const outZip = await openZip(built.zipBytes);
  const retired = ['samplever1.9.txt','fullver1.0.txt'];
  assert.deepEqual([...plan.retired].sort(), [...retired].sort());
  assert.deepEqual(outZip.entries.filter(e=>/\.txt$/i.test(e.path)).map(e=>e.path).sort(),
    Object.keys(expected.expected_txt_sha256).filter(n=>!retired.includes(n)).sort());
  for (const [memberPath, expSha] of Object.entries(expected.expected_txt_sha256)) {
    if (retired.includes(memberPath)) continue;
    const entry = outZip.entries.find((e) => e.path === memberPath);
    assert.ok(entry, `Missing output member ${memberPath}`);
    const bytes = await outZip.readEntryBytes(entry, { trackTotalBudget: false });
    assert.equal(await sha256Hex(bytes), expSha, `SHA-256 mismatch for ${memberPath}`);
  }
});
