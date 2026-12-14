/**
 * High-compatibility N-ring cyclic .zip encoder.
 * Supports:
 *   - Method 8 (DEFLATE, RFC 1951, 32 KiB sliding window)
 *   - Method 9 (DEFLATE64, PKWARE Enhanced Deflate, 64 KiB sliding window)
 *
 * Key compatibility guarantees:
 *   - Zero slack space (no raw unindexed bytes between entries)
 *   - Uses standard PKWARE private TLV Extra Field (Header ID 0xCAFE) in LFH only
 *   - Exactly ONE `PK\x05\x06` (EOCD signature) in the entire file
 *   - Exact coupled CRC-32 solved over GF(2) in sub-millisecond time
 */

import { crc32, solveCoupledCrc32 } from './crc32.js';
import {
  makeStoredBlockHeader,
  emitFixedHuffmanBlock,
  compressDeflateRawBest,
} from './deflate.js';
import { concatBytes } from './zstd.js';

const enc = new TextEncoder();
const EOCD_SIG = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);
const PRIVATE_EXTRA_ID = 0xcafe;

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

function makeLfh(nameBytes, method, crcVal, compSize, uncompSize, extraLen) {
  const versionNeeded = method === 9 ? 21 : 20;
  return concatBytes([
    new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    u16(versionNeeded),
    u16(0), // flags
    u16(method),
    u16(0), // mod time
    u16(0x5421), // mod date (2022-01-01)
    u32(crcVal),
    u32(compSize),
    u32(uncompSize),
    u16(nameBytes.length),
    u16(extraLen),
    nameBytes,
  ]);
}

function makeCdh(nameBytes, method, crcVal, compSize, uncompSize, localOffset) {
  const versionNeeded = method === 9 ? 21 : 20;
  return concatBytes([
    new Uint8Array([0x50, 0x4b, 0x01, 0x02]),
    u16(versionNeeded), // version made by
    u16(versionNeeded), // version needed
    u16(0), // flags
    u16(method),
    u16(0), // mod time
    u16(0x5421), // mod date
    u32(crcVal),
    u32(compSize),
    u32(uncompSize),
    u16(nameBytes.length),
    u16(0), // extra len = 0 in CDH
    u16(0), // comment len
    u16(0), // disk start
    u16(0), // internal attrs
    u32(0), // external attrs
    u32(localOffset),
    nameBytes,
  ]);
}

function makeEocdPost(entryCount, cdSize, cdOffset) {
  // 18 bytes after the 4-byte `PK\x05\x06` signature
  return concatBytes([
    u16(0), // disk num
    u16(0), // start disk
    u16(entryCount),
    u16(entryCount),
    u32(cdSize),
    u32(cdOffset),
    u16(0), // comment len
  ]);
}

/**
 * Build an N-ring cyclic ZIP archive.
 *
 * @param {Array<{ name: string, files: Array<{ name: string, data: Uint8Array }> }>} rings
 * @param {{ deflate64?: boolean }} opts
 */
export async function buildZipCycle(rings, { deflate64 = false } = {}) {
  const t0 = performance.now();
  const N = rings.length;
  if (N < 1) throw new Error('At least 1 ring is required.');

  const method = deflate64 ? 9 : 8;
  const maxWindow = deflate64 ? 65536 : 32768;

  // Step 1: Compress user payload files with standard DEFLATE (or STORE if incompressible)
  const prepared = [];
  for (let i = 0; i < N; i++) {
    const nextIdx = (i + 1) % N;
    const ringFiles = [];
    for (const f of rings[i].files) {
      const nameBytes = enc.encode(f.name);
      const fileCrc = crc32(f.data);
      const { method: fm, data: compData } = await compressDeflateRawBest(f.data);
      ringFiles.push({
        name: f.name,
        nameBytes,
        method: fm,
        crc: fileCrc,
        compData,
        uncompSize: f.data.length,
      });
    }
    prepared.push({
      ringName: rings[i].name,
      nextName: rings[nextIdx].name,
      nextNameBytes: enc.encode(rings[nextIdx].name),
      files: ringFiles,
    });
  }

  // Try with 0..8 extra pad bytes on U_0 in the rare case the GF(2) CRC matrix is singular
  for (let singularPad = 0; singularPad <= 8; singularPad++) {
    const result = tryBuildWithPad(prepared, method, deflate64, maxWindow, singularPad);
    if (result) {
      result.elapsedMs = +(performance.now() - t0).toFixed(2);
      return result;
    }
  }
  throw new Error('GF(2) CRC-32 solver encountered singular matrices across all padding retries.');
}

