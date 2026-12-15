/**
 * Cycle-Zip Frontend Controller
 * Pure static native ES Module, zero external dependencies, safe DOM rendering.
 */

import {
  SUPPORTED_FORMATS,
  getFormatMeta,
  estimateBudget,
} from './core/formats.js';
import { generateCycleArchive } from './core/engine.js';
import {
  clear,
  el,
  formatBytes,
  formatCrc32,
  utf8ByteLength,
  copyToClipboard,
  triggerDownload,
} from './ui/dom.js';
import { renderTopologySvg } from './ui/topology-svg.js';
import {
  buildBashVerifyCommand,
  buildPowerShellVerifyCommand,
  getVerifyHint,
} from './ui/verify-commands.js';
import { createUnpackStepper } from './ui/unpack-stepper.js';
import { initReferenceTabs } from './ui/reference-tabs.js';

const enc = new TextEncoder();

const state = {
  formatId: 'zip-deflate',
  unlock128MiB: false,
  rings: [],
  activeRingIdx: null,
  activeEdgeIdx: null,
  lastResult: null,
  lastResultFormatId: null,
  verifyShell: 'bash',
  isGenerating: false,
  configVersion: 0,
};

// DOM references
const contextWarnBanner = document.getElementById('contextWarnBanner');
const formatGrid = document.getElementById('formatGrid');
const selectedFormatBadge = document.getElementById('selectedFormatBadge');
const selectedFormatSummary = document.getElementById('selectedFormatSummary');
const zstdUnlockRow = document.getElementById('zstdUnlockRow');
const unlock128Checkbox = document.getElementById('unlock128Checkbox');

const ringCountButtons = document.getElementById('ringCountButtons');
const cycleChainPreview = document.getElementById('cycleChainPreview');
const tarNameWarnBanner = document.getElementById('tarNameWarnBanner');
const ringsContainer = document.getElementById('ringsContainer');

const topologyMount = document.getElementById('topologyMount');
const topologyBadge = document.getElementById('topologyBadge');

const budgetLabel = document.getElementById('budgetLabel');
const budgetPercent = document.getElementById('budgetPercent');
const budgetNumbers = document.getElementById('budgetNumbers');
const budgetProgressTrack = document.getElementById('budgetProgressTrack');
const budgetBar = document.getElementById('budgetBar');
const ringShareRow = document.getElementById('ringShareRow');
const budgetNote = document.getElementById('budgetNote');
const budgetGuide = document.getElementById('budgetGuide');

const generateBtn = document.getElementById('generateBtn');
const workerModeBadge = document.getElementById('workerModeBadge');
const statusText = document.getElementById('statusText');

const resultSection = document.getElementById('resultSection');
const resultSummary = document.getElementById('resultSummary');
const resultTelemetryRow = document.getElementById('resultTelemetryRow');
const resultRingList = document.getElementById('resultRingList');
const downloadEntryBtn = document.getElementById('downloadEntryBtn');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const unpackStepperMount = document.getElementById('unpackStepperMount');

const cmdTabBash = document.getElementById('cmdTabBash');
const cmdTabPs = document.getElementById('cmdTabPs');
const verifyCmdPre = document.getElementById('verifyCmdPre');
const copyCmdBtn = document.getElementById('copyCmdBtn');
const cmdHint = document.getElementById('cmdHint');
const themeToggle = document.getElementById('themeToggle');

// --- Worker management with startup error guard & main-thread fallback ---
let workerInstance = null;
let workerSupported = false;
let jobSeq = 0;

function disableWorkerFallback() {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // ignore terminate errors
    }
  }
  workerInstance = null;
  workerSupported = false;
  workerModeBadge.textContent = '主线程运行';
}

function initWorker() {
  if (typeof Worker === 'undefined') {
    disableWorkerFallback();
    return;
  }
  try {
    const workerUrl = new URL('./worker.js', import.meta.url);
    const w = new Worker(workerUrl, { type: 'module' });
    w.addEventListener('error', () => {
      // Catch asynchronous startup/module load errors before any job is sent
      if (!state.isGenerating) {
        disableWorkerFallback();
      }
    });
    workerInstance = w;
    workerSupported = true;
    workerModeBadge.textContent = '后台线程就绪';
  } catch {
    disableWorkerFallback();
  }
}

