# Cycle-Zip

Cycle-Zip 是一个纯静态、零外部依赖的网页端多环闭环压缩包生成与验证实验室。

它可以生成形如 $A_0 \to A_1 \to \dots \to A_{N-1} \to A_0$ 的循环压缩包：使用通用解压软件依次解压 $N$ 层后，得到的最终压缩包与最初的入口压缩包在字节层面完全一致（SHA-256 相同），并且每一环都可以附带不同的自定义文件。

- 在线演示（GitHub Pages）：<https://azwosile.github.io/Cycle-Zip/>
- 仓库地址：<https://github.com/azwosile/Cycle-Zip>
- 协作与重构指南：见根目录 [`AGENTS.md`](./AGENTS.md)

## 支持的格式与上限

以下窗口上限均按各压缩协议在标准解码器下的安全最大值配置。多环（$N \ge 2$）因需要执行循环移位拷贝，所有环共享同一个滑动窗口（总有效载荷约占窗口的 $\frac{N}{2N-1}$）。

| 格式 | 压缩方法 | 协议窗口上限 | 单环载荷参考 | Win11 | 7-Zip | WinRAR | macOS | Linux |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **标准 ZIP** (`.zip`) | Method 8 (DEFLATE) | 32 KiB | 约 31 KiB（压缩后） | 原生支持 | 原生支持 | 原生支持 | 原生支持 | `unzip` / `zipfile` |
| **大容量 TAR.ZST** (`.tar.zst`) | Zstandard (RFC 8878) | 128 MiB | 协议上限 127 MiB（网页默认 64 MiB） | 原生支持 (23H2+) | 支持 (v24.05+) | 支持 (v6.10+) | 需 Keka / `zstd` | `tar --zstd` |
| **大容量 ZIP** (`.zip`) | Method 93 (Zstd) | 128 MiB | 协议上限 127 MiB（网页默认 64 MiB） | 需 7-Zip | 支持 (v24.05+) | 较新版支持 | 需 Keka / `7zz` | `7zz` / `bsdtar` |
| **标准 TAR.GZ** (`.tar.gz`) | RFC 1952 (DEFLATE + FEXTRA) | 32 KiB | 约 30 KiB | 原生支持 (23H2+) | 原生支持 | 原生支持 | 原生支持 | `tar -xzf` |
| **扩展 ZIP** (`.zip`) | Method 9 (DEFLATE64) | 64 KiB | 约 63 KiB（压缩后） | 原生支持 | 原生支持 | 原生支持 | 不支持 | Info-ZIP `unzip` |

实现要点：

- **标准 ZIP** 与 **ZIP (DEFLATE64)** 采用 PKWARE 合规私有 Extra Field (`0xCAFE`) 承载循环模板，无裸夹缝字节，全文件仅保留唯一的 EOCD 签名 (`PK\x05\x06`)，并通过 GF(2) 线性方程组求解精确 CRC-32。
- **TAR.ZST** 与 **ZIP (Zstd M93)** 采用零 FSE 查表的纯 JavaScript RFC 8878 编码器（`Raw_Block`、`RLE_Block`、`Skippable_Frame` 与 `RLE_Mode` 单序列复制块），按需自动升级 16 / 32 / 64 / 128 MiB 窗口（`ZSTD_WINDOWLOG_LIMIT_DEFAULT = 27`）。网页默认开启 64 MiB 保护阈值，可在界面中手动解锁至 128 MiB。

## 明确不支持的压缩格式

