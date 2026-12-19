// app.js — Main-thread UI controller for meta-log-v2.
// Renders all user/file strings exclusively via textContent (zero innerHTML with untrusted data).
// Terminates Worker and revokes Blob URLs on cancel/reset/completion.

import workerSource from './worker-source.js';
import { addUserOverrideOrIgnore } from './mapping.js';

const el = {
  baseInput: document.getElementById('base-input'),
  sourceInput: document.getElementById('source-input'),
  sourceMetaList: document.getElementById('source-meta-list'),
  mappingInput: document.getElementById('mapping-input'),
  modeSelect: document.getElementById('mode-select'),
  allowNewLog: document.getElementById('allow-new-log'),
  analyzeBtn: document.getElementById('analyze'),
  cancelBtn: document.getElementById('cancel'),
  resetBtn: document.getElementById('reset'),
  status: document.getElementById('status'),
  summaryArea: document.getElementById('summary-area'),
  inventoryArea: document.getElementById('inventory-area'),
  plannedArea: document.getElementById('planned-area'),
  warningsArea: document.getElementById('warnings-area'),
  blockedArea: document.getElementById('blocked-area'),
  unmappedArea: document.getElementById('unmapped-area'),
  ignoredArea: document.getElementById('ignored-area'),
  confirmArea: document.getElementById('confirm-area'),
  confirmWarningsWrap: document.getElementById('confirm-warnings-wrap'),
  confirmWarnings: document.getElementById('confirm-warnings'),
  confirmMappingWrap: document.getElementById('confirm-mapping-wrap'),
  confirmMapping: document.getElementById('confirm-mapping-update'),
  saveBtn: document.getElementById('save-zip'),
  downloadLink: document.getElementById('download-link'),
  reportArea: document.getElementById('report-area'),
  reportIncludeDetails: document.getElementById('report-include-details'),
  downloadReportBtn: document.getElementById('download-report'),
  downloadMappingBtn: document.getElementById('download-mapping'),
  reportPreview: document.getElementById('report-preview'),
};

let worker = null;
let currentSummary = null;
let effectiveMappingJson = null;
let editedMappingOverrideJson = null;
let sourceFileConfigs = []; // [{ file, kind: 'zip'|'json', account, folder, page }]
let activeZipUrl = null;
let activeReportUrl = null;
let activeMappingUrl = null;
let revokeTimer = null;
let busy = false;

function revokeUrls() {
  if (revokeTimer) {
    clearTimeout(revokeTimer);
    revokeTimer = null;
  }
  if (activeZipUrl) {
    URL.revokeObjectURL(activeZipUrl);
    activeZipUrl = null;
  }
  if (activeReportUrl) {
    URL.revokeObjectURL(activeReportUrl);
    activeReportUrl = null;
  }
  if (activeMappingUrl) {
    URL.revokeObjectURL(activeMappingUrl);
    activeMappingUrl = null;
  }
  el.downloadLink.hidden = true;
  el.downloadLink.removeAttribute('href');
}

function terminateWorker() {
  if (worker) {
    worker.terminate();
    worker = null;
  }
}