function runGenerateJob(formatId, rings) {
  if (!workerSupported || !workerInstance) {
    return generateCycleArchive(formatId, rings);
  }
  return new Promise((resolve, reject) => {
    const id = ++jobSeq;
    const activeWorker = workerInstance;
    const onMessage = (e) => {
      if (!e.data || e.data.id !== id) return;
      cleanup();
      if (e.data.ok) {
        resolve(e.data.result);
      } else {
        reject(new Error(e.data.message || '后台线程执行失败'));
      }
    };
    const onError = () => {
      cleanup();
      disableWorkerFallback();
      generateCycleArchive(formatId, rings).then(resolve, reject);
    };
    function cleanup() {
      activeWorker.removeEventListener('message', onMessage);
      activeWorker.removeEventListener('error', onError);
    }
    activeWorker.addEventListener('message', onMessage);
    activeWorker.addEventListener('error', onError);
    activeWorker.postMessage({ id, formatId, rings });
  });
}

// --- Secure context check ---
function checkSecureContext() {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    contextWarnBanner.textContent =
      '当前页面处于非安全 HTTP 上下文，浏览器未提供 crypto.subtle（无法在前端计算 SHA-256）。请改用 https://、http://localhost 或 http://127.0.0.1 访问。';
    contextWarnBanner.classList.remove('hidden');
  }
}

// --- Helpers ---
function isZstdFormat(formatId) {
  return formatId === 'tar-zst' || formatId === 'zip-zstd';
}

function isTarFormat(formatId) {
  return formatId === 'tar-gz' || formatId === 'tar-zst';
}

function defaultRingName(idx, total, ext) {
  const stem = total === 1 ? 'cycle' : `ring_${String.fromCharCode(97 + idx)}`;
  return `${stem}${ext}`;
}

function ensureRingExtensions() {
  const meta = getFormatMeta(state.formatId);
  const allExts = ['.tar.zst', '.tar.gz', '.zip'];
  state.rings.forEach((r, idx) => {
    let base = r.name || defaultRingName(idx, state.rings.length, meta.ext);
    for (const ext of allExts) {
      if (base.toLowerCase().endsWith(ext)) {
        base = base.slice(0, -ext.length);
        break;
      }
    }
    r.name = `${base}${meta.ext}`;
  });
}

// --- Unpack stepper instance ---
const unpackStepper = createUnpackStepper(unpackStepperMount, {
  onStepChange({ activeRingIdx, activeEdgeIdx }) {
    state.activeRingIdx = activeRingIdx;
    state.activeEdgeIdx = activeEdgeIdx;
    updateTopology();
  },
});

function invalidateResult() {
  state.configVersion += 1;
  unpackStepper.destroy();
  if (state.lastResult || !resultSection.classList.contains('hidden')) {
    state.lastResult = null;
    state.lastResultFormatId = null;
    state.activeEdgeIdx = null;
    resultSection.classList.add('hidden');
    clear(resultRingList);
    clear(resultTelemetryRow);
    clear(unpackStepperMount);
  }
}

function setStatus(msg, kind = '') {
  statusText.textContent = msg;
  statusText.className = `status-text${kind ? ` ${kind}` : ''}`;
}

// --- Topology sync ---
function updateTopology() {
  const verified = Boolean(state.lastResult);
  topologyBadge.textContent = verified
    ? `已生成 · ${state.lastResult.rings.length} 环`
    : `N = ${state.rings.length}`;
  topologyBadge.className = verified ? 'pill pill-ok mono' : 'pill pill-muted mono';

  renderTopologySvg(topologyMount, {
    rings: state.rings,
    activeRingIdx: state.activeRingIdx,
    activeEdgeIdx: state.activeEdgeIdx,
    verified,
    onSelectRing(idx) {
      state.activeRingIdx = idx;
      state.activeEdgeIdx = null;
      updateTopology();
      focusRingCard(idx);
    },
  });
}

