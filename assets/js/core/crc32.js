/**
 * IEEE 802.3 CRC-32 and fast O(log N) GF(2) linear fixed-point solver.
 * Used to solve coupled self-referential CRC-32 checksums across N-ring cyclic archives
 * in sub-millisecond time without brute-force search.
 */

const CRC_POLY = 0xedb88320;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (CRC_POLY ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Multiply a 32x32 GF(2) matrix (array of 32 uint32 columns/rows) by a 32-bit vector. */
function gf2MatrixTimes(mat, vec) {
  let sum = 0;
  let v = vec >>> 0;
  let idx = 0;
  while (v !== 0) {
    if (v & 1) sum ^= mat[idx];
    v >>>= 1;
    idx++;
  }
  return sum >>> 0;
}

function gf2MatrixSquare(square, mat) {
  for (let n = 0; n < 32; n++) {
    square[n] = gf2MatrixTimes(mat, mat[n]);
  }
}

/**
 * Precompute 2^k zero-byte extension matrices for linear CRC-32 (k = 0..31, up to 2^31 bytes).
 * Extending a linear CRC state by `zeros` zero bytes equals multiplying by ZEROS_MATS[k] for each set bit k in `zeros`.
 */
const ZERO_BYTE_MATS = (() => {
  // Base matrix: effect of shifting 1 zero bit (right shift by 1, xor CRC_POLY if LSB=1)
  const odd = new Uint32Array(32);
  odd[0] = CRC_POLY;
  for (let n = 1; n < 32; n++) odd[n] = 1 << (n - 1);

  const even = new Uint32Array(32);
  gf2MatrixSquare(even, odd); // 2 zero bits
  gf2MatrixSquare(odd, even); // 4 zero bits
  gf2MatrixSquare(even, odd); // 8 zero bits = 1 zero byte

  const mats = [new Uint32Array(even)]; // mats[0] = 1 zero byte
  for (let k = 1; k < 32; k++) {
    const next = new Uint32Array(32);
    gf2MatrixSquare(next, mats[k - 1]);
    mats.push(next);
  }
  return mats;
})();

/**
 * Advance a linear (un-inverted) CRC-32 state by `zeroBytes` trailing zero bytes in O(log(zeroBytes)).
 */
export function crc32ZeroExtend(state, zeroBytes) {
  let s = state >>> 0;
  let n = zeroBytes;
  let k = 0;
  while (n > 0 && k < 32) {
    if (n & 1) {
      s = gf2MatrixTimes(ZERO_BYTE_MATS[k], s);
    }
    n = Math.floor(n / 2);
    k++;
  }
  return s >>> 0;
}

/**
 * Linear CRC-32 contribution of a single bit (bitIndex 0..31 of a little-endian uint32)
 * placed at byte offset `fieldPos` inside a buffer of total length `totalLen`.
 */
export function crc32BitContribution(totalLen, fieldPos, bitIndex) {
  const byteOffset = fieldPos + (bitIndex >>> 3);
  const bitInByte = bitIndex & 7;
  const trailingZeros = totalLen - 1 - byteOffset;
  if (trailingZeros < 0) {
    throw new RangeError(`CRC field position ${byteOffset} out of bounds for length ${totalLen}`);
  }
  // Linear CRC of a single byte (1 << bitInByte) is CRC_TABLE[1 << bitInByte]
  const base = CRC_TABLE[1 << bitInByte];
  return crc32ZeroExtend(base, trailingZeros);
}

/**
 * Solve N coupled 32-bit CRC-32 fixed-point equations:
 *   For each ring i in 0..N-1:
 *     CRC32(ringBytes_i(x_0, ..., x_{N-1})) == x_i
 *
 * Parameters:
 *   baseCrcs: Uint32Array(N) — CRC32 of each ring when all x_r are set to 0x00000000.
 *   ringLengths: Array<number>(N) — total byte length of each ring buffer.
 *   occurrences: Array<Array<{ ring: number, pos: number }>>(N)
 *     occurrences[i] lists every 4-byte little-endian slot inside ring i that holds x_{slot.ring} at byte offset slot.pos.
 *
 * Returns:
 *   Uint32Array(N) solution vector [x_0, ..., x_{N-1}], or null if the matrix (M ^ I) is singular.
 */
export function solveCoupledCrc32(baseCrcs, ringLengths, occurrences) {
  const N = baseCrcs.length;
  const dim = 32 * N;

  // Represent each row of the augmented matrix [A | b] as a BigInt of (dim + 1) bits.
  // Bit `col` (0..dim-1) is A[row][col]; bit `dim` is rhs b[row].
  const rows = new Array(dim);
  for (let i = 0; i < N; i++) {
    const bVal = baseCrcs[i] >>> 0;
    for (let bit = 0; bit < 32; bit++) {
      const r = i * 32 + bit;
      let rowBits = ((bVal >>> bit) & 1) ? (1n << BigInt(dim)) : 0n;
      // Add identity term I: (M ^ I) * x = b
      rowBits ^= (1n << BigInt(r));
      rows[r] = rowBits;
    }
  }

  // Accumulate M: column (varRing * 32 + varBit) affects rows (i * 32 + outBit)
  for (let i = 0; i < N; i++) {
    const totalLen = ringLengths[i];
    const occs = occurrences[i];
    for (let o = 0; o < occs.length; o++) {
      const { ring: varRing, pos } = occs[o];
      for (let varBit = 0; varBit < 32; varBit++) {
        const contrib = crc32BitContribution(totalLen, pos, varBit);
        if (contrib === 0) continue;
        const colMask = 1n << BigInt(varRing * 32 + varBit);
        let c = contrib;
        for (let outBit = 0; outBit < 32; outBit++) {
          if ((c >>> outBit) & 1) {
            rows[i * 32 + outBit] ^= colMask;
          }
        }
      }
    }
  }

  // Gauss-Jordan elimination over GF(2)
  let pivotRow = 0;
  for (let col = 0; col < dim; col++) {
    const colMask = 1n << BigInt(col);
    let found = -1;
    for (let r = pivotRow; r < dim; r++) {
      if ((rows[r] & colMask) !== 0n) {
        found = r;
        break;
      }
    }
    if (found === -1) {
      return null; // Singular matrix — caller should tweak 1 byte of padding and retry
    }
    if (found !== pivotRow) {
      const tmp = rows[pivotRow];
      rows[pivotRow] = rows[found];
      rows[found] = tmp;
    }
    const pRow = rows[pivotRow];
    for (let r = 0; r < dim; r++) {
      if (r !== pivotRow && (rows[r] & colMask) !== 0n) {
        rows[r] ^= pRow;
      }
    }
    pivotRow++;
  }

  const rhsBit = 1n << BigInt(dim);
  const solution = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let val = 0;
    for (let bit = 0; bit < 32; bit++) {
      if ((rows[i * 32 + bit] & rhsBit) !== 0n) {
        val |= (1 << bit);
      }
    }
    solution[i] = val >>> 0;
  }
  return solution;
}
