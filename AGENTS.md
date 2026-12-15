# AGENTS.md — Cycle-Zip 开发与前端改造指南

本文件面向后续接手本项目（尤其是进行前端界面大改、交互重构或新功能迭代）的 AI 编码代理与开发者，明确架构边界、核心 API 契约、不可破坏的约束与验证方式。

## 1. 项目定位与硬性约束

- **定位**：纯静态、零构建、零外部依赖的多环闭环压缩包生成与验证实验室，直接托管于 GitHub Pages（`https://azwosile.github.io/Cycle-Zip/`，`main` 分支根目录 `/`）。
- **零外部依赖**：不得引入 CDN 脚本/字体/图标库，不得引入需要 `npm install` 或打包构建（Webpack/Vite 等）才能部署的运行时依赖。浏览器必须能直接加载原生 ES Module 运行。
- **相对路径约束**：GitHub Pages 部署在子路径 `/Cycle-Zip/` 下，HTML/CSS/JS 中所有资源引用必须使用相对路径（如 `./assets/css/style.css`、`./assets/js/app.js`），禁止以 `/assets/...` 开头。
- **文案与风格基调**：保持**平实、易懂、冷静、客观**的中文表达。禁止夸大宣传、禁用感叹号堆砌的营销口吻，必须保留真实的容量上限、浏览器兼容差异以及明确不支持的格式说明。

## 2. 分层边界（前端大改重点）

### 稳定核心层（`assets/js/core/*`）— 默认不要改动

`assets/js/core/` 下的 9 个模块已经过 13 项外部解压工具（`7z`、`unzip`、`python3 -m zipfile`、`gzip`、`zstd`、`tar`）的严格 SHA-256 闭环验证。**除非修复已复现的编码器缺陷，否则前端重构时不要修改 `assets/js/core/`。**

### 前端表现与交互层（可自由大改）

- `index.html`
- `assets/css/style.css`（可按需拆分多个 CSS 文件，保持零外部依赖）
- `assets/js/app.js`（可按需在 `assets/js/ui/` 或 `assets/js/workers/` 下拆分模块）

## 3. 核心 API 契约（前端可直接消费）

前端层只需导入以下两个核心入口即可，无需直接耦合底层位流/编码器模块：

### 3.1 `assets/js/core/engine.js`

```js
import { generateCycleArchive, sha256Hex } from './core/engine.js';
```

- `generateCycleArchive(formatId, rings)`
  - `formatId`: `'zip-deflate' | 'zip-deflate64' | 'tar-gz' | 'tar-zst' | 'zip-zstd'`
  - `rings`: `Array<{ name?: string, files: Array<{ name: string, data: Uint8Array }> }>`（长度 ≥ 1）
  - 返回值 `Promise<Result>`：
    ```js
    {
      format: string,
      rings: [
        {
          name: string,        // 规范化且去重后的文件名（已补全正确后缀）
          bytes: Uint8Array,   // 最终可下载的压缩包字节流
          crc32: number,       // 无符号 32 位 CRC-32
          sha256: string,      // 64 位小写十六进制 SHA-256
        }
      ],
      stats: {
        windowUsed: number,
        windowMax: number,
        windowLabel?: string,
        kSlot?: number,
        singularPad?: number,
        elapsedMs?: number,
      },
      elapsedMs: number,       // 统一总耗时（毫秒）
    }
    ```
  - 异常行为：若载荷超出协议滑动窗口（或遇到其他参数错误），抛出带有具体字节数的 `RangeError` 或 `Error`，前端需直接清晰地展示给用户。
- `sha256Hex(bytes: Uint8Array): Promise<string>`
  - 浏览器端走 `crypto.subtle.digest`，Node 端自动回退 `node:crypto`。

### 3.2 `assets/js/core/formats.js`

```js
import {
  SUPPORTED_FORMATS,
  UNSUPPORTED_FORMATS,
  getFormatMeta,
  estimateBudget,
} from './core/formats.js';
```

- `SUPPORTED_FORMATS`：5 种支持格式的单一数据源（含 `id`, `label`, `ext`, `methodLabel`, `protocolWindowBytes`, `browserMaxBytes`, `singleRingPayloadDesc`, `multiRingRule`, `compatibility`, `summary`, `highlight`）。
- `UNSUPPORTED_FORMATS`：7 种不支持格式的单一数据源（含 `format`, `category`, `reason`）。
- `estimateBudget(formatId, ringCount, unlock128MiB = false)`：
  - 返回 `{ windowBytes, totalLimit, perRingLimit }`。
  - 已内置 $N \ge 2$ 时的循环移位系数 $\frac{N}{2N-1}$，前端容量进度条应直接调用此函数，不要在 UI 中手写另一套估算公式。

## 4. 前端大改必须保留的功能与安全底线

1. **单一数据源**：格式卡片、协议上限、兼容性矩阵、不支持格式清单必须从 `formats.js` 动态渲染，避免与核心层脱节。
2. **安全 DOM 渲染**：用户输入的文件名、环名、文本内容一律通过 `textContent` 或 `document.createElement` 写入，禁止拼接到 `innerHTML` 中，防止 XSS。
3. **Zstd 内存保护**：`tar-zst` 与 `zip-zstd` 的协议安全窗口为 128 MiB，但网页默认应维持 64 MiB 软上限，并提供显式开关由用户手动解锁至 128 MiB。
4. **环扩展名联动**：切换格式时自动同步各环文件名后缀（`.zip` / `.tar.gz` / `.tar.zst`），并清晰展示闭环路径（如 `ring_a.zip → ring_b.zip → ring_a.zip`）。
5. **独立验证引导**：生成结果区应保留每环的字节数、完整 SHA-256、单独下载入口，以及可复制的本机命令行独立验证指令（`sha256sum` + 对应格式的 `unzip` / `7z` / `tar`），体现“不自证清白、交由第三方工具验证”的原则。
6. **大文件不卡死主线程（可选优化方向）**：生成数十 MiB 的 Zstd 闭环包时计算为同步执行，前端重构时可将 `generateCycleArchive` 封装进原生 Module Web Worker（`new Worker('./assets/js/worker.js', { type: 'module' })`）以提升大文件交互流畅度。

## 5. 本地预览、验证与发布

- **语法检查**：
  ```bash
  node --check assets/js/app.js
  ```
- **外部工具闭环测试**（若改动 `assets/js/core/` 则必须运行且 13/13 全绿）：
  ```bash
  npm test
  ```
- **本地预览**（必须使用 HTTP 服务以支持 ES Module）：
  ```bash
  python -m http.server 8080
  ```
- **发布上线**：推送到 `origin main` 后，GitHub Pages 会自动重新构建并发布到 `https://azwosile.github.io/Cycle-Zip/`。
