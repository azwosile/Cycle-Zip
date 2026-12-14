import {
  SUPPORTED_FORMATS,
  UNSUPPORTED_FORMATS,
  getFormatMeta,
  estimateBudget,
} from './core/formats.js';
import { generateCycleArchive } from './core/engine.js';

const enc = new TextEncoder();

const state = {
  formatId: 'zip-deflate',
  unlock128MiB: false,
  rings: [],
  lastResult: null,
};

// DOM references
const formatGrid = document.getElementById('formatGrid');
const selectedFormatBadge = document.getElementById('selectedFormatBadge');
const zstdUnlockRow = document.getElementById('zstdUnlockRow');
const unlock128Checkbox = document.getElementById('unlock128Checkbox');
const ringCountSelect = document.getElementById('ringCountSelect');
const cycleChainPreview = document.getElementById('cycleChainPreview');
const budgetLabel = document.getElementById('budgetLabel');
const budgetNumbers = document.getElementById('budgetNumbers');
const budgetBar = document.getElementById('budgetBar');
const budgetNote = document.getElementById('budgetNote');
const ringsContainer = document.getElementById('ringsContainer');
const generateBtn = document.getElementById('generateBtn');
const statusText = document.getElementById('statusText');
const resultSection = document.getElementById('resultSection');
const resultSummary = document.getElementById('resultSummary');
const resultRingList = document.getElementById('resultRingList');
const downloadEntryBtn = document.getElementById('downloadEntryBtn');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const verifyCmdPre = document.getElementById('verifyCmdPre');
const copyCmdBtn = document.getElementById('copyCmdBtn');
const supportedTableBody = document.getElementById('supportedTableBody');
const unsupportedTableBody = document.getElementById('unsupportedTableBody');
const themeToggle = document.getElementById('themeToggle');

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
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
  ringCountSelect.value = String(count);
  ensureRingExtensions();
  renderRings();
  updateBudgetUI();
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
  ringCountSelect.value = String(count);
  renderRings();
  updateBudgetUI();
  setStatus('');
}

function renderFormatCards() {
  formatGrid.textContent = '';
  for (const fmt of SUPPORTED_FORMATS) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `format-card${fmt.id === state.formatId ? ' active' : ''}`;
    card.setAttribute('role', 'radio');
    card.setAttribute('aria-checked', String(fmt.id === state.formatId));

    const top = document.createElement('div');
    top.className = 'format-card-top';

    const title = document.createElement('span');
    title.className = 'format-title';
    title.textContent = fmt.label;

    const tag = document.createElement('span');
    tag.className = 'format-tag';
    tag.textContent = fmt.highlight;

    top.append(title, tag);

    const metaLine = document.createElement('div');
    metaLine.className = 'format-meta';
    metaLine.textContent = `${fmt.methodLabel} · 窗口 ${formatBytes(fmt.protocolWindowBytes)}`;

    const desc = document.createElement('p');
    desc.className = 'format-desc';
    desc.textContent = fmt.summary;

    card.append(top, metaLine, desc);
    card.addEventListener('click', () => {
      state.formatId = fmt.id;
      ensureRingExtensions();
      renderFormatCards();
      renderRings();
      updateBudgetUI();
      setStatus('');
    });
    formatGrid.appendChild(card);
  }

  const current = getFormatMeta(state.formatId);
  selectedFormatBadge.textContent = `当前：${current.label}`;
  const isZstd = state.formatId === 'tar-zst' || state.formatId === 'zip-zstd';
  zstdUnlockRow.classList.toggle('hidden', !isZstd);
}

function updateChainPreview() {
  const names = state.rings.map((r) => r.name);
  if (names.length === 0) {
    cycleChainPreview.textContent = '';
    return;
  }
  cycleChainPreview.textContent = `${names.join('  →  ')}  →  ${names[0]}`;
}

