/**
 * Native Module Web Worker for Cycle-Zip.
 * Runs generateCycleArchive off the main thread and transfers output buffers zero-copy.
 */

import { generateCycleArchive } from './core/engine.js';

self.addEventListener('message', async (event) => {
  const { id, formatId, rings } = event.data || {};
  try {
    const result = await generateCycleArchive(formatId, rings);
    const seen = new Set();
    const transfer = [];
    for (const ring of result.rings) {
      if (ring && ring.bytes && ring.bytes.buffer && !seen.has(ring.bytes.buffer)) {
        seen.add(ring.bytes.buffer);
        transfer.push(ring.bytes.buffer);
      }
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      message: err && err.message ? err.message : String(err),
    });
  }
});