function focusRingCard(idx) {
  const card = ringsContainer.querySelector(`[data-ring-idx="${idx}"]`);
  if (!card) return;
  ringsContainer.querySelectorAll('.ring-panel.focused').forEach((n) => n.classList.remove('focused'));
  card.classList.add('focused');
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  setTimeout(() => {
    if (state.activeRingIdx !== idx) card.classList.remove('focused');
  }, 1500);
}

// --- Format picker ---
function selectFormat(formatId) {
  state.formatId = formatId;
  invalidateResult();
  ensureRingExtensions();
  renderFormatCards();
  renderRings();
  updateBudgetUI();
  updateTopology();
  setStatus('');
}

function renderFormatCards() {
  clear(formatGrid);
  for (const fmt of SUPPORTED_FORMATS) {
    const isActive = fmt.id === state.formatId;
    const card = el(
      'button',
      {
        type: 'button',
        className: `format-card${isActive ? ' active' : ''}`,
        role: 'radio',
        'aria-checked': String(isActive),
        onClick: () => selectFormat(fmt.id),
      },
      [
        el('div', { className: 'format-card-top' }, [
          el('span', { className: 'format-title', text: fmt.label }),
          el('span', { className: 'format-tag', text: fmt.highlight }),
        ]),
        el('div', {
          className: 'format-meta',
          text: `${fmt.methodLabel} · 窗口 ${formatBytes(fmt.protocolWindowBytes)}`,
        }),
      ]
    );
    formatGrid.appendChild(card);
  }

  const current = getFormatMeta(state.formatId);
  selectedFormatBadge.textContent = `当前：${current.label}`;
  selectedFormatSummary.textContent = current.summary;
  zstdUnlockRow.classList.toggle('hidden', !isZstdFormat(state.formatId));
  unlock128Checkbox.checked = state.unlock128MiB;
}

// --- Ring count & chain preview ---
function updateRingCountButtons() {
  const count = state.rings.length;
  ringCountButtons.querySelectorAll('.seg-btn').forEach((btn) => {
    const isCur = Number(btn.dataset.count) === count;
    btn.classList.toggle('active', isCur);
    btn.setAttribute('aria-pressed', String(isCur));
  });
}

function updateChainPreview() {
  const names = state.rings.map((r) => r.name);
  if (names.length === 0) {
    cycleChainPreview.textContent = '';
    return;
  }
  cycleChainPreview.textContent = `${names.join(' → ')} → ${names[0]}`;
}

function checkTarFilenameLimits() {
  if (!isTarFormat(state.formatId)) {
    tarNameWarnBanner.classList.add('hidden');
    return;
  }
  const over = [];
  state.rings.forEach((r, idx) => {
    if (utf8ByteLength(r.name) > 100) {
      over.push(`第 ${idx + 1} 环名 (${utf8ByteLength(r.name)} B)`);
    }
    r.files.forEach((f) => {
      if (utf8ByteLength(f.name) > 100) {
        over.push(`第 ${idx + 1} 环文件「${f.name}」(${utf8ByteLength(f.name)} B)`);
      }
    });
  });
  if (over.length > 0) {
    tarNameWarnBanner.textContent = `POSIX ustar 协议限制单个文件名 UTF-8 编码不超过 100 字节（约 33 个汉字），以下名称将导致生成失败：${over.join('、')}。`;
    tarNameWarnBanner.classList.remove('hidden');
  } else {
    tarNameWarnBanner.classList.add('hidden');
  }
}