function updateBudgetUI() {
  updateChainPreview();
  const N = state.rings.length;
  const budget = estimateBudget(state.formatId, N, state.unlock128MiB);
  const totalRaw = state.rings.reduce(
    (sum, r) => sum + r.files.reduce((s, f) => s + f.data.length, 0),
    0
  );
  const ratio = budget.totalLimit > 0 ? totalRaw / budget.totalLimit : 1;
  const pct = Math.min(100, Math.round(ratio * 100));

  budgetLabel.textContent = `当前有效载荷总计（${N} 环共享窗口）`;
  budgetNumbers.textContent = `${formatBytes(totalRaw)} / 约 ${formatBytes(budget.totalLimit)}`;
  budgetBar.style.width = `${pct}%`;
  budgetBar.classList.remove('warn', 'danger');
  if (ratio > 1) {
    budgetBar.classList.add('danger');
  } else if (ratio > 0.8) {
    budgetBar.classList.add('warn');
  }

  const meta = getFormatMeta(state.formatId);
  const perRingNote = `建议单环平均不超过约 ${formatBytes(budget.perRingLimit)}。`;
  const zipNote =
    state.formatId === 'zip-deflate' || state.formatId === 'zip-deflate64'
      ? '文本与代码会先被标准 DEFLATE 压缩，因此原始文本可大于此估算值。'
      : '若待打包文件本身已压缩（如 JPG/PNG/MP4），有效载荷大小接近原文件大小。';
  budgetNote.textContent = `${meta.multiRingRule}。${perRingNote}${zipNote}`;
}

async function addFilesToRing(ringIdx, fileList) {
  const ring = state.rings[ringIdx];
  if (!ring) return;
  for (const file of Array.from(fileList)) {
    const buf = new Uint8Array(await file.arrayBuffer());
    ring.files.push({ name: file.name, data: buf });
  }
  renderRings();
  updateBudgetUI();
}

function renderRings() {
  ringsContainer.textContent = '';
  const N = state.rings.length;

  state.rings.forEach((ring, idx) => {
    const panel = document.createElement('div');
    panel.className = 'ring-panel';

    const head = document.createElement('div');
    head.className = 'ring-panel-head';

    const title = document.createElement('span');
    title.className = 'ring-title';
    const nextIdx = (idx + 1) % N;
    title.textContent = `第 ${idx + 1} 环（解压后指向第 ${nextIdx + 1} 环）`;

    const ringSize = ring.files.reduce((s, f) => s + f.data.length, 0);
    const sizeBadge = document.createElement('span');
    sizeBadge.className = 'muted small mono';
    sizeBadge.textContent = formatBytes(ringSize);

    head.append(title, sizeBadge);

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'ring-name-input';
    nameInput.value = ring.name;
    nameInput.setAttribute('aria-label', `第 ${idx + 1} 环文件名`);
    nameInput.addEventListener('input', (e) => {
      ring.name = e.target.value;
      updateChainPreview();
    });

    // Drop zone + hidden file input
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.className = 'hidden';
    fileInput.addEventListener('change', async (e) => {
      if (e.target.files && e.target.files.length > 0) {
        await addFilesToRing(idx, e.target.files);
        e.target.value = '';
      }
    });

    const dropZone = document.createElement('div');
    dropZone.className = 'drop-zone';
    dropZone.textContent = '点击选择文件，或将文件拖放到此处';
    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => {
      dropZone.classList.remove('dragover');
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files.length > 0) {
        await addFilesToRing(idx, e.dataTransfer.files);
      }
    });

    // File list
    const list = document.createElement('ul');
    list.className = 'file-list';
    if (ring.files.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'muted small';
      empty.textContent = '暂无附加文件（可留空，仅包含下一环压缩包）';
      list.appendChild(empty);
    } else {
      ring.files.forEach((f, fIdx) => {
        const li = document.createElement('li');
        li.className = 'file-item';

        const fnSpan = document.createElement('span');
        fnSpan.className = 'file-item-name';
        fnSpan.textContent = f.name;
        fnSpan.title = f.name;

        const metaWrap = document.createElement('span');
        metaWrap.className = 'file-item-meta';

        const szSpan = document.createElement('span');
        szSpan.className = 'mono';
        szSpan.textContent = formatBytes(f.data.length);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger-text';
        delBtn.textContent = '移除';
        delBtn.addEventListener('click', () => {
          ring.files.splice(fIdx, 1);
          renderRings();
          updateBudgetUI();
        });

        metaWrap.append(szSpan, delBtn);
        li.append(fnSpan, metaWrap);
        list.appendChild(li);
      });
    }

    // Inline quick text file adder
    const adder = document.createElement('div');
    adder.className = 'inline-text-adder';

    const row = document.createElement('div');
    row.className = 'inline-text-row';

    const fnInput = document.createElement('input');
    fnInput.type = 'text';
    fnInput.placeholder = '文件名（如 memo.txt）';

    const txtInput = document.createElement('input');
    txtInput.type = 'text';
    txtInput.placeholder = '输入文本内容';

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn btn-sm';
    addBtn.textContent = '添加';
    addBtn.addEventListener('click', () => {
      const fn = fnInput.value.trim() || `note_${ring.files.length + 1}.txt`;
      const content = txtInput.value || '';
      ring.files.push({ name: fn, data: enc.encode(content) });
      renderRings();
      updateBudgetUI();
    });

    row.append(fnInput, txtInput, addBtn);
    adder.appendChild(row);

    panel.append(head, nameInput, fileInput, dropZone, list, adder);
    ringsContainer.appendChild(panel);
  });
}

