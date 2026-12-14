/**
 * RFC 8878 Zstandard minimal zero-FSE encoder primitives.
 * Uses Raw_Block, RLE_Block, Skippable_Frame, and single-sequence Compressed_Block
 * with RLE symbol mode (0x54) so zero FSE state tables are needed.
 * Uses BigInt for backward bitstream packing to avoid JS 32-bit overflow.
 */

export const ZSTD_MAX_BLOCK_SIZE = 131072; // 128 KiB

// Window_Descriptor bytes -> exact window sizes (all <= 128 MiB libzstd default safe limit)
export const ZSTD_WINDOWS = [
  { descriptor: 0x70, bytes: 16 * 1024 * 1024, label: '16 MiB' },
  { descriptor: 0x78, bytes: 32 * 1024 * 1024, label: '32 MiB' },
  { descriptor: 0x80, bytes: 64 * 1024 * 1024, label: '64 MiB' },
  { descriptor: 0x88, bytes: 128 * 1024 * 1024, label: '128 MiB' },
];

export function pickZstdWindow(requiredDistance) {
  for (const w of ZSTD_WINDOWS) {
    if (requiredDistance < w.bytes) return w;
  }
  throw new RangeError(
    `Required Zstd back-reference distance (${requiredDistance} B) exceeds 128 MiB default decoder limit.`
  );
}

/** 6-byte Zstd Frame Header: Magic + FHD=0x00 (no FCS/checksum/dict) + Window_Descriptor. */
export function zstdFrameHeader(windowDescriptor = 0x70) {
  return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, windowDescriptor & 0xff]);
}

/** Zstd Skippable Frame (RFC 8878 §3.1.2): 8-byte header + arbitrary payload up to 4 GiB. */
export function zstdSkippableFrame(payload) {
  const len = payload.length;
  const out = new Uint8Array(8 + len);
  out[0] = 0x50;
  out[1] = 0x2a;
  out[2] = 0x4d;
  out[3] = 0x18;
  out[4] = len & 0xff;
  out[5] = (len >>> 8) & 0xff;
  out[6] = (len >>> 16) & 0xff;
  out[7] = (len >>> 24) & 0xff;
  out.set(payload, 8);
  return out;
}

export function zstdBlockHeader(blockType, blockSize, isLast) {
  const v = ((isLast ? 1 : 0) | ((blockType & 3) << 1) | (blockSize << 3)) >>> 0;
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff]);
}

/** Split arbitrary data into one or more 128 KiB Raw_Blocks. */
export function zstdRawBlocks(data, isLast = false) {
  if (data.length === 0) {
    return zstdBlockHeader(0, 0, isLast);
  }
  const chunks = [];
  let off = 0;
  while (off < data.length) {
    const take = Math.min(ZSTD_MAX_BLOCK_SIZE, data.length - off);
    const last = isLast && (off + take === data.length);
    chunks.push(zstdBlockHeader(0, take, last));
    chunks.push(data.subarray(off, off + take));
    off += take;
  }
  return concatBytes(chunks);
}

/** 4-byte RLE_Block repeating `byteVal` `count` times (auto-split if > 128 KiB). */
export function zstdRleBlocks(byteVal, count, isLast = false) {
  const chunks = [];
  let rem = count;
  while (rem > 0) {
    const take = Math.min(ZSTD_MAX_BLOCK_SIZE, rem);
    const last = isLast && (rem - take === 0);
    const hdr = zstdBlockHeader(1, take, last);
    chunks.push(new Uint8Array([hdr[0], hdr[1], hdr[2], byteVal & 0xff]));
    rem -= take;
  }
  return concatBytes(chunks);
}

// RFC 8878 Table 3: Literals_Length codes (0..35)
const LL_BASE = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256,
  512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
];
const LL_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8,
  9, 10, 11, 12, 13, 14, 15, 16,
];

// RFC 8878 Table 4: Match_Length codes (0..52)
const ML_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
  19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
  35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131,
  259, 515, 1027, 2051, 4099, 8195, 16387, 32771, 65539,
];
const ML_BITS = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7,
  8, 9, 10, 11, 12, 13, 14, 15, 16,
];

function lookupTable(bases, bits, val) {
  for (let i = bases.length - 1; i >= 0; i--) {
    if (val >= bases[i]) {
      return { code: i, extra: val - bases[i], nbits: bits[i] };
    }
  }
  throw new RangeError(`Value ${val} out of RFC 8878 table range`);
}

