/**
 * Unified Cycle-Zip generation entry point and SHA-256 helper.
 */

import { buildZipCycle } from './zip-cycle.js';
import { buildTarZstCycle, buildZipZstdCycle } from './zstd-cycle.js';
import { buildTarGzCycle } from './gz-cycle.js';
import { getFormatMeta } from './formats.js';

export async function sha256Hex(bytes) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  const nodeCrypto = await import('node:crypto');
  return nodeCrypto.createHash('sha256').update(bytes).digest('hex');
}

function sanitizeFileName(raw, fallback) {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .trim();
  return cleaned || fallback;
}

/**
 * Generate an N-ring cyclic archive in the requested format.
 *
 * @param {string} formatId - 'zip-deflate' | 'zip-deflate64' | 'tar-gz' | 'tar-zst' | 'zip-zstd'
 * @param {Array<{ name?: string, files: Array<{ name: string, data: Uint8Array }> }>} rings
 */
export async function generateCycleArchive(formatId, rings) {
  const t0 = performance.now();
  const meta = getFormatMeta(formatId);
  if (!meta) {
    throw new Error(`不支持的格式：${formatId}`);
  }
  if (!Array.isArray(rings) || rings.length < 1) {
    throw new Error('至少需要配置 1 个环。');
  }

  const usedRingNames = new Set();
  const normalized = rings.map((r, idx) => {
    const defaultStem = rings.length === 1 ? 'cycle' : `ring_${String.fromCharCode(97 + idx)}`;
    let name = sanitizeFileName(r.name, `${defaultStem}${meta.ext}`);
    if (!name.toLowerCase().endsWith(meta.ext)) {
      name += meta.ext;
    }
    if (usedRingNames.has(name.toLowerCase())) {
      const stem = name.slice(0, -meta.ext.length);
      name = `${stem}_${idx + 1}${meta.ext}`;
    }
    usedRingNames.add(name.toLowerCase());

    const usedFileNames = new Set([name.toLowerCase()]);
    const files = (r.files || []).map((f, fIdx) => {
      let fn = sanitizeFileName(f.name, `file_${fIdx + 1}.bin`);
      if (usedFileNames.has(fn.toLowerCase())) {
        fn = `payload_${fIdx + 1}_${fn}`;
      }
      usedFileNames.add(fn.toLowerCase());
      return {
        name: fn,
        data: f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data || []),
      };
    });

    return { name, files };
  });

  let result;
  switch (formatId) {
    case 'zip-deflate':
      result = await buildZipCycle(normalized, { deflate64: false });
      break;
    case 'zip-deflate64':
      result = await buildZipCycle(normalized, { deflate64: true });
      break;
    case 'tar-gz':
      result = buildTarGzCycle(normalized);
      break;
    case 'tar-zst':
      result = buildTarZstCycle(normalized);
      break;
    case 'zip-zstd':
      result = await buildZipZstdCycle(normalized);
      break;
    default:
      throw new Error(`未找到格式编码器：${formatId}`);
  }

  for (const ring of result.rings) {
    ring.sha256 = await sha256Hex(ring.bytes);
  }
  result.elapsedMs = +(performance.now() - t0).toFixed(2);
  return result;
}
