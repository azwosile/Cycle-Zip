/**
 * N-ring cyclic `.tar.gz` (GZIP, RFC 1952) encoder.
 * Uses RFC 1952 compliant FEXTRA (FLG=0x04) to store cyclic shift templates cleanly,
 * 32 KiB DEFLATE window, and GF(2) exact coupled CRC-32 solver (over decompressed TAR stream).
 */

import { crc32, solveCoupledCrc32 } from './crc32.js';
import { makeStoredBlockHeader, emitFixedHuffmanBlock } from './deflate.js';
import { makeTarEntry, makeTarHeader, padTo512 } from './tar.js';
import { concatBytes } from './zstd.js';

function u16(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}

function u32(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}

function writeU32(buf, off, v) {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >>> 8) & 0xff;
  buf[off + 2] = (v >>> 16) & 0xff;
  buf[off + 3] = (v >>> 24) & 0xff;
}

// 10-byte RFC 1952 GZIP header with FEXTRA (FLG = 0x04), OS = 3 (Unix)
const GZ_HDR_FEXTRA = new Uint8Array([0x1f, 0x8b, 0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);

export function buildTarGzCycle(rings) {
  const t0 = performance.now();
  const N = rings.length;
  if (N < 1) throw new Error('At least 1 ring is required.');

  const payloadTars = rings.map((r) =>
    concatBytes(r.files.map((f) => makeTarEntry(f.name, f.data)))
  );

  for (let singularPad = 0; singularPad <= 8; singularPad++) {
    const res = tryBuildTarGz(rings, payloadTars, singularPad);
    if (res) {
      res.stats.elapsedMs = +(performance.now() - t0).toFixed(2);
      return res;
    }
  }
  throw new Error('GF(2) CRC-32 solver failed across all padding retries for .tar.gz.');
}

function tryBuildTarGz(rings, payloadTars, singularPad) {
  const N = rings.length;
  const MAX_WIN = 32768;

  const estU = payloadTars.reduce((s, b) => s + b.length + 512 + 180, 0);
  let K_SLOT = Math.max(128, Math.ceil((estU + 1200) / 258) * 5 + 180);

  for (let slotAttempt = 0; slotAttempt < 3; slotAttempt++) {
    const headLens = payloadTars.map((b) => b.length + 512);
    const uLens = [];
    for (let i = 0; i < N; i++) {
      const extraPad = i === 0 ? singularPad : 0;
      uLens.push(headLens[i] + K_SLOT + 8 + extraPad);
    }
    const L_U = uLens.reduce((a, b) => a + b, 0);
    const eLen = 12 + L_U;
    const bLens = headLens.map((h) => h + eLen);

    const maxBLen = Math.max(...bLens);
    if (maxBLen + 5 > MAX_WIN) {
      const over = maxBLen + 5 - MAX_WIN;
      throw new RangeError(
        `.tar.gz 32 KiB window exceeded by ${over} bytes (B=${maxBLen} B). Reduce payload size or ring count.`
      );
    }

    let kBytes = new Array(N).fill(null).map(() => new Uint8Array(Math.min(64, K_SLOT)));
    let kLens = kBytes.map((b) => b.length);
    let zLens = new Array(N).fill(1024);
    let converged = false;
    let overflowSlot = false;

    for (let iter = 0; iter < 10; iter++) {
      const nextKBytes = new Array(N);
      const nextKLens = new Array(N);
      const nextZLens = new Array(N);

      for (let i = 0; i < N; i++) {
        const j = (i + 1) % N;
        const eJStart = headLens[i];
        const uSeqStart = eJStart + 12;
        let pos = bLens[i];

        const ops = [];

        ops.push({ type: 'lit', bytes: makeStoredBlockHeader(bLens[j], false) });
        pos += 5;

        if (pos - uSeqStart > MAX_WIN) {
          throw new RangeError(`.tar.gz back-reference distance (${pos - uSeqStart}) exceeds 32768 B.`);
        }
        ops.push({ type: 'copy', dist: pos - uSeqStart, len: headLens[j] });
        pos += headLens[j];

        if (pos - eJStart > MAX_WIN) {
          throw new RangeError(`.tar.gz back-reference distance (${pos - eJStart}) exceeds 32768 B.`);
        }
        ops.push({ type: 'copy', dist: pos - eJStart, len: 12 });
        pos += 12;

        const uNextSeqStart = pos;
        if (N === 1) {
          if (pos - uSeqStart > MAX_WIN) {
            throw new RangeError(`.tar.gz back-reference distance (${pos - uSeqStart}) exceeds 32768 B.`);
          }
          ops.push({ type: 'copy', dist: pos - uSeqStart, len: L_U });
          pos += L_U;
        } else {
          const tailLen = L_U - uLens[j];
          const srcTail = uSeqStart + uLens[j];
          if (pos - srcTail > MAX_WIN) {
            throw new RangeError(`.tar.gz back-reference distance (${pos - srcTail}) exceeds 32768 B.`);
          }
          ops.push({ type: 'copy', dist: pos - srcTail, len: tailLen });
          pos += tailLen;

          if (pos - uSeqStart > MAX_WIN) {
            throw new RangeError(`.tar.gz back-reference distance (${pos - uSeqStart}) exceeds 32768 B.`);
          }
          ops.push({ type: 'copy', dist: pos - uSeqStart, len: uLens[j] });
          pos += uLens[j];
        }

        const uJFresh = N === 1 ? uNextSeqStart : uNextSeqStart + L_U - uLens[j];

        const kJSrc = uJFresh + headLens[j];
        ops.push({ type: 'copy', dist: pos - kJSrc, len: kLens[j] });
        pos += kLens[j];

        const fJSrc = uJFresh + headLens[j] + K_SLOT;
        ops.push({ type: 'copy', dist: pos - fJSrc, len: 8 });
        pos += 8;

        const producedZjLen = pos - eJStart;

        const zeroPad = padTo512(producedZjLen) + 1024;
        ops.push({ type: 'lit', bytes: new Uint8Array([0x00]) });
        ops.push({ type: 'copy', dist: 1, len: zeroPad - 1 });
        pos += zeroPad;

        const kb = emitFixedHuffmanBlock(ops, { deflate64: false, isFinal: true });
        if (kb.length > K_SLOT) {
          K_SLOT = kb.length + 32;
          overflowSlot = true;
          break;
        }
        nextKBytes[i] = kb;
        nextKLens[i] = kb.length;
      }

      if (overflowSlot) break;

      for (let i = 0; i < N; i++) {
        nextZLens[i] = eLen + 5 + bLens[i] + nextKLens[i] + 8;
      }

      let same = true;
      for (let i = 0; i < N; i++) {
        if (nextKLens[i] !== kLens[i] || nextZLens[i] !== zLens[i]) {
          same = false;
          break;
        }
      }
      kBytes = nextKBytes;
      kLens = nextKLens;
      zLens = nextZLens;
      if (same) {
        converged = true;
        break;
      }
    }

    if (overflowSlot) continue;
    if (!converged) throw new Error('.tar.gz encoder did not converge.');

    const isizes = new Array(N);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      isizes[i] = headLens[i] + zLens[j] + padTo512(zLens[j]) + 1024;
    }

    const uBufs = new Array(N);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const kPad = new Uint8Array(K_SLOT);
      kPad.set(kBytes[i], 0);
      const parts = [
        payloadTars[i],
        makeTarHeader(rings[j].name, zLens[j]),
        kPad,
        u32(0),
        u32(isizes[i] >>> 0),
      ];
      if (i === 0 && singularPad > 0) parts.push(new Uint8Array(singularPad));
      uBufs[i] = concatBytes(parts);
    }

    const buildE = (startRing) => {
      const parts = [GZ_HDR_FEXTRA, u16(L_U)];
      for (let k = 0; k < N; k++) parts.push(uBufs[(startRing + k) % N]);
      return concatBytes(parts);
    };

    const buildZ = (i, crcArr) => {
      const j = (i + 1) % N;
      const headI = uBufs[i].subarray(0, headLens[i]);
      const eI = buildE(i);
      const eJ = buildE(j);
      const bI = concatBytes([headI, eJ]);
      return concatBytes([
        eI,
        makeStoredBlockHeader(bI.length, false),
        bI,
        kBytes[i],
        u32(crcArr[i]),
        u32(isizes[i] >>> 0),
      ]);
    };

    const zeroCrcs = new Uint32Array(N);
    const baseCrcs = new Uint32Array(N);
    const occurrences = new Array(N);

    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const zj = buildZ(j, zeroCrcs);
      const headI = uBufs[i].subarray(0, headLens[i]);
      const tarStream = concatBytes([headI, zj, new Uint8Array(padTo512(zj.length) + 1024)]);
      baseCrcs[i] = crc32(tarStream);

      const occ = [];
      const zBase = headLens[i];

      let off = zBase + 12;
      for (let k = 0; k < N; k++) {
        const r = (j + k) % N;
        occ.push({ ring: r, pos: off + headLens[r] + K_SLOT });
        off += uLens[r];
      }

      const jNext = (j + 1) % N;
      off = zBase + eLen + 5 + headLens[j] + 12;
      for (let k = 0; k < N; k++) {
        const r = (jNext + k) % N;
        occ.push({ ring: r, pos: off + headLens[r] + K_SLOT });
        off += uLens[r];
      }

      occ.push({ ring: j, pos: zBase + zLens[j] - 8 });
      occurrences[i] = occ;
    }

    const solved = solveCoupledCrc32(baseCrcs, isizes, occurrences);
    if (!solved) return null;

    for (let r = 0; r < N; r++) {
      writeU32(uBufs[r], headLens[r] + K_SLOT, solved[r]);
    }

    const finalRings = [];
    for (let i = 0; i < N; i++) {
      const bytes = buildZ(i, solved);
      finalRings.push({
        name: rings[i].name,
        bytes,
        crc32: crc32(bytes),
      });
    }

    return {
      format: 'tar-gz',
      rings: finalRings,
      stats: {
        windowUsed: maxBLen + 5,
        windowMax: MAX_WIN,
        kSlot: K_SLOT,
        singularPad,
      },
    };
  }

  throw new Error('.tar.gz exceeded K_SLOT retries.');
}