function tryBuildWithPad(prepared, method, deflate64, maxWindow, singularPad) {
  const N = prepared.length;

  const initialEstPayload = prepared.reduce(
    (s, r) => s + r.files.reduce((fs, f) => fs + f.compData.length + 100, 0) + 120,
    0
  );
  let K_SLOT = deflate64
    ? 96
    : Math.max(128, Math.ceil((initialEstPayload + 600) / 258) * 5 + 140);

  for (let slotAttempt = 0; slotAttempt < 3; slotAttempt++) {
    const heads = [];
    const tPres = [];
    const uLens = [];
    const payloadOffsets = [];
    const quineLfhOffsets = [];
    const quineLfhCrcRel = [];
    const quineCdhCrcRel = [];

    for (let i = 0; i < N; i++) {
      const r = prepared[i];
      let headLen = 0;
      const fOffs = [];
      for (const f of r.files) {
        fOffs.push({ file: f, offset: headLen });
        headLen += 30 + f.nameBytes.length + f.compData.length;
      }
      quineLfhOffsets.push(headLen);
      quineLfhCrcRel.push(headLen + 14);
      headLen += 30 + r.nextNameBytes.length + 4;

      let cdLen = 0;
      for (const f of r.files) {
        cdLen += 46 + f.nameBytes.length;
      }
      quineCdhCrcRel.push(cdLen + 16);
      cdLen += 46 + r.nextNameBytes.length;

      const extraPad = (i === 0) ? singularPad : 0;
      const uLen = headLen + K_SLOT + cdLen + 18 + extraPad;
      heads.push({ headLen, fOffs });
      tPres.push(cdLen);
      uLens.push(uLen);
      payloadOffsets.push(fOffs);
    }

    const L_P = uLens.reduce((a, b) => a + b, 0);
    const maxNeededDist = N === 1
      ? L_P + 5
      : Math.max(...uLens.map((u) => 2 * L_P - u + 5));
    if (maxNeededDist > maxWindow) {
      const over = maxNeededDist - maxWindow;
      throw new RangeError(
        `Total cyclic window exceeded by ${over} bytes (needed dist ${maxNeededDist} B / max ${maxWindow} B). Reduce payload size or ring count.`
      );
    }

    const storedHdr = makeStoredBlockHeader(L_P, false);
    let kBytes = new Array(N).fill(null).map(() => new Uint8Array(K_SLOT));
    let kLens = new Array(N).fill(Math.min(64, K_SLOT));

    let converged = false;
    let overflowSlot = false;
    for (let iter = 0; iter < 8; iter++) {
      const nextKBytes = new Array(N);
      const nextKLens = new Array(N);

      for (let j = 0; j < N; j++) {
        const jNext = (j + 1) % N;
        const ops = [];
        let pos = L_P;

        // 1. Literal h(L_P)
        ops.push({ type: 'lit', bytes: storedHdr });
        pos += 5;

        // 2. Copy P_{j+1}
        const pNextStart = pos;
        if (N === 1) {
          ops.push({ type: 'copy', dist: pos - 0, len: L_P });
          pos += L_P;
        } else {
          const tailLen = L_P - uLens[j];
          ops.push({ type: 'copy', dist: pos - uLens[j], len: tailLen });
          pos += tailLen;
          ops.push({ type: 'copy', dist: pos - 0, len: uLens[j] });
          pos += uLens[j];
        }

        const uNextStart = pNextStart;
        const uJStart = (N === 1) ? pNextStart : (pNextStart + L_P - uLens[j]);

        // 3. Copy K_{j+1} from U_{j+1}
        const kNextSrc = uNextStart + heads[jNext].headLen;
        const kNextLen = kLens[jNext];
        ops.push({ type: 'copy', dist: pos - kNextSrc, len: kNextLen });
        pos += kNextLen;

        // 4. Copy T_pre_j from U_j
        const tPreSrc = uJStart + heads[j].headLen + K_SLOT;
        ops.push({ type: 'copy', dist: pos - tPreSrc, len: tPres[j] });
        pos += tPres[j];

        // 5. Literal PK\x05\x06 (encoded in Fixed Huffman -> never appears as plaintext in K_j!)
        ops.push({ type: 'lit', bytes: EOCD_SIG });
        pos += 4;

        // 6. Copy T_post_j (18 bytes) from U_j
        const tPostSrc = tPreSrc + tPres[j];
        ops.push({ type: 'copy', dist: pos - tPostSrc, len: 18 });
        pos += 18;

        const kb = emitFixedHuffmanBlock(ops, { deflate64, isFinal: true });
        if (kb.length > K_SLOT) {
          K_SLOT = kb.length + 32;
          overflowSlot = true;
          break;
        }
        nextKBytes[j] = kb;
        nextKLens[j] = kb.length;
      }

      if (overflowSlot) break;

      let same = true;
      for (let j = 0; j < N; j++) {
        if (nextKLens[j] !== kLens[j]) {
          same = false;
          break;
        }
      }
      kBytes = nextKBytes;
      kLens = nextKLens;
      if (same) {
        converged = true;
        break;
      }
    }

    if (overflowSlot) continue;
    if (!converged) throw new Error('Failed to converge Fixed Huffman block lengths.');

    const dLens = new Array(N);
    const zLens = new Array(N);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      dLens[i] = 5 + L_P + kLens[j];
      zLens[i] = L_P + dLens[i] + tPres[i] + 22;
    }

    const uBufs = new Array(N);
    for (let i = 0; i < N; i++) {
      const r = prepared[i];
      const j = (i + 1) % N;
      const parts = [];
      for (const f of r.files) {
        parts.push(makeLfh(f.nameBytes, f.method, f.crc, f.compData.length, f.uncompSize, 0));
        parts.push(f.compData);
      }
      const tlvDataLen = L_P - heads[i].headLen;
      parts.push(
        makeLfh(r.nextNameBytes, method, 0, dLens[i], zLens[j], 4 + tlvDataLen)
      );
      parts.push(u16(PRIVATE_EXTRA_ID));
      parts.push(u16(tlvDataLen));

      const kPadded = new Uint8Array(K_SLOT);
      kPadded.set(kBytes[i], 0);
      parts.push(kPadded);

      for (const { file: f, offset } of payloadOffsets[i]) {
        parts.push(makeCdh(f.nameBytes, f.method, f.crc, f.compData.length, f.uncompSize, offset));
      }
      parts.push(
        makeCdh(r.nextNameBytes, method, 0, dLens[i], zLens[j], quineLfhOffsets[i])
      );

      const cdOffset = L_P + dLens[i];
      parts.push(makeEocdPost(r.files.length + 1, tPres[i], cdOffset));

      if (i === 0 && singularPad > 0) {
        parts.push(new Uint8Array(singularPad));
      }
      uBufs[i] = concatBytes(parts);
    }

    const buildRingBytes = (i) => {
      const j = (i + 1) % N;
      const pI = [];
      const pJ = [];
      for (let k = 0; k < N; k++) {
        pI.push(uBufs[(i + k) % N]);
        pJ.push(uBufs[(j + k) % N]);
      }
      const tPreI = uBufs[i].subarray(heads[i].headLen + K_SLOT, heads[i].headLen + K_SLOT + tPres[i]);
      const tPostI = uBufs[i].subarray(
        heads[i].headLen + K_SLOT + tPres[i],
        heads[i].headLen + K_SLOT + tPres[i] + 18
      );
      return concatBytes([
        ...pI,
        storedHdr,
        ...pJ,
        kBytes[j],
        tPreI,
        EOCD_SIG,
        tPostI,
      ]);
    };

    const baseCrcs = new Uint32Array(N);
    const occurrences = new Array(N);
    for (let i = 0; i < N; i++) {
      const zi = buildRingBytes(i);
      baseCrcs[i] = crc32(zi);
      const occ = [];

      let off = 0;
      for (let k = 0; k < N; k++) {
        const r = (i + k) % N;
        const targetRing = (r + 1) % N;
        occ.push({ ring: targetRing, pos: off + quineLfhCrcRel[r] });
        occ.push({ ring: targetRing, pos: off + heads[r].headLen + K_SLOT + quineCdhCrcRel[r] });
        off += uLens[r];
      }

      const j = (i + 1) % N;
      off = L_P + 5;
      for (let k = 0; k < N; k++) {
        const r = (j + k) % N;
        const targetRing = (r + 1) % N;
        occ.push({ ring: targetRing, pos: off + quineLfhCrcRel[r] });
        occ.push({ ring: targetRing, pos: off + heads[r].headLen + K_SLOT + quineCdhCrcRel[r] });
        off += uLens[r];
      }

      occ.push({ ring: j, pos: L_P + dLens[i] + quineCdhCrcRel[i] });
      occurrences[i] = occ;
    }

    const solved = solveCoupledCrc32(baseCrcs, zLens, occurrences);
    if (!solved) {
      return null;
    }

    for (let r = 0; r < N; r++) {
      const targetCrc = solved[(r + 1) % N];
      writeU32(uBufs[r], quineLfhCrcRel[r], targetCrc);
      writeU32(uBufs[r], heads[r].headLen + K_SLOT + quineCdhCrcRel[r], targetCrc);
    }

    const finalRings = [];
    for (let i = 0; i < N; i++) {
      const bytes = buildRingBytes(i);
      const actualCrc = crc32(bytes);
      if (actualCrc !== solved[i]) {
        throw new Error(
          `CRC-32 verification mismatch on ring ${i}: expected ${solved[i].toString(16)}, got ${actualCrc.toString(16)}`
        );
      }
      finalRings.push({
        name: prepared[i].ringName,
        bytes,
        crc32: actualCrc,
      });
    }

    return {
      format: deflate64 ? 'zip-deflate64' : 'zip-deflate',
      rings: finalRings,
      stats: {
        windowUsed: maxNeededDist,
        windowMax: maxWindow,
        kSlot: K_SLOT,
        singularPad,
      },
    };
  }

  throw new Error('Exceeded K_SLOT convergence retries.');
}
