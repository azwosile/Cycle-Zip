/**
 * Honest format registry for Cycle-Zip:
 *   - SUPPORTED_FORMATS: every format implemented with exact protocol limits and real compatibility matrix.
 *   - UNSUPPORTED_FORMATS: formats that cannot (or are not yet suited to) form a browser-side cyclic archive,
 *     with plain, factual technical reasons.
 */

export const SUPPORTED_FORMATS = [
  {
    id: 'zip-deflate',
    label: '标准 ZIP (DEFLATE)',
    ext: '.zip',
    methodLabel: 'Method 8 · RFC 1951',
    protocolWindowBytes: 32768,
    browserMaxBytes: 32768,
    singleRingPayloadDesc: '约 31 KiB（压缩后）',
    multiRingRule: 'N 环共享同一个 32 KiB 滑动窗口，单环净上限约 ⌊32,763 / N⌋ B 扣除头部',
    compatibility: {
      win11: '原生支持',
      sevenZip: '原生支持',
      winrar: '原生支持',
      macos: '原生支持',
      linux: 'unzip / python 原生支持',
    },
    summary:
      '兼容性最高的标准格式。采用合规私有 Extra Field (0xCAFE) 消除裸夹缝字节，全文件仅保留唯一 EOCD 签名，并通过 GF(2) 线性求解精确 CRC-32。受 DEFLATE 32 KiB 窗口协议限制，适合文本、代码或小型素材。',
    highlight: '通用推荐',
  },
  {
    id: 'tar-zst',
    label: '大容量 TAR.ZST (Zstd)',
    ext: '.tar.zst',
    methodLabel: 'Zstandard · RFC 8878',
    protocolWindowBytes: 128 * 1024 * 1024,
    browserMaxBytes: 64 * 1024 * 1024,
    singleRingPayloadDesc: '协议上限 127 MiB（网页默认 64 MiB）',
    multiRingRule: 'N 环共享 Zstd 窗口（自动按需升级 16 / 32 / 64 / 128 MiB）',
    compatibility: {
      win11: '原生支持 (23H2+)',
      sevenZip: '支持 (v24.05+)',
      winrar: '支持 (v6.10+)',
      macos: '需 Keka 或命令行 zstd',
      linux: 'tar --zstd 原生支持',
    },
    summary:
      '突破 32 KiB 限制的主力大容量格式。利用 Zstd 的 Raw_Block、Skippable Frame 与最高 128 MiB 默认解码器安全窗口，可装下常规图片、音频与较大二进制文件。',
    highlight: '突破 32 KB',
  },
  {
    id: 'zip-zstd',
    label: '大容量 ZIP (Zstd M93)',
    ext: '.zip',
    methodLabel: 'Method 93 · Zstd in ZIP',
    protocolWindowBytes: 128 * 1024 * 1024,
    browserMaxBytes: 64 * 1024 * 1024,
    singleRingPayloadDesc: '协议上限 127 MiB（网页默认 64 MiB）',
    multiRingRule: 'N 环共享 16–128 MiB 窗口，Skippable Frame 绕开 ZIP 64 KiB Extra Field 限制',
    compatibility: {
      win11: '资源管理器不支持（需 7-Zip）',
      sevenZip: '支持 (v24.05+)',
      winrar: '较新版支持',
      macos: '需 Keka / 7zz',
      linux: '7zz / bsdtar 支持',
    },
    summary:
      '保留 .zip 扩展名与 MB 级窗口容量，内置全文件唯一 EOCD 签名与 GF(2) 精确 CRC-32。注意：Windows 11 资源管理器双击 .zip 仍走旧版 zipfldr 模块，需使用 7-Zip 24.05+ 打开。',
    highlight: '大窗口 ZIP',
  },
  {
    id: 'tar-gz',
    label: '标准 TAR.GZ (GZIP)',
    ext: '.tar.gz',
    methodLabel: 'RFC 1952 · DEFLATE + FEXTRA',
    protocolWindowBytes: 32768,
    browserMaxBytes: 32768,
    singleRingPayloadDesc: '约 30 KiB（压缩前，受 TAR 流制约）',
    multiRingRule: 'N 环共享 32 KiB 窗口，通过 RFC 1952 合规 FEXTRA 字段承载环模板',
    compatibility: {
      win11: '原生支持 (23H2+)',
      sevenZip: '原生支持',
      winrar: '原生支持',
      macos: '原生支持',
      linux: 'tar -xzf 原生支持',
    },
    summary:
      '类 Unix 与跨平台最常见的归档格式，使用标准 GZIP FEXTRA 字段存放循环模板，无裸垃圾字节，全环 CRC-32 与 ISIZE 严格合法。',
    highlight: '全平台原生',
  },
  {
    id: 'zip-deflate64',
    label: '扩展 ZIP (DEFLATE64)',
    ext: '.zip',
    methodLabel: 'Method 9 · Enhanced Deflate',
    protocolWindowBytes: 65536,
    browserMaxBytes: 65536,
    singleRingPayloadDesc: '约 63 KiB（压缩后）',
    multiRingRule: 'N 环共享 64 KiB 窗口，容量为标准 ZIP 的两倍',
    compatibility: {
      win11: '原生支持',
      sevenZip: '原生支持',
      winrar: '原生支持',
      macos: '不支持 (Error 79)',
      linux: 'Info-ZIP unzip 支持',
    },
    summary:
      'PKWARE 扩展的 64 KiB 窗口 DEFLATE，单环及多环容量直接翻倍；但 macOS 自带归档工具与 Python zipfile 不支持 Method 9。',
    highlight: '64 KiB 窗口',
  },
];