// --- Budget telemetry & calm smart-switch guide ---
function updateBudgetUI() {
  updateChainPreview();
  checkTarFilenameLimits();

  const N = state.rings.length;
  const budget = estimateBudget(state.formatId, N, state.unlock128MiB);
  const perRingSizes = state.rings.map((r) => r.files.reduce((s, f) => s + f.data.length, 0));
  const totalRaw = perRingSizes.reduce((a, b) => a + b, 0);
  const ratio = budget.totalLimit > 0 ? totalRaw / budget.totalLimit : 1;
  const pct = Math.min(100, Math.round(ratio * 100));

  budgetLabel.textContent = `已添加文件体积（${N} 环共用 ${formatBytes(budget.windowBytes)} 窗口）`;
  budgetPercent.textContent = `${Math.round(ratio * 100)}%`;
  budgetNumbers.textContent = `${formatBytes(totalRaw)} / 约 ${formatBytes(budget.totalLimit)}`;
  budgetProgressTrack.setAttribute('aria-valuenow', String(pct));

  budgetBar.style.width = `${pct}%`;
  budgetBar.classList.remove('warn', 'danger');
  if (ratio > 1) {
    budgetBar.classList.add('danger');
  } else if (ratio > 0.75) {
    budgetBar.classList.add('warn');
  }

  // Per-ring breakdown chips
  clear(ringShareRow);
  perRingSizes.forEach((sz, idx) => {
    const letter = String.fromCharCode(65 + idx);
    ringShareRow.appendChild(
      el('span', { className: 'ring-share-chip', text: `${letter}: ${formatBytes(sz)}` })
    );
  });

  const meta = getFormatMeta(state.formatId);
  const perRingNote = `均摊参考约 ${formatBytes(budget.perRingLimit)}/环。`;
  const zipNote =
    state.formatId === 'zip-deflate' || state.formatId === 'zip-deflate64'
      ? '文本与代码会先经 DEFLATE 预压缩，实际占用可能小于原始体积。'
      : state.formatId === 'tar-gz'
        ? 'TAR 头部按 512 B 对齐；单环实际可用 TAR 流约为窗口一半。'
        : '已压缩媒体文件（JPG/PNG/MP4 等）的有效占用接近原文件体积。';
  budgetNote.textContent = `${meta.multiRingRule}。${perRingNote}${zipNote}`;

  // Calm smart-switch guide aligned strictly with estimateBudget()
  clear(budgetGuide);
  const isZstd = isZstdFormat(state.formatId);
  const zstdMax128 = estimateBudget('tar-zst', N, true).totalLimit;
  if (!isZstd && totalRaw > budget.totalLimit && totalRaw <= zstdMax128) {
    const actions = [];
    if (state.formatId === 'zip-deflate' && totalRaw <= estimateBudget('zip-deflate64', N).totalLimit) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-xs',
          text: '切换至 DEFLATE64 (64 KiB)',
          onClick: () => selectFormat('zip-deflate64'),
        })
      );
    }
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-xs btn-primary',
        text: '切换至 TAR.ZST (Zstd)',
        onClick: () => selectFormat('tar-zst'),
      })
    );
    budgetGuide.append(
      el('span', { text: '当前文件体积超出所选格式窗口，可切换至更大窗口格式（保留已添加文件）：' }),
      el('div', { className: 'budget-guide-actions' }, actions)
    );
    budgetGuide.classList.remove('hidden');
  } else if (isZstd && !state.unlock128MiB) {
    const unlockedBudget = estimateBudget(state.formatId, N, true);
    if (totalRaw > budget.totalLimit && totalRaw <= unlockedBudget.totalLimit) {
      budgetGuide.append(
        el('span', {
          text: `当前文件体积超过网页默认 64 MiB 窗口估算上限（约 ${formatBytes(budget.totalLimit)}），可手动允许使用 128 MiB 窗口：`,
        }),
        el('div', { className: 'budget-guide-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-xs btn-primary',
            text: '允许使用 128 MiB 窗口',
            onClick: () => {
              state.unlock128MiB = true;
              unlock128Checkbox.checked = true;
              updateBudgetUI();
            },
          }),
        ])
      );
      budgetGuide.classList.remove('hidden');
    } else {
      budgetGuide.classList.add('hidden');
    }
  } else {
    budgetGuide.classList.add('hidden');
  }
}

// --- Ring Editor ---
async function addFilesToRing(ringIdx, fileList) {
  const ring = state.rings[ringIdx];
  if (!ring) return;
  for (const file of Array.from(fileList)) {
    const buf = new Uint8Array(await file.arrayBuffer());
    ring.files.push({ name: file.name, data: buf });
  }
  invalidateResult();
  renderRings();
  updateBudgetUI();
  updateTopology();
}

