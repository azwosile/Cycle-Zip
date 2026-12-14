/**
 * Large-capacity N-ring cyclic encoders powered by Zstandard (RFC 8878):
 *   1. `.tar.zst` (Zstd + POSIX ustar TAR) — up to 128 MiB default decoder window
 *   2. `.zip` (Method 93 Zstd) — up to 128 MiB window, unique PK\x05\x06, GF(2) CRC-32
 */

import { crc32, solveCoupledCrc32 } from './crc32.js';
import { makeTarEntry, makeTarHeader, padTo512 } from './tar.js';
import {
  ZSTD_MAX_BLOCK_SIZE,
  pickZstdWindow,
  zstdFrameHeader,
  zstdSkippableFrame,
  zstdRawBlocks,
  zstdRleBlocks,
  zstdBlockHeader,
  zstdCopyRange,
  concatBytes,
} from './zstd.js';
import { compressDeflateRawBest } from './deflate.js';

const enc = new TextEncoder();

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

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function emitRawBlockReproducer(segments, curOutPos, initialPrefix = new Uint8Array(0)) {
  const totalVirtual = segments.reduce((s, seg) => s + seg.len, 0);
  const chunks = [];
  let outPos = curOutPos;

  let segIdx = 0;
  let segOff = 0;
  let remainingVirtual = totalVirtual;
  let pendingPrefix = initialPrefix;

  while (remainingVirtual > 0) {
    const rawSlice = Math.min(ZSTD_MAX_BLOCK_SIZE, remainingVirtual);
    const rawHdr = zstdBlockHeader(0, rawSlice, false);
    pendingPrefix = concatBytes([pendingPrefix, rawHdr]);

    let sliceRem = rawSlice;
    while (sliceRem > 0) {
      const seg = segments[segIdx];
      const avail = seg.len - segOff;
      const take = Math.min(sliceRem, avail);
      const src = seg.srcOff + segOff;

      if (take < 3) {
        throw new Error(`Segment slice too short (${take} B) for Zstd back-reference.`);
      }

      const dist = (outPos + pendingPrefix.length) - src;
      chunks.push(zstdCopyRange(dist, take, pendingPrefix, false));
      outPos += pendingPrefix.length + take;
      pendingPrefix = new Uint8Array(0);

      segOff += take;
      if (segOff === seg.len) {
        segIdx++;
        segOff = 0;
      }
      sliceRem -= take;
    }
    remainingVirtual -= rawSlice;
  }

  return { bytes: concatBytes(chunks), outPos };
}