function encodeRawLiteralsHeader(litLen) {
  // Raw_Literals_Block: Block_Type = 0
  if (litLen < 32) {
    // Size_Format = 0 (1 byte): (litLen << 3) | 0
    return new Uint8Array([(litLen << 3) | 0]);
  }
  if (litLen < 4096) {
    // Size_Format = 1 (2 bytes LE): (litLen << 4) | 4
    const v = (litLen << 4) | 0x04;
    return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
  }
  if (litLen < 1048576) {
    // Size_Format = 3 (3 bytes LE): (litLen << 4) | 12
    const v = (litLen << 4) | 0x0c;
    return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff]);
  }
  throw new RangeError(`Literals length ${litLen} too large`);
}

/**
 * Emit a single-sequence Compressed_Block (Block_Type=2) that outputs:
 *   prefixLiterals (Uint8Array) followed by `matchLen` bytes copied from `matchDist` bytes back.
 *
 * Constraint: prefixLiterals.length + matchLen <= 131072, matchLen >= 3, matchDist >= 1.
 */
export function zstdCopyBlock(prefixLiterals, matchDist, matchLen, isLast = false) {
  const ll = prefixLiterals.length;
  if (ll + matchLen > ZSTD_MAX_BLOCK_SIZE) {
    throw new RangeError(`Compressed block output ${ll + matchLen} exceeds 128 KiB`);
  }
  if (matchLen < 3) {
    throw new RangeError(`Zstd matchLen ${matchLen} must be >= 3`);
  }
  if (matchDist < 1) {
    throw new RangeError(`Zstd matchDist ${matchDist} must be >= 1`);
  }

  const llEntry = lookupTable(LL_BASE, LL_BITS, ll);
  const mlEntry = lookupTable(ML_BASE, ML_BITS, matchLen);

  // Actual offset D >= 1 -> Offset_Value = D + 3 (skips repeat offsets 1..3)
  const offsetValue = matchDist + 3;
  const ofCode = 31 - Math.clz32(offsetValue); // floor(log2(offsetValue))
  const ofExtra = offsetValue - (1 << ofCode);

  // Backward bitstream: LSB -> MSB = LL_extra, ML_extra, OF_extra, sentinel 1
  let bits = 0n;
  let totalBits = 0;

  if (llEntry.nbits > 0) {
    bits |= BigInt(llEntry.extra) << BigInt(totalBits);
    totalBits += llEntry.nbits;
  }
  if (mlEntry.nbits > 0) {
    bits |= BigInt(mlEntry.extra) << BigInt(totalBits);
    totalBits += mlEntry.nbits;
  }
  if (ofCode > 0) {
    bits |= BigInt(ofExtra) << BigInt(totalBits);
    totalBits += ofCode;
  }
  // Sentinel bit '1'
  bits |= 1n << BigInt(totalBits);
  totalBits += 1;

  const bsLen = Math.ceil(totalBits / 8);
  const bitstream = new Uint8Array(bsLen);
  let tmp = bits;
  for (let i = 0; i < bsLen; i++) {
    bitstream[i] = Number(tmp & 0xffn);
    tmp >>= 8n;
  }

  const litHdr = encodeRawLiteralsHeader(ll);
  const seqHdr = new Uint8Array([
    0x01,         // Number_of_Sequences = 1
    0x54,         // Symbol_Compression_Modes: LL=RLE(1), OF=RLE(1), ML=RLE(1)
    llEntry.code, // RLE LL code
    ofCode,       // RLE OF code
    mlEntry.code, // RLE ML code
  ]);

  const body = concatBytes([litHdr, prefixLiterals, seqHdr, bitstream]);
  const blkHdr = zstdBlockHeader(2, body.length, isLast);
  return concatBytes([blkHdr, body]);
}

/**
 * Emit a sequence of Compressed_Blocks (auto-splitting long copies > 128 KiB)
 * to copy `totalLen` bytes from a fixed back-reference distance `dist`.
 * Optional `prefixLiterals` is attached to the very first block (kept small so prefix+chunk <= 128 KiB).
 */
export function zstdCopyRange(dist, totalLen, prefixLiterals = new Uint8Array(0), isLast = false) {
  if (totalLen === 0) {
    if (prefixLiterals.length === 0) return new Uint8Array(0);
    return zstdRawBlocks(prefixLiterals, isLast);
  }
  if (totalLen < 3) {
    throw new RangeError(`Cannot Zstd-copy range shorter than 3 bytes (${totalLen})`);
  }
  const chunks = [];
  let rem = totalLen;
  let first = true;
  while (rem > 0) {
    const pref = first ? prefixLiterals : new Uint8Array(0);
    const maxTake = ZSTD_MAX_BLOCK_SIZE - pref.length;
    let take = Math.min(rem, maxTake);
    if (rem - take > 0 && rem - take < 3) {
      take = rem - 3;
    }
    const last = isLast && (rem - take === 0);
    chunks.push(zstdCopyBlock(pref, dist, take, last));
    rem -= take;
    first = false;
  }
  return concatBytes(chunks);
}

export function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}