function renderRings() {
  clear(ringsContainer);
  const N = state.rings.length;

  state.rings.forEach((ring, idx) => {
    const letter = String.fromCharCode(65 + idx);
    const nextLetter = String.fromCharCode(65 + ((idx + 1) % N));
    const ringSize = ring.files.reduce((s, f) => s + f.data.length, 0);

    const panel = el('div', {
      className: `ring-panel${state.activeRingIdx === idx ? ' focused' : ''}`,
      dataset: { ringIdx: idx },
      onMouseenter: () => {
        if (state.activeRingIdx !== idx) {
          state.activeRingIdx = idx;
          state.activeEdgeIdx = null;
          updateTopology();
        }
      },
    });

    const clearBtn =
      ring.files.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-danger-text',
            text: '清空',
            onClick: () => {
              ring.files = [];
              invalidateResult();
              renderRings();
              updateBudgetUI();
              updateTopology();
            },
          })
        : null;

    const ringTitleText =
      N === 1
        ? '第 1 环（解压后还原自身）'
        : `第 ${idx + 1} 环 → 包含环 ${nextLetter}`;

    const head = el('div', { className: 'ring-panel-head' }, [
      el('div', { className: 'ring-title-wrap' }, [
        el('span', { className: 'ring-letter', text: letter }),
        el('span', { className: 'ring-title', text: ringTitleText }),
      ]),
      el('div', { className: 'ring-head-right' }, [
        el('span', { className: 'muted xsmall mono', text: formatBytes(ringSize) }),
        clearBtn,
      ]),
    ]);

    const nameInvalid = isTarFormat(state.formatId) && utf8ByteLength(ring.name) > 100;
    const nameInput = el('input', {
      type: 'text',
      className: `ring-name-input${nameInvalid ? ' invalid' : ''}`,
      value: ring.name,
      'aria-label': `第 ${idx + 1} 环文件名`,
      onInput: (e) => {
        ring.name = e.target.value;
        invalidateResult();
        updateChainPreview();
        checkTarFilenameLimits();
        updateTopology();
        const invalidNow = isTarFormat(state.formatId) && utf8ByteLength(ring.name) > 100;
        nameInput.classList.toggle('invalid', invalidNow);
      },
    });

    const fileInput = el('input', {
      type: 'file',
      multiple: true,
      className: 'hidden',
      onChange: async (e) => {
        if (e.target.files && e.target.files.length > 0) {
          await addFilesToRing(idx, e.target.files);
          e.target.value = '';
        }
      },
    });

    const dropZone = el('div', {
      className: 'drop-zone',
      role: 'button',
      tabindex: '0',
      text: '点击选择文件，或拖放到此处加入本环',
      onClick: () => fileInput.click(),
      onKeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fileInput.click();
        }
      },
      onDragover: (e) => {
        e.preventDefault();
        dropZone.classList.add('dragover');
      },
      onDragleave: () => {
        dropZone.classList.remove('dragover');
      },
      onDrop: async (e) => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        if (e.dataTransfer && e.dataTransfer.files.length > 0) {
          await addFilesToRing(idx, e.dataTransfer.files);
        }
      },
    });

    // File list
    const list = el('ul', { className: 'file-list' });
    if (ring.files.length === 0) {
      list.appendChild(
        el('li', { className: 'muted xsmall', text: '暂无附加文件（可留空，仅包含下一环压缩包）' })
      );
    } else {
      ring.files.forEach((f, fIdx) => {
        list.appendChild(
          el('li', { className: 'file-item' }, [
            el('span', { className: 'file-item-name', text: f.name, title: f.name }),
            el('span', { className: 'file-item-meta' }, [
              el('span', { className: 'mono', text: formatBytes(f.data.length) }),
              el('button', {
                type: 'button',
                className: 'btn btn-danger-text',
                text: '移除',
                onClick: () => {
                  ring.files.splice(fIdx, 1);
                  invalidateResult();
                  renderRings();
                  updateBudgetUI();
                  updateTopology();
                },
              }),
            ]),
          ])
        );
      });
    }

    // Inline text file adder
    const fnInput = el('input', { type: 'text', placeholder: '文件名（如 note.txt）' });
    const txtInput = el('input', { type: 'text', placeholder: '文件内容' });
    const addTextFile = () => {
      const fn = fnInput.value.trim() || `note_${ring.files.length + 1}.txt`;
      const content = txtInput.value || '';
      ring.files.push({ name: fn, data: enc.encode(content) });
      invalidateResult();
      renderRings();
      updateBudgetUI();
      updateTopology();
    };
    txtInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addTextFile();
      }
    });

    const adder = el('div', { className: 'inline-text-adder' }, [
      el('div', { className: 'inline-text-row' }, [
        fnInput,
        txtInput,
        el('button', {
          type: 'button',
          className: 'btn btn-sm',
          text: '新建文本文件',
          onClick: addTextFile,
        }),
      ]),
    ]);

    panel.append(head, nameInput, fileInput, dropZone, list, adder);
    ringsContainer.appendChild(panel);
  });
}