export function buildTarZstCycle(rings) {
  const t0 = performance.now();
  const N = rings.length;
  if (N < 1) throw new Error('At least 1 ring is required.');

  const payloadTar = rings.map((r) =>
    concatBytes(r.files.map((f) => makeTarEntry(f.name, f.data)))
  );

  const rawSum = payloadTar.reduce((s, b) => s + b.length + 512, 0);
  const estNeeded = rawSum * (N === 1 ? 1.2 : 2.2) + 4096 * N;
  const win = pickZstdWindow(estNeeded);
  const fHdr = zstdFrameHeader(win.descriptor);

  let kList = new Array(N).fill(null).map(() => new Uint8Array(64));
  let zLens = new Array(N).fill(1024);

  let converged = false;
  let finalSkips = null;
  let finalPs = null;

  for (let iter = 0; iter < 12; iter++) {
    const pList = [];
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const nextHdr = makeTarHeader(rings[j].name, zLens[j]);
      pList.push(concatBytes([payloadTar[i], nextHdr]));
    }

    const skipPayloads = [];
    const skipFrames = [];
    const skipKOffs = [];
    const skipPOffs = [];

    for (let s = 0; s < N; s++) {
      const parts = [];
      const kOffs = new Array(N);
      const pMap = new Map();
      let off = 8;
      for (let r = 0; r < N; r++) {
        kOffs[r] = off;
        parts.push(kList[r]);
        off += kList[r].length;
      }
      for (let step = 0; step < N - 1; step++) {
        const r = (s + step) % N;
        pMap.set(r, off);
        parts.push(pList[r]);
        off += pList[r].length;
      }
      const payload = concatBytes(parts);
      skipPayloads.push(payload);
      skipFrames.push(zstdSkippableFrame(payload));
      skipKOffs.push(kOffs);
      skipPOffs.push(pMap);
    }

    const nextKList = new Array(N);
    const nextZLens = new Array(N);

    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const jNext = (j + 1) % N;

      const skipJStart = pList[i].length;
      let outPos = skipJStart + skipFrames[j].length;

      const locP = (r) => (r === i ? 0 : skipJStart + skipPOffs[j].get(r));
      const locK = (r) => skipJStart + skipKOffs[j][r];

      const skipNextHdr = skipFrames[jNext].subarray(0, 8);
      const allKLen = kList.reduce((s, b) => s + b.length, 0);

      const totalRawPayload = pList[j].length + skipFrames[jNext].length;
      const kChunks = [];

      const vPieces = [
        { kind: 'copy', src: locP(j), len: pList[j].length },
        { kind: 'lit', bytes: skipNextHdr },
        { kind: 'copy', src: locK(0), len: allKLen },
      ];
      for (let step = 0; step < N - 1; step++) {
        const r = (jNext + step) % N;
        vPieces.push({ kind: 'copy', src: locP(r), len: pList[r].length });
      }

      let pieceIdx = 0;
      let pieceOff = 0;
      let remTotal = totalRawPayload;
      let pendingLit = fHdr;

      while (remTotal > 0) {
        const rawSlice = Math.min(ZSTD_MAX_BLOCK_SIZE, remTotal);
        pendingLit = concatBytes([pendingLit, zstdBlockHeader(0, rawSlice, false)]);
        let sliceRem = rawSlice;

        while (sliceRem > 0) {
          const pc = vPieces[pieceIdx];
          const avail = (pc.kind === 'lit' ? pc.bytes.length : pc.len) - pieceOff;
          const take = Math.min(sliceRem, avail);

          if (pc.kind === 'lit') {
            pendingLit = concatBytes([pendingLit, pc.bytes.subarray(pieceOff, pieceOff + take)]);
          } else {
            if (take < 3) {
              throw new Error(`Unexpected short Zstd copy (${take} B) in .tar.zst`);
            }
            const src = pc.src + pieceOff;
            const dist = (outPos + pendingLit.length) - src;
            if (dist >= win.bytes) {
              throw new RangeError(
                `Zstd back-reference distance ${dist} exceeded window ${win.bytes}.`
              );
            }
            kChunks.push(zstdCopyRange(dist, take, pendingLit, false));
            outPos += pendingLit.length + take;
            pendingLit = new Uint8Array(0);
          }

          pieceOff += take;
          if (pieceOff === (pc.kind === 'lit' ? pc.bytes.length : pc.len)) {
            pieceIdx++;
            pieceOff = 0;
          }
          sliceRem -= take;
        }
        remTotal -= rawSlice;
      }

      const kjSrc = locK(j);
      const kjDist = (outPos + pendingLit.length) - kjSrc;
      kChunks.push(zstdCopyRange(kjDist, kList[j].length, pendingLit, false));
      outPos += pendingLit.length + kList[j].length;

      const producedZjLen = outPos - skipJStart;
      const tarPadAndEof = padTo512(producedZjLen) + 1024;
      kChunks.push(zstdRleBlocks(0x00, tarPadAndEof, true));

      nextKList[i] = concatBytes(kChunks);
    }

    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const rawBytes = zstdRawBlocks(concatBytes([pList[i], skipFrames[j]]), false);
      nextZLens[i] = skipFrames[i].length + fHdr.length + rawBytes.length + nextKList[i].length;
    }

    let allSame = true;
    for (let i = 0; i < N; i++) {
      if (!bytesEqual(nextKList[i], kList[i]) || nextZLens[i] !== zLens[i]) {
        allSame = false;
        break;
      }
    }

    kList = nextKList;
    zLens = nextZLens;
    finalSkips = skipFrames;
    finalPs = pList;

    if (allSame) {
      converged = true;
      break;
    }
  }

  if (!converged) {
    throw new Error('.tar.zst fixed-point encoder did not converge.');
  }

  const finalRings = [];
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const rawBytes = zstdRawBlocks(concatBytes([finalPs[i], finalSkips[j]]), false);
    const bytes = concatBytes([finalSkips[i], fHdr, rawBytes, kList[i]]);
    finalRings.push({
      name: rings[i].name,
      bytes,
      crc32: crc32(bytes),
    });
  }

  return {
    format: 'tar-zst',
    rings: finalRings,
    stats: {
      windowUsed: finalRings.reduce((m, r) => Math.max(m, r.bytes.length), 0),
      windowMax: win.bytes,
      windowLabel: win.label,
      elapsedMs: +(performance.now() - t0).toFixed(2),
    },
  };
}