function setStatus(msg, kind = '') {
  statusText.textContent = msg;
  statusText.className = `status-text${kind ? ` ${kind}` : ''}`;
}

function triggerDownload(name, bytes) {
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildVerifyCommand(formatId, rings) {
  const lines = ['# 1. 查看初始入口文件的 SHA-256'];
  const first = rings[0].name;
  lines.push(`sha256sum "${first}"`);
  lines.push('');
  lines.push(`# 2. 按环序连续解压 ${rings.length} 次（每层解压到独立目录）`);

  let curPath = first;
  rings.forEach((r, idx) => {
    const outDir = `step_${idx + 1}`;
    const nextName = rings[(idx + 1) % rings.length].name;
    if (formatId === 'zip-deflate') {
      lines.push(`unzip -q "${curPath}" -d "${outDir}"`);
    } else if (formatId === 'zip-deflate64' || formatId === 'zip-zstd') {
      lines.push(`7z x -y "-o${outDir}" "${curPath}"`);
    } else if (formatId === 'tar-gz') {
      lines.push(`mkdir -p "${outDir}" && tar -xzf "${curPath}" -C "${outDir}"`);
    } else if (formatId === 'tar-zst') {
      lines.push(`mkdir -p "${outDir}" && tar --zstd -xf "${curPath}" -C "${outDir}"`);
    }
    curPath = `${outDir}/${nextName}`;
  });

  lines.push('');
  lines.push('# 3. 对比最终得到的压缩包 SHA-256（应与第 1 步完全一致）');
  lines.push(`sha256sum "${curPath}"`);
  return lines.join('\n');
}

function renderResult(result) {
  state.lastResult = result;
  resultSection.classList.remove('hidden');

  const meta = getFormatMeta(state.formatId);
  resultSummary.textContent = `${meta.label} · ${result.rings.length} 环 · 耗时 ${result.elapsedMs} ms`;

  resultRingList.textContent = '';
  result.rings.forEach((r, idx) => {
    const row = document.createElement('div');
    row.className = 'result-row';

    const main = document.createElement('div');
    main.className = 'result-row-main';

    const title = document.createElement('div');
    title.innerHTML = ''; // safe: using textContent below
    const strong = document.createElement('strong');
    strong.textContent = `第 ${idx + 1} 环：${r.name}`;
    const sz = document.createElement('span');
    sz.className = 'muted mono';
    sz.textContent = `  (${formatBytes(r.bytes.length)} / ${r.bytes.length.toLocaleString()} B)`;
    title.append(strong, sz);

    const sha = document.createElement('div');
    sha.className = 'sha-line';
    sha.textContent = `SHA-256: ${r.sha256}`;

    main.append(title, sha);

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn btn-sm';
    dlBtn.textContent = '下载此环';
    dlBtn.addEventListener('click', () => triggerDownload(r.name, r.bytes));

    row.append(main, dlBtn);
    resultRingList.appendChild(row);
  });

  verifyCmdPre.textContent = buildVerifyCommand(state.formatId, result.rings);
}

function renderTables() {
  supportedTableBody.textContent = '';
  for (const f of SUPPORTED_FORMATS) {
    const tr = document.createElement('tr');
    const cells = [
      `${f.label} (${f.ext})`,
      formatBytes(f.protocolWindowBytes),
      f.singleRingPayloadDesc,
      f.compatibility.win11,
      f.compatibility.sevenZip,
      f.compatibility.winrar,
      f.compatibility.macos,
      f.compatibility.linux,
    ];
    cells.forEach((txt, i) => {
      const td = document.createElement('td');
      td.textContent = txt;
      if (i === 0) td.style.fontWeight = '600';
      tr.appendChild(td);
    });
    supportedTableBody.appendChild(tr);
  }

  unsupportedTableBody.textContent = '';
  for (const u of UNSUPPORTED_FORMATS) {
    const tr = document.createElement('tr');
    [u.format, u.category, u.reason].forEach((txt, i) => {
      const td = document.createElement('td');
      td.textContent = txt;
      if (i === 0) td.style.fontWeight = '600';
      tr.appendChild(td);
    });
    unsupportedTableBody.appendChild(tr);
  }
}

// Event bindings
ringCountSelect.addEventListener('change', (e) => {
  setRingCount(Number(e.target.value), true);
});

unlock128Checkbox.addEventListener('change', (e) => {
  state.unlock128MiB = e.target.checked;
  updateBudgetUI();
});

document.getElementById('preset1Ring').addEventListener('click', () => applyPreset(1));
document.getElementById('preset2Ring').addEventListener('click', () => applyPreset(2));
document.getElementById('preset3Ring').addEventListener('click', () => applyPreset(3));

generateBtn.addEventListener('click', async () => {
  const isZstd = state.formatId === 'tar-zst' || state.formatId === 'zip-zstd';
  const totalRaw = state.rings.reduce(
    (sum, r) => sum + r.files.reduce((s, f) => s + f.data.length, 0),
    0
  );
  if (isZstd && !state.unlock128MiB && totalRaw > 64 * 1024 * 1024) {
    setStatus('载荷超过网页默认 64 MiB 保护上限。如需继续，请先勾选上方的 128 MiB 解锁选项。', 'err');
    return;
  }

  generateBtn.disabled = true;
  setStatus('正在计算循环结构与 GF(2) CRC-32 校验值...');
  try {
    // Allow UI status text to repaint before synchronous computation
    await new Promise((r) => setTimeout(r, 15));
    const result = await generateCycleArchive(state.formatId, state.rings);
    renderResult(result);
    setStatus(`生成完成，共 ${result.rings.length} 环，耗时 ${result.elapsedMs} ms。`, 'ok');
  } catch (err) {
    setStatus(`生成失败：${err.message || err}`, 'err');
  } finally {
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

copyCmdBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(verifyCmdPre.textContent);
    copyCmdBtn.textContent = '已复制';
    setTimeout(() => {
      copyCmdBtn.textContent = '复制验证命令';
    }, 1500);
  } catch {
    copyCmdBtn.textContent = '复制失败，请手动选中';
  }
});

themeToggle.addEventListener('click', () => {
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  const isDark =
    current === 'dark' ||
    (!current && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  root.setAttribute('data-theme', isDark ? 'light' : 'dark');
});

// Initialize
renderFormatCards();
renderTables();
applyPreset(2);