function setStatus(message, tone = 'info') {
  el.status.textContent = message;
  el.status.classList.remove('is-error', 'is-warn');
  if (tone === 'error') el.status.classList.add('is-error');
  if (tone === 'warn') el.status.classList.add('is-warn');
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeKvList(pairs) {
  const dl = makeEl('dl', 'kv');
  for (const [k, v] of pairs) {
    dl.appendChild(makeEl('dt', null, k));
    dl.appendChild(makeEl('dd', null, v ?? '—'));
  }
  return dl;
}

function invalidateAnalysis(keepStatus = false) {
  terminateWorker();
  busy = false;
  el.analyzeBtn.disabled = false;
  el.cancelBtn.disabled = true;
  effectiveMappingJson = null;
  el.reportIncludeDetails.checked = false;
  el.reportPreview.textContent = '';
  currentSummary = null;
  revokeUrls();
  el.confirmWarnings.checked = false;
  el.confirmMapping.checked = false;
  el.saveBtn.disabled = true;

  for (const area of [
    el.summaryArea,
    el.inventoryArea,
    el.plannedArea,
    el.warningsArea,
    el.blockedArea,
    el.unmappedArea,
    el.ignoredArea,
    el.confirmArea,
    el.reportArea,
  ]) {
    if (area !== el.confirmArea && area !== el.reportArea) area.replaceChildren();
    area.hidden = true;
  }
  el.downloadMappingBtn.hidden = true;

  if (!keepStatus) {
    setStatus('入力が変更されたため、前回の照合結果を無効化しました。再度「調査・照合」を押してください。', 'warn');
  }
}

function updateSaveButtonState() {
  if (!worker) { el.saveBtn.disabled = true; return; }
  if (!currentSummary || busy) {
    el.saveBtn.disabled = true;
    return;
  }
  if (!currentSummary.canSave || currentSummary.noChanges) {
    el.saveBtn.disabled = true;
    return;
  }
  if (currentSummary.needsWarningConfirm && !el.confirmWarnings.checked) {
    el.saveBtn.disabled = true;
    return;
  }
  const needsMappingConfirm = currentSummary.mappingChanged && currentSummary.hasV2MappingInBase;
  if (needsMappingConfirm && !el.confirmMapping.checked) {
    el.saveBtn.disabled = true;
    return;
  }
  el.saveBtn.disabled = false;
}

function renderSourceMetaInputs() {
  clearNode(el.sourceMetaList);
  if (sourceFileConfigs.length === 0) return;

  sourceFileConfigs.forEach((cfg, idx) => {
    const card = makeEl('div', 'source-meta-card');
    card.appendChild(makeEl('p', 'source-meta-title', `${idx + 1}. ${cfg.file.name} (${cfg.kind.toUpperCase()})`));

    const row = makeEl('div', 'source-meta-row');

    const accLabel = makeEl('label', null, `${idx + 1}件目のアカウントID（必須）`);
    const accInput = document.createElement('input');
    accInput.type = 'text';
    accInput.placeholder = '例: account-A';
    accInput.value = cfg.account;
    accInput.id = `source-account-${idx}`;
    accInput.setAttribute('autocomplete', 'off');
    accInput.addEventListener('input', () => {
      cfg.account = accInput.value;
      editedMappingOverrideJson = null;
      invalidateAnalysis();
    });
    accLabel.appendChild(accInput);
    row.appendChild(accLabel);

    if (cfg.kind === 'json') {
      const fldLabel = makeEl('label', null, 'スレッド識別（必須）');
      const fldInput = document.createElement('input');
      fldInput.type = 'text';
      fldInput.placeholder = '例: synthetic_a';
      fldInput.value = cfg.folder;
      fldInput.id = `source-folder-${idx}`;
      fldInput.addEventListener('input', () => {
        editedMappingOverrideJson = null;
        cfg.folder = fldInput.value;
        invalidateAnalysis();
      });
      fldLabel.appendChild(fldInput);
      row.appendChild(fldLabel);

      const pageLabel = makeEl('label', null, 'ページ番号（必須）');
      const pageInput = document.createElement('input');
      pageInput.type = 'number';
      pageInput.min = '1';
      pageInput.step = '1';
      pageInput.value = String(cfg.page);
      pageInput.id = `source-page-${idx}`;
      pageInput.addEventListener('input', () => {
        cfg.page = Number(pageInput.value) || 0;
        invalidateAnalysis();
      });
      pageLabel.appendChild(pageInput);
      row.appendChild(pageLabel);
    }

    card.appendChild(row);
    el.sourceMetaList.appendChild(card);
  });
}

function updateReportPreview() {
  if (!currentSummary) return;
  const report = el.reportIncludeDetails.checked
    ? currentSummary.detailedReport
    : currentSummary.shareableReport;
  el.reportPreview.textContent = JSON.stringify(report, null, 2);
}

function renderSummary(summary) {
  // Summary counts
  clearNode(el.summaryArea);
  el.summaryArea.appendChild(makeEl('h3', null, 'サマリー'));
  const sc = makeEl('div', 'card');
  sc.appendChild(
    makeKvList([
      ['モード', summary.mode],
      ['mapping由来', summary.mappingSource],
      ['全版を保持して保留する会話', `${summary.heldCount}件`],
      ['継承を確認済みの旧TXT', `${summary.retired.length}件`],
      ['更新予定ファイル', `${summary.planned.length}件`],
      ['保留 (blocked)', `${summary.blocked.length}件`],
      ['未登録 (unmapped)', `${summary.unmapped.length}件`],
      ['除外 (ignored)', `${summary.ignored.length}件`],
      ['警告', `${summary.warnings.length}件`],
    ])
  );
  el.summaryArea.appendChild(sc);
  el.summaryArea.hidden = false;

  // Inventory (no message bodies!)
  clearNode(el.inventoryArea);
  if (summary.inventory.length > 0) {
    el.inventoryArea.appendChild(makeEl('h3', null, '入力インベントリ（本文非表示）'));
    for (const inv of summary.inventory) {
      const card = makeEl('div', 'card');
      card.appendChild(
        makeKvList([
          ['アカウント', inv.account],
          ['フォルダ', inv.folder],
          ['件数 / ページ', `${inv.messageCount}件 / ${inv.pageCount}ページ (${inv.pages.join(', ')})`],
          ['期間 (JST)', inv.rangeStart && inv.rangeEnd ? `${inv.rangeStart} ～ ${inv.rangeEnd}` : '空'],
        ])
      );
      el.inventoryArea.appendChild(card);
    }
    el.inventoryArea.hidden = false;
  } else {
    el.inventoryArea.hidden = true;
  }

  if (summary.retired.length) {
    const details = makeEl('details');
    details.appendChild(makeEl('summary', null, '更新ZIPに含めない旧版の一覧'));
    for (const path of summary.retired) details.appendChild(makeEl('p', null, path));
    el.summaryArea.appendChild(details);
  }
  // Planned outputs
  clearNode(el.plannedArea);
  if (summary.planned.length > 0) {
    el.plannedArea.appendChild(makeEl('h3', null, '追記・更新予定'));
    for (const p of summary.planned) {
      const card = makeEl('div', 'card');
      const head = makeEl('p', null);
      head.appendChild(makeEl('span', 'code-badge', p.kind === 'integrated' ? 'INTEGRATED' : 'NORMAL'));
      head.appendChild(document.createTextNode(`${p.target}: ${p.oldVersion ? `ver${p.oldVersion}` : '新規'} → ver${p.newVersion} (+${p.added}件)`));
      card.appendChild(head);
      card.appendChild(
        makeKvList([
          ['出力ファイル', p.output],
          ['SHA-256', p.sha256],
        ])
      );
      el.plannedArea.appendChild(card);
    }
    el.plannedArea.hidden = false;
  } else {
    el.plannedArea.hidden = true;
  }

  // Warnings
  clearNode(el.warningsArea);
  if (summary.warnings.length > 0) {
    el.warningsArea.appendChild(makeEl('h3', null, '警告'));
    for (const w of summary.warnings) {
      const card = makeEl('div', 'card card-warn');
      card.appendChild(makeEl('span', 'code-badge', w.code));
      card.appendChild(document.createTextNode(w.message));
      el.warningsArea.appendChild(card);
    }
    el.warningsArea.hidden = false;
  } else {
    el.warningsArea.hidden = true;
  }

  // Blocked errors
  clearNode(el.blockedArea);
  if (summary.blocked.length > 0) {
    el.blockedArea.appendChild(makeEl('h3', null, '保留・停止理由（保存不可）'));
    for (const b of summary.blocked) {
      const card = makeEl('div', 'card card-error');
      card.appendChild(makeEl('span', 'code-badge', b.code));
      card.appendChild(document.createTextNode(b.message));
      el.blockedArea.appendChild(card);
    }
    el.blockedArea.hidden = false;
  } else {
    el.blockedArea.hidden = true;
  }

  // Unmapped threads with explicit assign / ignore controls
  clearNode(el.unmappedArea);
  if (summary.unmapped.length > 0) {
    el.unmappedArea.appendChild(makeEl('h3', null, '未登録スレッド（自動命名・自動統合しません）'));
    for (const u of summary.unmapped) {
      const card = makeEl('div', 'card card-warn');
      card.appendChild(
        makeKvList([
          ['アカウント', u.account],
          ['フォルダ', u.folder],
          ['人数 / 件数', `${u.participantCount}人 / ${u.messageCount}件`],
          ['理由', u.reason],
        ])
      );

      const ctrl = makeEl('div', 'actions');
      const tgtInput = document.createElement('input');
      tgtInput.type = 'text';
      tgtInput.placeholder = '対応先target名（例: sample）';
      tgtInput.style.flex = '1 1 160px';

      const assignBtn = makeEl('button', 'secondary', '対応先を指定して再照合');
      assignBtn.type = 'button';
      assignBtn.addEventListener('click', () => {
        const tgt = tgtInput.value.trim();
        if (!tgt || !effectiveMappingJson) return;
        const nextMap = addUserOverrideOrIgnore(JSON.parse(effectiveMappingJson), {
          type: 'override',
          account: u.account,
          folder: u.folder,
          target: tgt,
        });
        editedMappingOverrideJson = JSON.stringify(nextMap, null, 2);
        el.downloadMappingBtn.hidden = false;
        runAnalyze();
      });

      const ignoreBtn = makeEl('button', 'secondary', '除外して再照合');
      ignoreBtn.type = 'button';
      ignoreBtn.addEventListener('click', () => {
        if (!effectiveMappingJson) return;
        const nextMap = addUserOverrideOrIgnore(JSON.parse(effectiveMappingJson), {
          type: 'ignore',
          account: u.account,
          folder: u.folder,
          reason: 'user_excluded',
        });
        editedMappingOverrideJson = JSON.stringify(nextMap, null, 2);
        el.downloadMappingBtn.hidden = false;
        runAnalyze();
      });

      ctrl.appendChild(tgtInput);
      ctrl.appendChild(assignBtn);
      ctrl.appendChild(ignoreBtn);
      card.appendChild(ctrl);
      el.unmappedArea.appendChild(card);
    }
    el.unmappedArea.hidden = false;
  } else {
    el.unmappedArea.hidden = true;
  }

  // Ignored threads
  clearNode(el.ignoredArea);
  if (summary.ignored.length > 0) {
    el.ignoredArea.appendChild(makeEl('h3', null, '除外済みスレッド'));
    for (const ig of summary.ignored) {
      const card = makeEl('div', 'card');
      card.appendChild(document.createTextNode(`${ig.account} / ${ig.folder} (${ig.reason})`));
      el.ignoredArea.appendChild(card);
    }
    el.ignoredArea.hidden = false;
  } else {
    el.ignoredArea.hidden = true;
  }

  // Confirmation checkboxes
  const showWarnConfirm = summary.canSave && !summary.noChanges && summary.needsWarningConfirm;
  const showMapConfirm = summary.canSave && !summary.noChanges && summary.mappingChanged && summary.hasV2MappingInBase;
  el.confirmWarningsWrap.hidden = !showWarnConfirm;
  el.confirmMappingWrap.hidden = !showMapConfirm;
  el.confirmArea.hidden = !showWarnConfirm && !showMapConfirm;

  // Report area
  el.reportArea.hidden = false;
  el.downloadMappingBtn.hidden = !editedMappingOverrideJson;
  updateReportPreview();
}

function ensureWorker() {
  terminateWorker();
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  try {
    worker = new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const owner = worker;
  worker.addEventListener('message', (event) => {
    if (owner !== worker) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'progress') {
      setStatus(msg.message);
      return;
    }

    if (msg.type === 'error') {
      invalidateAnalysis(true);
      busy = false;
      el.analyzeBtn.disabled = false;
      el.cancelBtn.disabled = true;
      setStatus(`[${msg.code}] ${msg.message}`, 'error');
      updateSaveButtonState();
      return;
    }

    if (msg.type === 'analyzed') {
      busy = false;
      el.analyzeBtn.disabled = false;
      el.cancelBtn.disabled = true;
      currentSummary = msg.summary;
      effectiveMappingJson = msg.effectiveMappingJson;
      renderSummary(msg.summary);
      if (!msg.summary.canSave || msg.summary.noChanges) terminateWorker();

      if (!msg.summary.canSave) {
        setStatus(
          `保留(${msg.summary.blocked.length}件)または未登録(${msg.summary.unmapped.length}件)があるため保存できません。`,
          'error'
        );
      } else if (msg.summary.noChanges) {
        setStatus(msg.summary.needsWarningConfirm
          ? '変更なし。警告を確認し、旧版を含む元ZIPを保持してください。'
          : '変更なし・元ZIPを維持してください（版は上げません）。', msg.summary.needsWarningConfirm ? 'warn' : 'info');
      } else if (msg.summary.needsWarningConfirm) {
        setStatus(msg.summary.heldCount
          ? `${msg.summary.heldCount}件を保留し、元のまま保持します。警告を確認すると他の更新を保存できます。`
          : '照合完了（警告あり）。内容を確認してチェックを入れると保存できます。', 'warn');
      } else {
        setStatus(`照合完了。${msg.summary.planned.length}件を更新し、旧版${msg.summary.retired.length}件を除きます。「更新ZIPを保存」を押してください。`, 'info');
      }
      updateSaveButtonState();
      return;
    }

    if (msg.type === 'zipReady') {
      busy = false;
      el.analyzeBtn.disabled = false;
      el.cancelBtn.disabled = true;
      revokeUrls();

      const blob = new Blob([msg.zipBuffer], { type: 'application/zip' });
      activeZipUrl = URL.createObjectURL(blob);
      el.downloadLink.href = activeZipUrl;
      el.downloadLink.download = 'updated_logs_v2.zip';
      el.downloadLink.hidden = false;

      // Auto-expire Blob URL after 5 minutes
      revokeTimer = setTimeout(() => {
        revokeUrls();
      }, 5 * 60 * 1000);

      terminateWorker();
      el.saveBtn.disabled = true;
      setStatus(
        `保存準備完了（保持TXT${msg.verifiedOldCount}件・新出力${msg.verifiedNewCount}件のSHA-256一致検証済み）。下のリンクからダウンロードしてください。`,
        'info'
      );
      return;
    }
  });
  worker.addEventListener('error', () => {
    if (owner !== worker) return;
    invalidateAnalysis(true);
    busy = false;
    el.analyzeBtn.disabled = false;
    el.cancelBtn.disabled = true;
    setStatus('[E_WORKER_FAILURE] Worker処理が停止しました。入力サイズや形式を確認してください。', 'error');
    terminateWorker();
  });
}

async function runAnalyze() {
  if (busy) return;
  const baseFile = el.baseInput.files?.[0] || null;
  if (!baseFile) {
    setStatus('[E_BASE_REQUIRED] 既存ログZIPを選択してください。', 'error');
    return;
  }

  const mappingFile = el.mappingInput.files?.[0] || null;


  const sourceItems = sourceFileConfigs.map((cfg) => ({
    kind: cfg.kind,
    file: cfg.file,
    account: cfg.account,
    folder: cfg.folder,
    page: cfg.page,
  }));

  invalidateAnalysis(true);
  busy = true;
  el.analyzeBtn.disabled = true;
  el.cancelBtn.disabled = false;
  setStatus('照合を開始しています…');

  try {
    ensureWorker();
  } catch {
    invalidateAnalysis(true);
    setStatus('[E_WORKER_FAILURE] Workerを開始できません。', 'error');
    return;
  }
  worker.postMessage({
    type: 'analyze',
    baseFile,
    sourceItems,
    mappingFile,
    overrideMappingJson: editedMappingOverrideJson,
    mode: el.modeSelect.value,
    allowNewLog: el.allowNewLog.checked,
  });
}

function runSaveZip() {
  if (busy || !currentSummary || !currentSummary.canSave || currentSummary.noChanges || !worker) return;
  busy = true;
  el.saveBtn.disabled = true;
  el.analyzeBtn.disabled = true;
  el.cancelBtn.disabled = false;
  setStatus('更新ZIPを作成しています…');

  worker.postMessage({
    type: 'buildZip',
    warningsConfirmed: el.confirmWarnings.checked,
    mappingUpdateConfirmed: el.confirmMapping.checked,
  });
}

function triggerDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// Event bindings
el.baseInput.addEventListener('change', () => {
  editedMappingOverrideJson = null;
  invalidateAnalysis();
});

el.sourceInput.addEventListener('change', () => {
  const files = [...(el.sourceInput.files || [])];
  sourceFileConfigs = files.map((file) => {
    const isJson = file.name.toLowerCase().endsWith('.json');
    return {
      file,
      kind: isJson ? 'json' : 'zip',
      account: '',
      folder: '',
      page: 1,
    };
  });
  editedMappingOverrideJson = null;
  renderSourceMetaInputs();
  invalidateAnalysis();
});

el.mappingInput.addEventListener('change', () => {
  editedMappingOverrideJson = null;
  invalidateAnalysis();
});

el.modeSelect.addEventListener('change', () => invalidateAnalysis());
el.allowNewLog.addEventListener('change', () => invalidateAnalysis());
el.confirmWarnings.addEventListener('change', updateSaveButtonState);
el.confirmMapping.addEventListener('change', updateSaveButtonState);
el.reportIncludeDetails.addEventListener('change', updateReportPreview);

el.analyzeBtn.addEventListener('click', runAnalyze);
el.saveBtn.addEventListener('click', runSaveZip);

el.cancelBtn.addEventListener('click', () => {
  terminateWorker();
  busy = false;
  el.analyzeBtn.disabled = false;
  el.cancelBtn.disabled = true;
  invalidateAnalysis(true);
  setStatus('処理を中止し、作業メモリ参照を解放しました。', 'warn');
});

el.resetBtn.addEventListener('click', () => {
  terminateWorker();
  busy = false;
  el.baseInput.value = '';
  el.sourceInput.value = '';
  el.mappingInput.value = '';
  sourceFileConfigs = [];
  editedMappingOverrideJson = null;
  effectiveMappingJson = null;
  el.allowNewLog.checked = false;
  el.modeSelect.value = 'both';
  renderSourceMetaInputs();
  invalidateAnalysis(true);
  el.analyzeBtn.disabled = false;
  el.cancelBtn.disabled = true;
  setStatus('すべての選択とメモリ参照を消去しました。', 'info');
});

el.downloadReportBtn.addEventListener('click', () => {
  if (!currentSummary) return;
  if (activeReportUrl) URL.revokeObjectURL(activeReportUrl);
  const report = el.reportIncludeDetails.checked
    ? currentSummary.detailedReport
    : currentSummary.shareableReport;
  const blob = new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' });
  activeReportUrl = URL.createObjectURL(blob);
  const suffix = el.reportIncludeDetails.checked ? 'local-detail' : 'shareable';
  triggerDownload(activeReportUrl, `audit-report-${suffix}.json`);
});

el.downloadMappingBtn.addEventListener('click', () => {
  const jsonText = editedMappingOverrideJson || effectiveMappingJson;
  if (!jsonText) return;
  if (activeMappingUrl) URL.revokeObjectURL(activeMappingUrl);
  const blob = new Blob([jsonText + '\n'], { type: 'application/json' });
  activeMappingUrl = URL.createObjectURL(blob);
  triggerDownload(activeMappingUrl, 'mapping.updated.json');
});

window.addEventListener('pagehide', () => {
  terminateWorker();
  revokeUrls();
});

for (const input of [el.baseInput, el.sourceInput, el.mappingInput]) input.disabled = false;