| 格式 | 归类 | 说明 |
| :--- | :--- | :--- |
| **纯 `.tar` / 无压缩 `.zip` (Method 0 STORE)** | 数学上不可行 | 没有历史回溯复制指令，由鸽巢原理不可能在有限体积内闭合。 |
| **`.bz2` / `.tar.bz2` / `.zip` (BZIP2 M12)** | 算法原生不支持 | 基于 BWT 全局块排序，既无无压缩直通块，也无显式 LZ77 回溯指令。 |
| **`.zip` (LZMA1 Method 14)** | 算法原生不支持 | 连续自适应区间编码，缺少字节对齐的无压缩字面块，无法原样嵌套下一环。 |
| **`.tar.xz` / `.7z` (LZMA2)** | 理论可行，暂未纳入 | 协议支持大字典与无压缩块，但零依赖纯前端实现区间编码复杂度较高，当前由同样具备 128 MiB 窗口的 Zstd 替代。 |
| **`.br` (Brotli)** | 归档生态不支持 | 面向 HTTP 单流压缩，主流桌面解压软件无通用 `.tar.br` 支持。 |
| **`.rar` / `.rar5`** | 闭源授权受限 | 专有格式授权不允许第三方实现开源编码器。 |
| **`.tar.lz4`** | 桌面生态过窄 | Windows、macOS、官方 7-Zip 与 WinRAR 均不原生支持。 |

## 目录结构与分层

项目采用前后端/逻辑解耦的纯原生 ES Module 结构，无构建步骤、无运行时第三方依赖：

```text
Cycle-Zip/
├── index.html                   # 静态页面入口（GitHub Pages 根目录）
├── assets/
│   ├── css/
│   │   └── style.css            # 样式表（支持明暗主题）
│   └── js/
│       ├── app.js               # 前端交互与视图控制层
│       └── core/                # 纯算法与格式编码核心（浏览器 / Node 通用）
│           ├── engine.js        # 统一生成入口 generateCycleArchive 与 sha256Hex
│           ├── formats.js       # 支持/不支持格式元数据与容量预算 estimateBudget
│           ├── crc32.js         # IEEE CRC-32 与 O(log N) GF(2) 耦合线性求解器
│           ├── deflate.js       # RFC 1951 DEFLATE / Method 9 DEFLATE64 位流原语
│           ├── tar.js           # POSIX ustar 512B 对齐头部构建
│           ├── zstd.js          # RFC 8878 零 FSE Zstd 编码原语
│           ├── zip-cycle.js     # Method 8 / Method 9 多环 ZIP 编码器
│           ├── gz-cycle.js      # RFC 1952 多环 TAR.GZ 编码器
│           └── zstd-cycle.js    # 多环 TAR.ZST 与 ZIP Method 93 编码器
├── tests/
│   └── verify.mjs               # 13 项外部解压工具闭环验证测试
├── package.json                 # 仅声明 "type": "module" 与 test 脚本，零依赖
├── AGENTS.md                    # 面向 AI 代理与开发者的前端改造与工程约束说明
└── LICENSE                      # MIT License
```

### 核心调用接口示例

`assets/js/core/` 可独立于当前 UI 运行（同时兼容浏览器 ES Module 与 Node.js 18+）：

```js
import { generateCycleArchive } from './assets/js/core/engine.js';
import { SUPPORTED_FORMATS, UNSUPPORTED_FORMATS, estimateBudget } from './assets/js/core/formats.js';

const enc = new TextEncoder();
const result = await generateCycleArchive('zip-deflate', [
  { name: 'ring_a.zip', files: [{ name: 'a.txt', data: enc.encode('Ring A') }] },
  { name: 'ring_b.zip', files: [{ name: 'b.txt', data: enc.encode('Ring B') }] },
]);

// result.rings[0] -> { name, bytes: Uint8Array, crc32, sha256 }
// result.elapsedMs -> number
```

## 本地运行与独立验证

由于页面使用原生 ES Module，请通过本地 HTTP 服务打开（不要直接双击 `file://`）：

```bash
python -m http.server 8080
# 访问 http://localhost:8080
```

运行 13 项外部解压工具闭环验证（需要本机安装 Node.js 18+ 以及 `7z`、`unzip`、`python3`、`gzip`、`zstd`、`tar`）：

```bash
npm test
```

测试脚本会调用上述外部工具按环序完整解压一圈，并核对：

1. 最终解压出的压缩包与入口压缩包 SHA-256 完全一致；
2. 每一环附带的自定义文件字节内容完全一致；
3. `.zip` 格式全文件仅出现 1 次 `PK\x05\x06` EOCD 签名，且零报错、零警告。

## 许可协议

MIT License