function setRingCount(count, preserveExisting = true) {
  const meta = getFormatMeta(state.formatId);
  const next = [];
  for (let i = 0; i < count; i++) {
    if (preserveExisting && state.rings[i]) {
      next.push(state.rings[i]);
    } else {
      next.push({
        name: defaultRingName(i, count, meta.ext),
        files: [],
      });
    }
  }
  state.rings = next;
  state.activeRingIdx = null;
  state.activeEdgeIdx = null;
  invalidateResult();
  ensureRingExtensions();
  updateRingCountButtons();
  renderRings();
  updateBudgetUI();
  updateTopology();
}

function applyPreset(count) {
  const meta = getFormatMeta(state.formatId);
  state.rings = [];
  for (let i = 0; i < count; i++) {
    const label = String.fromCharCode(65 + i);
    const nextLabel = String.fromCharCode(65 + ((i + 1) % count));
    const fileName = `ring_${label.toLowerCase()}_note.txt`;
    const content = `这是第 ${i + 1} 环（环 ${label}）。\n解压同目录下的压缩包后会进入环 ${nextLabel}。\n`;
    state.rings.push({
      name: defaultRingName(i, count, meta.ext),
      files: [{ name: fileName, data: enc.encode(content) }],
    });
  }
  state.activeRingIdx = null;
  state.activeEdgeIdx = null;
  invalidateResult();
  updateRingCountButtons();
  renderRings();
  updateBudgetUI();
  updateTopology();
  setStatus('');
}

// --- Result rendering ---
function updateVerifyCommandView() {
  if (!state.lastResult) return;
  const formatId = state.lastResultFormatId;
  const rings = state.lastResult.rings;
  const isBash = state.verifyShell === 'bash';

  cmdTabBash.classList.toggle('active', isBash);
  cmdTabBash.setAttribute('aria-selected', String(isBash));
  cmdTabPs.classList.toggle('active', !isBash);
  cmdTabPs.setAttribute('aria-selected', String(!isBash));

  verifyCmdPre.textContent = isBash
    ? buildBashVerifyCommand(formatId, rings)
    : buildPowerShellVerifyCommand(formatId, rings);
  cmdHint.textContent = getVerifyHint(formatId, state.verifyShell);
}

