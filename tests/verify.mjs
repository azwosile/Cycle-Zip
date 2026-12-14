/**
 * End-to-end verification suite for Cycle-Zip.
 * Generates 1-ring, 2-ring, and 3-ring archives across all 5 supported formats
 * and verifies every single one with real external tools (7z, unzip, python3 zipfile, gzip, zstd, tar)
 * checking:
 *   1. Zero-warning integrity tests
 *   2. Exact SHA-256 byte-for-byte closure after extracting a full cycle (ring 0 -> ... -> ring 0)
 *   3. Exact recovery of every user payload file
 *   4. Unique PK\x05\x06 signature count == 1 for ZIP formats
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { generateCycleArchive, sha256Hex } from '../assets/js/core/engine.js';

const enc = new TextEncoder();

function deterministicRandom(seedStr, size) {
  const out = new Uint8Array(size);
  let off = 0;
  let counter = 0;
  while (off < size) {
    const h = crypto.createHash('sha256').update(`${seedStr}:${counter++}`).digest();
    const take = Math.min(h.length, size - off);
    out.set(h.subarray(0, take), off);
    off += take;
  }
  return out;
}

function countOccurrences(buf, needle) {
  let count = 0;
  for (let i = 0; i <= buf.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) count++;
  }
  return count;
}

function runCmd(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const EOCD = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);

async function verifyZipCase(formatId, label, ringsInput, tools) {
  const res = await generateCycleArchive(formatId, ringsInput);
  const N = res.rings.length;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `cycle-zip-${formatId}-`));

  try {
    const startFile = path.join(tmpDir, res.rings[0].name);
    fs.writeFileSync(startFile, res.rings[0].bytes);
    const origSha = res.rings[0].sha256;

    const eocdCount = countOccurrences(res.rings[0].bytes, EOCD);
    if (eocdCount !== 1) {
      throw new Error(`Expected exactly 1 PK\\x05\\x06 signature, found ${eocdCount}`);
    }

    for (const tool of tools) {
      if (tool === '7z') {
        const out = runCmd('7z', ['t', startFile], tmpDir);
        if (!out.includes('Everything is Ok') || out.includes('Warnings:')) {
          throw new Error(`7z t warning/failure:\n${out}`);
        }
      } else if (tool === 'unzip') {
        runCmd('unzip', ['-t', startFile], tmpDir);
      } else if (tool === 'pyzip') {
        runCmd('python3', ['-m', 'zipfile', '-t', startFile], tmpDir);
      }
    }

    let currentArchive = startFile;
    for (let step = 0; step < N; step++) {
      const stepDir = path.join(tmpDir, `step_${step}`);
      fs.mkdirSync(stepDir);
      runCmd('7z', ['x', '-y', `-o${stepDir}`, currentArchive], tmpDir);

      for (const f of ringsInput[step].files) {
        const extracted = fs.readFileSync(path.join(stepDir, f.name));
        if ((await sha256Hex(extracted)) !== (await sha256Hex(f.data))) {
          throw new Error(`Payload mismatch on step ${step} file ${f.name}`);
        }
      }

      const nextIdx = (step + 1) % N;
      currentArchive = path.join(stepDir, res.rings[nextIdx].name);
      if (!fs.existsSync(currentArchive)) {
        throw new Error(`Next ring archive missing: ${currentArchive}`);
      }
    }

    const finalBytes = fs.readFileSync(currentArchive);
    const finalSha = await sha256Hex(finalBytes);
    if (finalSha !== origSha) {
      throw new Error(`Closure SHA-256 mismatch: orig=${origSha}, final=${finalSha}`);
    }

    console.log(
      `[PASS] ${label.padEnd(32)} | ${res.rings[0].bytes.length.toString().padStart(8)} B | ${res.stats.elapsedMs ?? res.elapsedMs} ms | sha256=${origSha.slice(0, 16)}... | EOCD=1 | tools=${tools.join(',')}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function verifyTarCase(formatId, label, ringsInput, decompressCmd) {
  const res = await generateCycleArchive(formatId, ringsInput);
  const N = res.rings.length;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `cycle-tar-${formatId}-`));

  try {
    const startFile = path.join(tmpDir, res.rings[0].name);
    fs.writeFileSync(startFile, res.rings[0].bytes);
    const origSha = res.rings[0].sha256;

    if (decompressCmd === 'gzip') {
      runCmd('gzip', ['-t', startFile], tmpDir);
    } else if (decompressCmd === 'zstd') {
      runCmd('zstd', ['-t', startFile], tmpDir);
    }

    let currentArchive = startFile;
    for (let step = 0; step < N; step++) {
      const stepDir = path.join(tmpDir, `step_${step}`);
      fs.mkdirSync(stepDir);
      if (decompressCmd === 'gzip') {
        runCmd('tar', ['-xzf', currentArchive, '-C', stepDir], tmpDir);
      } else {
        runCmd('tar', ['--zstd', '-xf', currentArchive, '-C', stepDir], tmpDir);
      }

      for (const f of ringsInput[step].files) {
        const extracted = fs.readFileSync(path.join(stepDir, f.name));
        if ((await sha256Hex(extracted)) !== (await sha256Hex(f.data))) {
          throw new Error(`Payload mismatch on step ${step} file ${f.name}`);
        }
      }

      const nextIdx = (step + 1) % N;
      currentArchive = path.join(stepDir, res.rings[nextIdx].name);
      if (!fs.existsSync(currentArchive)) {
        throw new Error(`Next ring archive missing: ${currentArchive}`);
      }
    }

    const finalBytes = fs.readFileSync(currentArchive);
    const finalSha = await sha256Hex(finalBytes);
    if (finalSha !== origSha) {
      throw new Error(`Closure SHA-256 mismatch: orig=${origSha}, final=${finalSha}`);
    }

    console.log(
      `[PASS] ${label.padEnd(32)} | ${res.rings[0].bytes.length.toString().padStart(8)} B | ${res.stats.elapsedMs} ms | sha256=${origSha.slice(0, 16)}... | cmd=${decompressCmd}+tar`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('=== Cycle-Zip External-Tool Closure Verification ===\n');

  await verifyZipCase(
    'zip-deflate',
    'ZIP-DEFLATE 1-ring (text)',
    [{ name: 'a.zip', files: [{ name: 'hello.txt', data: enc.encode('Hello Cycle-Zip 1-ring!\n') }] }],
    ['7z', 'unzip', 'pyzip']
  );
  await verifyZipCase(
    'zip-deflate',
    'ZIP-DEFLATE 2-ring (diff files)',
    [
      { name: 'a.zip', files: [{ name: 'note_a.txt', data: enc.encode('Ring A payload\n'.repeat(20)) }] },
      { name: 'b.zip', files: [{ name: 'note_b.txt', data: enc.encode('Ring B payload\n'.repeat(30)) }] },
    ],
    ['7z', 'unzip', 'pyzip']
  );
  await verifyZipCase(
    'zip-deflate',
    'ZIP-DEFLATE 3-ring (multi-file)',
    [
      { name: 'a.zip', files: [{ name: 'a1.txt', data: enc.encode('A1') }, { name: 'a2.txt', data: enc.encode('A2'.repeat(40)) }] },
      { name: 'b.zip', files: [{ name: 'b.bin', data: deterministicRandom('b3', 1200) }] },
      { name: 'c.zip', files: [{ name: 'c.txt', data: enc.encode('Ring C final step!\n') }] },
    ],
    ['7z', 'unzip', 'pyzip']
  );

  await verifyZipCase(
    'zip-deflate64',
    'ZIP-DEFLATE64 1-ring (42KB rand)',
    [{ name: 'a64.zip', files: [{ name: 'rand_42k.bin', data: deterministicRandom('d64_1', 42000) }] }],
    ['7z', 'unzip']
  );
  await verifyZipCase(
    'zip-deflate64',
    'ZIP-DEFLATE64 2-ring (20KB+20KB)',
    [
      { name: 'a64.zip', files: [{ name: 'r1.bin', data: deterministicRandom('d64_2a', 20000) }] },
      { name: 'b64.zip', files: [{ name: 'r2.bin', data: deterministicRandom('d64_2b', 20000) }] },
    ],
    ['7z', 'unzip']
  );

  await verifyTarCase(
    'tar-gz',
    'TAR.GZ 1-ring',
    [{ name: 'a.tar.gz', files: [{ name: 'hello.txt', data: enc.encode('Hello tar.gz 1-ring!\n') }] }],
    'gzip'
  );
  await verifyTarCase(
    'tar-gz',
    'TAR.GZ 2-ring',
    [
      { name: 'a.tar.gz', files: [{ name: 'a.txt', data: enc.encode('Ring A in tar.gz\n') }] },
      { name: 'b.tar.gz', files: [{ name: 'b.bin', data: deterministicRandom('gz2b', 2048) }] },
    ],
    'gzip'
  );
  await verifyTarCase(
    'tar-gz',
    'TAR.GZ 3-ring',
    [
      { name: 'a.tar.gz', files: [{ name: 'a.txt', data: enc.encode('A') }] },
      { name: 'b.tar.gz', files: [{ name: 'b.txt', data: enc.encode('B') }] },
      { name: 'c.tar.gz', files: [{ name: 'c.txt', data: enc.encode('C') }] },
    ],
    'gzip'
  );

  await verifyTarCase(
    'tar-zst',
    'TAR.ZST 1-ring (150KB rand)',
    [{ name: 'a.tar.zst', files: [{ name: 'big_150k.bin', data: deterministicRandom('zst1', 150000) }] }],
    'zstd'
  );
  await verifyTarCase(
    'tar-zst',
    'TAR.ZST 2-ring (120KB+135KB)',
    [
      { name: 'a.tar.zst', files: [{ name: 'a_120k.bin', data: deterministicRandom('zst2a', 120000) }] },
      { name: 'b.tar.zst', files: [{ name: 'b_135k.bin', data: deterministicRandom('zst2b', 135000) }] },
    ],
    'zstd'
  );
  await verifyTarCase(
    'tar-zst',
    'TAR.ZST 3-ring (60KB x 3)',
    [
      { name: 'a.tar.zst', files: [{ name: 'a.bin', data: deterministicRandom('zst3a', 60000) }] },
      { name: 'b.tar.zst', files: [{ name: 'b.bin', data: deterministicRandom('zst3b', 60000) }] },
      { name: 'c.tar.zst', files: [{ name: 'c.bin', data: deterministicRandom('zst3c', 60000) }] },
    ],
    'zstd'
  );

  await verifyZipCase(
    'zip-zstd',
    'ZIP-ZSTD M93 1-ring (150KB rand)',
    [{ name: 'a93.zip', files: [{ name: 'big_150k.bin', data: deterministicRandom('m93_1', 150000) }] }],
    ['7z']
  );
  await verifyZipCase(
    'zip-zstd',
    'ZIP-ZSTD M93 2-ring (110KB+125K)',
    [
      { name: 'a93.zip', files: [{ name: 'a_110k.bin', data: deterministicRandom('m93_2a', 110000) }] },
      { name: 'b93.zip', files: [{ name: 'b_125k.bin', data: deterministicRandom('m93_2b', 125000) }] },
    ],
    ['7z']
  );

  console.log('\nALL 13 EXTERNAL-TOOL CLOSURE TESTS PASSED!');
}

main().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});