export async function buildZipZstdCycle(rings) {
  const t0 = performance.now();
  const N = rings.length;
  if (N < 1) throw new Error('At least 1 ring is required.');

  const METHOD_ZSTD = 93;
  const VER_ZSTD = 63;

  const makeZipLfh = (nameBytes, m, crcVal, compSz, uncompSz) =>
    concatBytes([
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      u16(m === METHOD_ZSTD ? VER_ZSTD : 20),
      u16(0),
      u16(m),
      u16(0),
      u16(0x5421),
      u32(crcVal),
      u32(compSz),
      u32(uncompSz),
      u16(nameBytes.length),
      u16(0),
      nameBytes,
    ]);

  const makeZipCdh = (nameBytes, m, crcVal, compSz, uncompSz, localOff) =>
    concatBytes([
      new Uint8Array([0x50, 0x4b, 0x01, 0x02]),
      u16(m === METHOD_ZSTD ? VER_ZSTD : 20),
      u16(m === METHOD_ZSTD ? VER_ZSTD : 20),
      u16(0),
      u16(m),
      u16(0),
      u16(0x5421),
      u32(crcVal),
      u32(compSz),
      u32(uncompSz),
      u16(nameBytes.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(localOff),
      nameBytes,
    ]);

  const makeEocdPost = (count, cdSize, cdOff) =>
    concatBytes([u16(0), u16(0), u16(count), u16(count), u32(cdSize), u32(cdOff), u16(0)]);

  const prepared = [];
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    const files = [];
    for (const f of rings[i].files) {
      const { method: fm, data: compData } = await compressDeflateRawBest(f.data);
      files.push({
        name: f.name,
        nameBytes: enc.encode(f.name),
        method: fm,
        crc: crc32(f.data),
        compData,
        uncompSize: f.data.length,
      });
    }
    prepared.push({
      ringName: rings[i].name,
      nextNameBytes: enc.encode(rings[j].name),
      files,
    });
  }

  const rawSum = prepared.reduce(
    (s, r) => s + r.files.reduce((fs, f) => fs + f.compData.length + 100, 0) + 200,
    0
  );
  const win = pickZstdWindow(rawSum * (N === 1 ? 1.5 : 2.5) + 8192 * N);
  const fHdr = zstdFrameHeader(win.descriptor);

  const headLens = [];
  const cdLens = [];
  const payloadOffs = [];
  const quineLfhOffs = [];
  const quineLfhCrcRel = [];
  const quineCdhCrcRel = [];

  for (let i = 0; i < N; i++) {
    const r = prepared[i];
    let hLen = 0;
    const offs = [];
    for (const f of r.files) {
      offs.push({ file: f, offset: hLen });
      hLen += 30 + f.nameBytes.length + f.compData.length;
    }
    quineLfhOffs.push(hLen);
    quineLfhCrcRel.push(hLen + 14);
    hLen += 30 + r.nextNameBytes.length;

    let cdLen = 0;
    for (const f of r.files) cdLen += 46 + f.nameBytes.length;
    quineCdhCrcRel.push(cdLen + 16);
    cdLen += 46 + r.nextNameBytes.length;

    headLens.push(hLen);
    cdLens.push(cdLen);
    payloadOffs.push(offs);
  }

  for (let singularPad = 0; singularPad <= 8; singularPad++) {
    const res = tryBuildZipZstd(
      prepared,
      win,
      fHdr,
      headLens,
      cdLens,
      payloadOffs,
      quineLfhOffs,
      quineLfhCrcRel,
      quineCdhCrcRel,
      makeZipLfh,
      makeZipCdh,
      makeEocdPost,
      METHOD_ZSTD,
      singularPad
    );
    if (res) {
      res.stats.elapsedMs = +(performance.now() - t0).toFixed(2);
      return res;
    }
  }
  throw new Error('GF(2) CRC-32 solver failed across all padding retries for ZIP Method 93.');
}