function renderResult(result, formatId, inputSnapshot) {
  state.lastResult = result;
  state.lastResultFormatId = formatId;
  resultSection.classList.remove('hidden');

  const meta = getFormatMeta(formatId);
  resultSummary.textContent = `${meta.label} · ${result.rings.length} 环 · ${result.elapsedMs} ms`;

  // Telemetry chips (handling format-specific stats safely)
  clear(resultTelemetryRow);
  const stats = result.stats || {};
  const isZstd = isZstdFormat(formatId);
  if (typeof stats.windowUsed === 'number' && typeof stats.windowMax === 'number') {
    const metricLabel = isZstd ? '单环峰值体积' : '最大回溯距离';
    const maxLabel = stats.windowLabel || formatBytes(stats.windowMax);
    resultTelemetryRow.appendChild(
      el('span', {
        className: 'telemetry-chip',
        text: `${metricLabel} ${formatBytes(stats.windowUsed)} / 窗口 ${maxLabel}`,
      })
    );
  }
  if (typeof stats.kSlot === 'number') {
    resultTelemetryRow.appendChild(
      el('span', {
        className: 'telemetry-chip',
        text: `固定编码槽位 k=${stats.kSlot}`,
        title: 'DEFLATE 固定霍夫曼回溯复制段长度参数',
      })
    );
  }
  if (typeof stats.singularPad === 'number' && stats.singularPad > 0) {
    resultTelemetryRow.appendChild(
      el('span', {
        className: 'telemetry-chip',
        text: `GF(2) 校验矩阵补齐 +${stats.singularPad} B`,
        title: '为保证线性方程组可逆而追加的合规对齐字节',
      })
    );
  }

  // Per-ring result cards
  clear(resultRingList);
  result.rings.forEach((r, idx) => {
    const copyShaBtn = el('button', {
      type: 'button',
      className: 'btn btn-xs',
      text: '复制',
      onClick: async () => {
        try {
          await copyToClipboard(r.sha256);
          copyShaBtn.textContent = '已复制';
          setTimeout(() => {
            copyShaBtn.textContent = '复制';
          }, 1400);
        } catch {
          copyShaBtn.textContent = '失败';
        }
      },
    });

    const row = el('div', { className: 'result-row' }, [
      el('div', { className: 'result-row-top' }, [
        el('div', { className: 'result-row-title' }, [
          el('strong', { text: `第 ${idx + 1} 环：${r.name}` }),
          el('span', {
            className: 'muted xsmall mono',
            text: `${formatBytes(r.bytes.length)} (${r.bytes.length.toLocaleString()} B)`,
          }),
        ]),
        el('button', {
          type: 'button',
          className: 'btn btn-xs',
          text: '下载此环',
          onClick: () => triggerDownload(r.name, r.bytes),
        }),
      ]),
      el('div', { className: 'result-row-meta mono' }, [
        el('span', { text: `CRC-32: ${formatCrc32(r.crc32)}` }),
      ]),
      el('div', { className: 'sha-row' }, [
        el('span', { className: 'sha-text mono', text: `SHA-256: ${r.sha256}` }),
        copyShaBtn,
      ]),
    ]);
    resultRingList.appendChild(row);
  });

  unpackStepper.setData(result.rings, inputSnapshot);
  updateVerifyCommandView();
  updateTopology();
}

// --- Subtle pointer-tracking specular glass sheen ---
function initGlassSpecular() {
  if (
    !window.matchMedia ||
    !window.matchMedia('(hover: hover) and (pointer: fine)').matches ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return;
  }

  let rafId = 0;
  let lastEvent = null;
  document.addEventListener(
    'pointermove',
    (e) => {
      lastEvent = e;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const target = lastEvent.target && lastEvent.target.closest('.panel, .format-card');
        if (!target) return;
        const rect = target.getBoundingClientRect();
        target.style.setProperty('--mx', `${(lastEvent.clientX - rect.left).toFixed(1)}px`);
        target.style.setProperty('--my', `${(lastEvent.clientY - rect.top).toFixed(1)}px`);
      });
    },
    { passive: true }
  );
}

// --- Event bindings ---
ringCountButtons.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  const count = Number(btn.dataset.count);
  if (count >= 1 && count <= 6) {
    setRingCount(count, true);
  }
});

unlock128Checkbox.addEventListener('change', (e) => {
  state.unlock128MiB = e.target.checked;
  updateBudgetUI();
});

document.getElementById('preset1Ring').addEventListener('click', () => applyPreset(1));
document.getElementById('preset2Ring').addEventListener('click', () => applyPreset(2));
document.getElementById('preset3Ring').addEventListener('click', () => applyPreset(3));

