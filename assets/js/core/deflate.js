/**
 * RFC 1951 (DEFLATE, Method 8) and PKWARE Enhanced Deflate (DEFLATE64, Method 9)
 * bitstream primitives for self-referential cyclic archives.
 */

export class BitWriter {
  constructor() {
    this.bytes = [];
    this.cur = 0;
    this.nbits = 0;
  }

  /** Write `count` bits of `val` LSB-first. */
  writeBits(val, count) {
    let v = val >>> 0;
    let n = count;
    while (n > 0) {
      const take = Math.min(8 - this.nbits, n);
      this.cur |= (v & ((1 << take) - 1)) << this.nbits;
      this.nbits += take;
      v >>>= take;
      n -= take;
      if (this.nbits === 8) {
        this.bytes.push(this.cur);
        this.cur = 0;
        this.nbits = 0;
      }
    }
  }

  /** Write a Fixed Huffman code MSB-first (reversed into LSB-first stream). */
  writeHuffman(code, bitLen) {
    for (let i = bitLen - 1; i >= 0; i--) {
      this.writeBits((code >>> i) & 1, 1);
    }
  }

  alignToByte() {
    if (this.nbits > 0) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.nbits = 0;
    }
  }

  toUint8Array() {
    this.alignToByte();
    return new Uint8Array(this.bytes);
  }
}

/** 5-byte Stored Block header (BTYPE=00). */
export function makeStoredBlockHeader(len, isFinal = false) {
  if (len < 0 || len > 0xffff) {
    throw new RangeError(`Stored block length ${len} exceeds 65535`);
  }
  const nlen = (~len) & 0xffff;
  return new Uint8Array([
    isFinal ? 0x01 : 0x00,
    len & 0xff,
    (len >>> 8) & 0xff,
    nlen & 0xff,
    (nlen >>> 8) & 0xff,
  ]);
}

// RFC 1951 Length table (codes 257..285)
const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10,
  11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115,
  131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4,
  5, 5, 5, 5, 0,
];

// RFC 1951 Distance table (codes 0..29) + Deflate64 codes 30..31
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13,
  17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073,
  4097, 6145, 8193, 12289, 16385, 24577,
  32769, 49153, // Deflate64 (Method 9) extensions
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2,
  3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
  14, 14, // Deflate64 (Method 9) extensions
];

function writeFixedLitLen(bw, sym) {
  if (sym <= 143) {
    bw.writeHuffman(0x30 + sym, 8);
  } else if (sym <= 255) {
    bw.writeHuffman(0x190 + (sym - 144), 9);
  } else if (sym <= 279) {
    bw.writeHuffman(sym - 256, 7);
  } else if (sym <= 287) {
    bw.writeHuffman(0xc0 + (sym - 280), 8);
  } else {
    throw new RangeError(`Invalid lit/len symbol: ${sym}`);
  }
}

function writeCopyOne(bw, dist, len, deflate64) {
  const maxDist = deflate64 ? 65536 : 32768;
  const maxLen = deflate64 ? 65538 : 258;
  if (dist < 1 || dist > maxDist) {
    throw new RangeError(`LZ77 distance ${dist} out of range (1..${maxDist})`);
  }
  if (len < 3 || len > maxLen) {
    throw new RangeError(`LZ77 length ${len} out of range (3..${maxLen})`);
  }

  // Encode length
  if (deflate64 && len >= 258) {
    // Deflate64: code 285 represents base 3 + 16-bit extra (3..65538)
    writeFixedLitLen(bw, 285);
    bw.writeBits(len - 3, 16);
  } else {
    let idx = 28;
    for (let i = 0; i < 29; i++) {
      const nextBase = (i === 28) ? 259 : LEN_BASE[i + 1];
      if (len >= LEN_BASE[i] && len < nextBase) {
        idx = i;
        break;
      }
    }
    writeFixedLitLen(bw, 257 + idx);
    if (LEN_EXTRA[idx] > 0) {
      bw.writeBits(len - LEN_BASE[idx], LEN_EXTRA[idx]);
    }
  }

  // Encode distance (Fixed Huffman: 5-bit code MSB-first)
  const maxCode = deflate64 ? 32 : 30;
  let dIdx = maxCode - 1;
  for (let i = 0; i < maxCode; i++) {
    const nextBase = (i === maxCode - 1) ? (maxDist + 1) : DIST_BASE[i + 1];
    if (dist >= DIST_BASE[i] && dist < nextBase) {
      dIdx = i;
      break;
    }
  }
  bw.writeHuffman(dIdx, 5);
  if (DIST_EXTRA[dIdx] > 0) {
    bw.writeBits(dist - DIST_BASE[dIdx], DIST_EXTRA[dIdx]);
  }
}

/**
 * Emit a Fixed Huffman DEFLATE / DEFLATE64 block (BTYPE=01) from a list of ops:
 *   { type: 'lit', bytes: Uint8Array }
 *   { type: 'copy', dist: number, len: number }
 */
export function emitFixedHuffmanBlock(ops, { deflate64 = false, isFinal = true } = {}) {
  const bw = new BitWriter();
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(1, 2); // BTYPE = 01 (Fixed Huffman)

  const maxChunk = deflate64 ? 65538 : 258;

  for (const op of ops) {
    if (op.type === 'lit') {
      const bytes = op.bytes;
      for (let i = 0; i < bytes.length; i++) {
        writeFixedLitLen(bw, bytes[i]);
      }
    } else if (op.type === 'copy') {
      let rem = op.len;
      while (rem > 0) {
        let take = Math.min(rem, maxChunk);
        // Ensure we never leave a 1-byte or 2-byte remainder that cannot be represented as a copy
        if (rem - take > 0 && rem - take < 3) {
          take = rem - 3;
        }
        writeCopyOne(bw, op.dist, take, deflate64);
        rem -= take;
      }
    } else {
      throw new Error(`Unknown op type: ${op.type}`);
    }
  }

  // End-of-block symbol (256 -> 7 bits of 0)
  writeFixedLitLen(bw, 256);
  return bw.toUint8Array();
}

/**
 * Compress payload bytes with standard raw DEFLATE when available (Browser CompressionStream or Node zlib),
 * falling back to uncompressed if compression does not shrink the payload.
 */
export async function compressDeflateRawBest(bytes) {
  if (bytes.length === 0) {
    return { method: 0, data: new Uint8Array(0) };
  }
  let compressed = null;
  if (typeof CompressionStream !== 'undefined') {
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const chunks = [];
      const reader = cs.readable.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const total = chunks.reduce((s, c) => s + c.length, 0);
      compressed = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        compressed.set(c, off);
        off += c.length;
      }
    } catch {
      compressed = null;
    }
  } else if (typeof process !== 'undefined' && process.versions?.node) {
    const zlib = await import('node:zlib');
    compressed = new Uint8Array(zlib.deflateRawSync(bytes, { level: 9 }));
  }

  if (compressed && compressed.length < bytes.length) {
    return { method: 8, data: compressed };
  }
  return { method: 0, data: bytes };
}
