import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

test('T13–15: offline fixture update, cancellation, invalidation and reuse', async ({page,context}, info) => {
  test.setTimeout(90000);
  const dir = process.env.FIXTURES_DIR;
  if (!dir) throw Error('Set FIXTURES_DIR to the synthetic fixture directory');
  const f = name => join(dir,name);
  const el = id => page.locator('#'+id);
  const choose = (id, files) => el(id).setInputFiles(files);
  const analyze = async () => {
    await el('analyze').click();
    await expect(el('analyze')).toBeEnabled();
  };
  await page.goto('/');
  await expect(el('base-input')).toBeEnabled();
  const requests = [], errors = [];
  context.on('request',r=>{ if (/^https?:/.test(r.url())) requests.push(r.resourceType()); });
  page.on('pageerror',()=>errors.push('error'));
  context.on('console',m=>{if (/CANARY|次の発言|同じ秒/.test(m.text())) errors.push('content');});
  await choose('base-input',f('base.zip'));
  await choose('source-input',[f('account-A.zip'), f('account-B.zip')]);
  await choose('mapping-input',f('mapping.synthetic.json'));
  await analyze();
  await expect(el('save-zip')).toBeDisabled();
  await expect(el('blocked-area')).toContainText('E_ACCOUNT_REQUIRED');
  const setAccounts = async () => {
    await el('source-account-0').fill('account-A');
    await el('source-account-1').fill('account-B');
  };
  await setAccounts();
  for (const action of ['allow-new-log','cancel']) {
    await page.evaluate(id=>{
      document.querySelector('#analyze').click();
      document.getElementById(id).click();
    },action);
    await expect(el('analyze')).toBeEnabled();
    await expect(el('summary-area')).toBeHidden();
    await expect(el('save-zip')).toBeDisabled();
  }
  for (const id of ['base-input','source-input','mapping-input','mode-select']) {
    await analyze();
    await expect(el('planned-area')).toContainText('samplever2.0.txt');
    await el(id).dispatchEvent('change');
    await expect(el('summary-area')).toBeHidden();
    await expect(el('save-zip')).toBeDisabled();
    if (id==='source-input') await setAccounts();
  }
  await analyze();
  await expect(el('planned-area')).toContainText('fullver1.1.txt');
  expect((await el('planned-area').innerText()).match(/\+3件/g)).toHaveLength(2);
  await expect(el('save-zip')).toBeDisabled();
  await el('confirm-warnings').check();
  await el('save-zip').click();
  const download = page.waitForEvent('download');
  await el('download-link').click();
  const out = info.outputPath('update.zip');
  await (await download).saveAs(out);
  execFileSync('python3',['tests/verify-output.py',dir,out]);
  await choose('base-input',out);
  await expect(el('download-link')).not.toHaveAttribute('href', /blob:/);
  await choose('mapping-input',[]);
  await analyze();
  await expect(el('status')).toContainText('変更なし');
  await expect(el('save-zip')).toBeDisabled();
  await choose('source-input',{name:'<img src=x onerror=CANARY>.zip',
    mimeType:'application/zip',buffer:readFileSync(f('account-A.zip'))});
  await el('source-account-0').fill('<img src=x onerror=CANARY>');
  await analyze();
  await expect(el('save-zip')).toBeDisabled();
  await expect(el('unmapped-area')).toContainText('CANARY');
  await expect(page.locator('img')).toHaveCount(0);
  await page.evaluate(()=>{
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(32*1024*1024+1)],'large.json'));
    const input = document.querySelector('#mapping-input');
    input.files = dt.files;
    input.dispatchEvent(new Event('change'));
  });
  await analyze();
  await expect(el('status')).toContainText('E_MAPPING_LIMIT');
  await expect(el('save-zip')).toBeDisabled();
  await el('reset').click();
  await expect(el('report-preview')).toBeEmpty();
  await expect(el('source-meta-list')).toBeEmpty();
  expect(await page.evaluate(async()=>[localStorage.length, sessionStorage.length,
    (await indexedDB.databases()).length,(await navigator.serviceWorker.getRegistrations()).length])).toEqual([0,0,0,0]);
  expect(errors).toEqual([]);
  expect(requests).toEqual([]);
});