export const UNSUPPORTED_FORMATS = [
  {
    format: '纯 .tar / 无压缩 .zip (Method 0 STORE)',
    category: '数学上不可行',
    reason: '没有任何向后引用（复制历史输出）指令，解压输出体积必然严格小于输入体积（扣除头部），由鸽巢原理不可能形成有限大小的闭环。',
  },
  {
    format: '.bz2 / .tar.bz2 / .zip (BZIP2 Method 12)',
    category: '算法原生不支持',
    reason: '采用 BWT 全局块排序 + MTF + 霍夫曼编码，没有无压缩直通块，也没有显式 LZ77 历史回溯原语，无法构造携带任意载荷的固定点循环。',
  },
  {
    format: '.zip (LZMA1 Method 14)',
    category: '算法原生不支持',
    reason: '纯 LZMA1 是连续自适应区间编码（Range Coding）流，缺少字节对齐的无压缩字面块，每个字面字节都会改变概率状态，无法原样嵌套下一环。',
  },
  {
    format: '.tar.xz / .7z (LZMA2)',
    category: '理论可行 · 暂未纳入',
    reason: 'LZMA2 引入了无压缩块与大字典窗口，理论上可行；但零依赖纯前端需要精确实现 LZMA 区间编码器与复杂概率状态机，而 Zstd 已用更简洁的协议提供了同等 128 MiB 窗口。',
  },
  {
    format: '.br (Brotli, RFC 7932)',
    category: '归档生态不支持',
    reason: '仅用于 HTTP 单流压缩，缺乏通用多文件归档标准；Win11、官方 7-Zip、WinRAR、macOS 原生均不识别 .tar.br。',
  },
  {
    format: '.rar / .rar5',
    category: '闭源授权受限',
    reason: 'RARLAB 专有闭源格式，授权协议禁止第三方实现 RAR 编码器，无法作为开源纯前端生成目标。',
  },
  {
    format: '.tar.lz4 (LZ4 Frame)',
    category: '桌面解压生态过窄',
    reason: '块间依赖模式下支持 64 KiB 窗口且协议简单，但 Windows/macOS 原生工具、官方 7-Zip 与 WinRAR 均不原生支持，实用价值低。',
  },
];

export function getFormatMeta(formatId) {
  return SUPPORTED_FORMATS.find((f) => f.id === formatId) || null;
}

/**
 * Estimate available per-ring and total budget in bytes for the UI progress bar.
 */
export function estimateBudget(formatId, ringCount, unlock128MiB = false) {
  const meta = getFormatMeta(formatId);
  if (!meta) return { totalLimit: 0, perRingLimit: 0 };

  const isZstd = formatId === 'tar-zst' || formatId === 'zip-zstd';
  const rawWin = isZstd
    ? (unlock128MiB ? meta.protocolWindowBytes : meta.browserMaxBytes)
    : meta.protocolWindowBytes;

  // Reserve realistic framing & template overhead
  const overhead = isZstd
    ? 65536 * ringCount
    : (formatId === 'tar-gz' ? 1200 + 800 * ringCount : 500 + 320 * ringCount);

  const usable = Math.max(0, rawWin - overhead);
  // Exact cyclic-shift sliding window factor:
  // For N=1, no cyclic rotation is needed (max dist ≈ L_P).
  // For N>=2 equal rings, cyclic shift U_j || tail -> tail || U_j needs dist ≈ (2N-1)/N * L_P,
  // so total payload across all N rings is bounded by N/(2N-1) of the window.
  const shiftFactor = ringCount <= 1 ? 1.0 : (ringCount / (2 * ringCount - 1));
  const totalLimit = Math.floor(usable * (isZstd && ringCount >= 2 ? Math.min(shiftFactor, 0.48) : shiftFactor));
  const perRingLimit = Math.floor(totalLimit / ringCount);

  return {
    windowBytes: rawWin,
    totalLimit,
    perRingLimit,
  };
}