function tryBuildZipZstd(
  prepared,
  win,
  fHdr,
  headLens,
  cdLens,
  payloadOffs,
  quineLfhOffs,
  quineLfhCrcRel,
  quineCdhCrcRel,
  makeZipLfh,
  makeZipCdh,
  makeEocdPost,
  METHOD_ZSTD,
  singularPad
) {
  const N = prepared.length;

  let kList = new Array(N).fill(null).map(() => new Uint8Array(64));
  let dLens = new Array(N).fill(512);
  let zLens = new Array(N).fill(1024);

  let converged = false;
  let headBufs, tPreBufs, tPostBufs, skipFrames, skipMeta;

  for (let iter = 0; iter < 12; iter++) {
    headBufs = new Array(N);
    tPreBufs = new Array(N);
    tPostBufs = new Array(N);

    for (let i = 0; i < N; i++) {
      const r = prepared[i];
      const j = (i + 1) % N;
      const hParts = [];
      for (const f of r.files) {
        hParts.push(makeZipLfh(f.nameBytes, f.method, f.crc, f.compData.length, f.uncompSize));
        hParts.push(f.compData);
      }
      hParts.push(makeZipLfh(r.nextNameBytes, METHOD_ZSTD, 0, dLens[i], zLens[j]));
      headBufs[i] = concatBytes(hParts);

      const cdParts = [];
      for (const { file: f, offset } of payloadOffs[i]) {
        cdParts.push(makeZipCdh(f.nameBytes, f.method, f.crc, f.compData.length, f.uncompSize, offset));
      }
      cdParts.push(makeZipCdh(r.nextNameBytes, METHOD_ZSTD, 0, dLens[i], zLens[j], quineLfhOffs[i]));
      tPreBufs[i] = concatBytes(cdParts);

      const cdOff = headLens[i] + dLens[i];
      tPostBufs[i] = makeEocdPost(r.files.length + 1, cdLens[i], cdOff);
    }

    const skipParts = [];
    const kOffs = new Array(N);
    const tPreOffs = new Array(N);
    const tPostOffs = new Array(N);
    const headOffs = new Array(N);
    let off = 8;

    for (let r = 0; r < N; r++) {
      kOffs[r] = off;
      skipParts.push(kList[r]);
      off += kList[r].length;
    }
    for (let r = 0; r < N; r++) {
      tPreOffs[r] = off;
      skipParts.push(tPreBufs[r]);
      off += tPreBufs[r].length;
      tPostOffs[r] = off;
      skipParts.push(tPostBufs[r]);
      off += tPostBufs[r].length;
    }
    for (let r = 0; r < N; r++) {
      headOffs[r] = off;
      skipParts.push(headBufs[r]);
      off += headBufs[r].length;
    }
    if (singularPad > 0) {
      skipParts.push(new Uint8Array(singularPad));
      off += singularPad;
    }

    const sharedSkip = zstdSkippableFrame(concatBytes(skipParts));
    skipFrames = new Array(N).fill(sharedSkip);
    skipMeta = { kOffs, tPreOffs, tPostOffs, headOffs };

    const nextKList = new Array(N);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const jNext = (j + 1) % N;

      const skipBase = headLens[j];
      let outPos = skipBase + sharedSkip.length;

      const rawSegs = [
        { srcOff: skipBase + headOffs[jNext], len: headLens[jNext] },
        { srcOff: skipBase, len: sharedSkip.length },
      ];
      const repro = emitRawBlockReproducer(rawSegs, outPos, fHdr);
      const kChunks = [repro.bytes];
      outPos = repro.outPos;

      const kjSrc = skipBase + kOffs[j];
      kChunks.push(zstdCopyRange(outPos - kjSrc, kList[j].length, new Uint8Array(0), false));
      outPos += kList[j].length;

      const tPreSrc = skipBase + tPreOffs[j];
      kChunks.push(zstdCopyRange(outPos - tPreSrc, cdLens[j], new Uint8Array(0), false));
      outPos += cdLens[j];

      kChunks.push(zstdRawBlocks(new Uint8Array([0x50, 0x4b, 0x05]), false));
      outPos += 3;

      const tPostSrc = skipBase + tPostOffs[j];
      kChunks.push(zstdCopyRange((outPos + 1) - tPostSrc, 18, new Uint8Array([0x06]), true));
      outPos += 1 + 18;

      nextKList[i] = concatBytes(kChunks);
    }

    const nextDLens = new Array(N);
    const nextZLens = new Array(N);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const rawBytes = zstdRawBlocks(concatBytes([headBufs[j], sharedSkip]), false);
      nextDLens[i] = sharedSkip.length + fHdr.length + rawBytes.length + nextKList[i].length;
      nextZLens[i] = headLens[i] + nextDLens[i] + cdLens[i] + 22;
    }

    let same = true;
    for (let i = 0; i < N; i++) {
      if (
        !bytesEqual(nextKList[i], kList[i]) ||
        nextDLens[i] !== dLens[i] ||
        nextZLens[i] !== zLens[i]
      ) {
        same = false;
        break;
      }
    }
    kList = nextKList;
    dLens = nextDLens;
    zLens = nextZLens;
    if (same) {
      converged = true;
      break;
    }
  }

  if (!converged) throw new Error('ZIP Method 93 fixed-point did not converge.');

  const buildSkipAndRings = () => {
    const skipParts = [];
    for (let r = 0; r < N; r++) skipParts.push(kList[r]);
    for (let r = 0; r < N; r++) {
      skipParts.push(tPreBufs[r]);
      skipParts.push(tPostBufs[r]);
    }
    for (let r = 0; r < N; r++) skipParts.push(headBufs[r]);
    if (singularPad > 0) skipParts.push(new Uint8Array(singularPad));
    const sharedSkip = zstdSkippableFrame(concatBytes(skipParts));

    const ringsOut = [];
    const rawMaps = [];
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const rawIn = concatBytes([headBufs[j], sharedSkip]);
      const rawOut = zstdRawBlocks(rawIn, false);
      const z = concatBytes([
        headBufs[i],
        sharedSkip,
        fHdr,
        rawOut,
        kList[i],
        tPreBufs[i],
        new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
        tPostBufs[i],
      ]);
      ringsOut.push(z);
      rawMaps.push({ skipOff: headLens[i], rawStartOff: headLens[i] + sharedSkip.length + fHdr.length });
    }
    return { sharedSkip, ringsOut, rawMaps };
  };

  const mapRawOff = (rawStartOff, vOff) => {
    const blockIdx = Math.floor(vOff / ZSTD_MAX_BLOCK_SIZE);
    return rawStartOff + (blockIdx + 1) * 3 + vOff;
  };

  const { sharedSkip, ringsOut, rawMaps } = buildSkipAndRings();
  const baseCrcs = new Uint32Array(N);
  const occurrences = new Array(N);

  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    baseCrcs[i] = crc32(ringsOut[i]);
    const occ = [];
    const { skipOff, rawStartOff } = rawMaps[i];

    occ.push({ ring: j, pos: quineLfhCrcRel[i] });

    for (let r = 0; r < N; r++) {
      const targetRing = (r + 1) % N;
      occ.push({ ring: targetRing, pos: skipOff + skipMeta.tPreOffs[r] + quineCdhCrcRel[r] });
      occ.push({ ring: targetRing, pos: skipOff + skipMeta.headOffs[r] + quineLfhCrcRel[r] });
    }

    const jNext = (j + 1) % N;
    occ.push({ ring: jNext, pos: mapRawOff(rawStartOff, quineLfhCrcRel[j]) });

    const skipVBase = headLens[j];
    for (let r = 0; r < N; r++) {
      const targetRing = (r + 1) % N;
      const tPos = skipVBase + skipMeta.tPreOffs[r] + quineCdhCrcRel[r];
      const hPos = skipVBase + skipMeta.headOffs[r] + quineLfhCrcRel[r];
      if (
        Math.floor(tPos / ZSTD_MAX_BLOCK_SIZE) !== Math.floor((tPos + 3) / ZSTD_MAX_BLOCK_SIZE) ||
        Math.floor(hPos / ZSTD_MAX_BLOCK_SIZE) !== Math.floor((hPos + 3) / ZSTD_MAX_BLOCK_SIZE)
      ) {
        return null;
      }
      occ.push({ ring: targetRing, pos: mapRawOff(rawStartOff, tPos) });
      occ.push({ ring: targetRing, pos: mapRawOff(rawStartOff, hPos) });
    }

    occ.push({ ring: j, pos: headLens[i] + dLens[i] + quineCdhCrcRel[i] });

    occurrences[i] = occ;
  }

  const solved = solveCoupledCrc32(baseCrcs, zLens, occurrences);
  if (!solved) return null;

  for (let r = 0; r < N; r++) {
    const targetCrc = solved[(r + 1) % N];
    writeU32(headBufs[r], quineLfhCrcRel[r], targetCrc);
    writeU32(tPreBufs[r], quineCdhCrcRel[r], targetCrc);
  }

  const finalPack = buildSkipAndRings();
  const finalRings = [];
  for (let i = 0; i < N; i++) {
    const bytes = finalPack.ringsOut[i];
    const actualCrc = crc32(bytes);
    if (actualCrc !== solved[i]) {
      throw new Error(
        `ZIP Method 93 CRC-32 mismatch on ring ${i}: expected ${solved[i].toString(16)}, got ${actualCrc.toString(16)}`
      );
    }
    finalRings.push({
      name: prepared[i].ringName,
      bytes,
      crc32: actualCrc,
    });
  }

  return {
    format: 'zip-zstd',
    rings: finalRings,
    stats: {
      windowUsed: finalRings.reduce((m, r) => Math.max(m, r.bytes.length), 0),
      windowMax: win.bytes,
      windowLabel: win.label,
      singularPad,
    },
  };
}