generateBtn.addEventListener('click', async () => {
  if (state.isGenerating) return;
  const isZstd = isZstdFormat(state.formatId);
  const N = state.rings.length;
  const totalRaw = state.rings.reduce(
    (sum, r) => sum + r.files.reduce((s, f) => s + f.data.length, 0),
    0
  );
  if (isZstd && !state.unlock128MiB) {
    const safeBudget = estimateBudget(state.formatId, N, false);
    if (totalRaw > safeBudget.totalLimit || totalRaw > 64 * 1024 * 1024) {
      setStatus(
        `当前文件体积超过网页默认 64 MiB 窗口保护上限（${N} 环约 ${formatBytes(safeBudget.totalLimit)}）。如需继续，请先勾选允许使用 128 MiB 窗口。`,
        'err'
      );
      return;
    }
  }

  state.isGenerating = true;
  generateBtn.disabled = true;
  const jobVersion = state.configVersion;
  const startTime = performance.now();
  setStatus('正在构造循环结构并计算 CRC-32 校验和...');
  const timer = setInterval(() => {
    const sec = ((performance.now() - startTime) / 1000).toFixed(1);
    setStatus(`正在构造循环结构并计算 CRC-32 校验和（已耗时 ${sec} s）...`);
  }, 150);

  const snapshotFormat = state.formatId;
  const inputSnapshot = state.rings.map((r) => ({
    name: r.name,
    files: r.files.map((f) => ({ name: f.name, data: f.data })),
  }));

  try {
    const result = await runGenerateJob(snapshotFormat, inputSnapshot);
    if (state.configVersion !== jobVersion) {
      // User modified configuration while job was in flight; discard stale output
      setStatus('配置已在生成期间发生变更，已忽略旧结果，请重新点击生成。');
      return;
    }
    renderResult(result, snapshotFormat, inputSnapshot);
    setStatus(`生成完成，共 ${result.rings.length} 环，总耗时 ${result.elapsedMs} ms。`, 'ok');
  } catch (err) {
    if (state.configVersion === jobVersion) {
      setStatus(`生成失败：${err && err.message ? err.message : err}`, 'err');
    }
  } finally {
    clearInterval(timer);
    state.isGenerating = false;
    generateBtn.disabled = false;
  }
});

downloadEntryBtn.addEventListener('click', () => {
  if (!state.lastResult || !state.lastResult.rings.length) return;
  const first = state.lastResult.rings[0];
  triggerDownload(first.name, first.bytes);
});

downloadAllBtn.addEventListener('click', () => {
  if (!state.lastResult) return;
  state.lastResult.rings.forEach((r, idx) => {
    setTimeout(() => triggerDownload(r.name, r.bytes), idx * 250);
  });
});

cmdTabBash.addEventListener('click', () => {
  state.verifyShell = 'bash';
  updateVerifyCommandView();
});

cmdTabPs.addEventListener('click', () => {
  state.verifyShell = 'powershell';
  updateVerifyCommandView();
});

copyCmdBtn.addEventListener('click', async () => {
  try {
    await copyToClipboard(verifyCmdPre.textContent);
    copyCmdBtn.textContent = '已复制';
    setTimeout(() => {
      copyCmdBtn.textContent = '复制校验命令';
    }, 1500);
  } catch {
    copyCmdBtn.textContent = '复制失败，请手动选中';
  }
});

function updateThemeButtonLabel() {
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  const isDark =
    current === 'dark' ||
    (!current && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  themeToggle.textContent = isDark ? '浅色主题' : '暗色主题';
}

themeToggle.addEventListener('click', () => {
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  const isDark =
    current === 'dark' ||
    (!current && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const next = isDark ? 'light' : 'dark';
  root.setAttribute('data-theme', next);
  try {
    localStorage.setItem('cycle-zip-theme', next);
  } catch {
    // ignore storage restrictions
  }
  updateThemeButtonLabel();
});

// --- Initialize ---
checkSecureContext();
initWorker();
initGlassSpecular();
updateThemeButtonLabel();
initReferenceTabs();
renderFormatCards();
applyPreset(2);
