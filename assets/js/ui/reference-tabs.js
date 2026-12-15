/**
 * Reference deck: Supported Matrix, Unsupported Formats (single source of truth from formats.js),
 * and Implementation Principles + Historical Lineage.
 */

import { SUPPORTED_FORMATS, UNSUPPORTED_FORMATS } from '../core/formats.js';
import { clear, el, formatBytes } from './dom.js';

function compatDotClass(text) {
  const s = String(text || '');
  if (s.includes('不支持') || s.includes('需 7-Zip')) return 'dot-danger';
  if (s.includes('需 ') || s.includes('23H2') || s.includes('v24') || s.includes('v6') || s.includes('较新')) {
    return 'dot-warn';
  }
  return 'dot-ok';
}

function renderCompatCell(text) {
  return el('td', {}, [
    el('span', { className: 'compat-cell' }, [
      el('span', { className: `status-dot ${compatDotClass(text)}`, 'aria-hidden': 'true' }),
      el('span', { text }),
    ]),
  ]);
}

const PRINCIPLES = [
  {
    title: '为什么能够形成闭环',
    body: '无压缩归档受鸽巢原理限制，包内文件一定严格小于外层包。但 DEFLATE 与 Zstd 都提供“无压缩原样块”与“向后引用复制指令（LZ77）”。把描述归档框架本身的字节放进无压缩模板，再用回溯指令复制模板并微调首尾，就能在有限体积内重建下一环压缩包。',
  },
  {
    title: '为什么标准 ZIP 卡在 32 KiB',
    body: 'RFC 1951 将标准 DEFLATE 的 LZ77 最大回溯距离硬编码为 32,768 字节（32 KiB）。要装下更大的文件，必须切换到更大滑动窗口的协议：例如 DEFLATE64（64 KiB）或 Zstandard（默认解码器安全上限 128 MiB）。',
  },
  {
    title: 'CRC-32 循环依赖怎么解决',
    body: '每一环头部都必须记录下一环压缩包的 CRC-32，而修改头部里的 CRC-32 又会改变当前环自身的 CRC-32。由于 CRC-32 在二元域 GF(2) 上是仿射线性变换，本项目直接构造 32×N 阶线性方程组并用高斯消元一次求出精确解，无需暴力搜索。',
  },
];

const LINEAGE = [
  {
    name: 'droste.zip（Erling Ellingsen）',
    year: '~2009',
    desc: '早期极具代表性的 ZIP Quine，不仅能解压出自身，还附带了一张额外图片；原始生成方法后来失传。',
  },
  {
    name: 'Zip Files All The Way Down（Russ Cox）',
    year: '2010',
    desc: '经典技术文章，系统说明了如何用 LZ77 字面块与重复块构造带任意头尾的递归归档，并给出 r.zip、r.gz 与 r.tar.gz。',
  },
  {
    name: 'wgreenberg/quine.zip & honno/gzip-quine',
    year: '2016–2023',
    desc: '面向教学与交互理解的开源实验，分别以 JavaScript 谜题和分步教程形式拆解 LZ77 / GZIP 自包含构造。',
  },
  {
    name: 'zip-quine-generator（Ruben Van Mello）',
    year: '2024',
    desc: '硕士论文与 MDPI 论文配套的 Kotlin CLI 工具，支持附带额外文件的单环 ZIP Quine 以及双环互锁的 Loopy Zip（多线程暴力求解 CRC-32）。',
  },
  {
    name: 'Zstd Quine 与跨格式接力实验',
    year: '2025–2026',
    desc: '社区开始探索使用 Zstandard 突破 32 KiB 窗口（.tar.zst Quine）以及跨多格式接力循环（compress-quine-relay）。',
  },
  {
    name: 'Cycle-Zip（本项目）',
    year: '2026',
    desc: '纯静态浏览器本地实验室：零依赖支持 5 种格式（最高 128 MiB Zstd 窗口）、任意 N 环闭环与 GF(2) 毫秒级精确 CRC-32 求解。',
  },
];

export function initReferenceTabs() {
  const supportedBody = document.getElementById('supportedTableBody');
  const unsupportedBody = document.getElementById('unsupportedTableBody');
  const theoryContent = document.getElementById('theoryContent');

  // 1. Supported table from formats.js
  clear(supportedBody);
  for (const f of SUPPORTED_FORMATS) {
    const tr = el('tr', {}, [
      el('td', {}, [
        el('strong', { text: f.label }),
        el('div', { className: 'mono xsmall muted', text: `${f.ext} · ${f.methodLabel}` }),
      ]),
      el('td', { className: 'mono', text: formatBytes(f.protocolWindowBytes) }),
      el('td', { text: f.singleRingPayloadDesc }),
      renderCompatCell(f.compatibility.win11),
      renderCompatCell(f.compatibility.sevenZip),
      renderCompatCell(f.compatibility.winrar),
      renderCompatCell(f.compatibility.macos),
      renderCompatCell(f.compatibility.linux),
    ]);
    supportedBody.appendChild(tr);
  }

  // 2. Unsupported table from formats.js
  clear(unsupportedBody);
  for (const u of UNSUPPORTED_FORMATS) {
    const tr = el('tr', {}, [
      el('td', {}, [el('strong', { text: u.format })]),
      el('td', {}, [el('span', { className: 'pill pill-muted', text: u.category })]),
      el('td', { text: u.reason }),
    ]);
    unsupportedBody.appendChild(tr);
  }

  // 3. Principles & historical lineage
  clear(theoryContent);
  const principleGrid = el(
    'div',
    { className: 'explainer-grid' },
    PRINCIPLES.map((p) =>
      el('div', { className: 'explainer-item' }, [
        el('h3', { text: p.title }),
        el('p', { text: p.body }),
      ])
    )
  );

  const lineageHeading = el('h3', {
    className: 'lineage-title',
    text: '同类项目与技术演进脉络',
  });

  const lineageList = el(
    'div',
    { className: 'lineage-list' },
    LINEAGE.map((item) =>
      el('div', { className: 'lineage-card' }, [
        el('div', { className: 'lineage-card-head' }, [
          el('span', { className: 'lineage-name', text: item.name }),
          el('span', { className: 'lineage-year', text: item.year }),
        ]),
        el('p', { className: 'lineage-desc', text: item.desc }),
      ])
    )
  );

  theoryContent.append(principleGrid, lineageHeading, lineageList);

  // Tab switching
  const tabs = [
    { btn: document.getElementById('btnTabSupported'), panel: document.getElementById('tabSupported') },
    { btn: document.getElementById('btnTabUnsupported'), panel: document.getElementById('tabUnsupported') },
    { btn: document.getElementById('btnTabTheory'), panel: document.getElementById('tabTheory') },
  ];

  tabs.forEach(({ btn, panel }) => {
    btn.addEventListener('click', () => {
      tabs.forEach((t) => {
        const active = t.btn === btn;
        t.btn.classList.toggle('active', active);
        t.btn.setAttribute('aria-selected', String(active));
        t.panel.classList.toggle('hidden', !active);
      });
    });
  });
}
