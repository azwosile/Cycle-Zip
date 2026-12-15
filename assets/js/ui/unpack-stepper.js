/**
 * Interactive layer-by-layer extraction simulator (Step 0 .. Step N).
 * Drives visual understanding of what emerges at each ring and syncs with the SVG topology.
 */

import { clear, el, formatBytes, formatCrc32 } from './dom.js';

export function createUnpackStepper(mount, { onStepChange }) {
  let currentStep = 0;
  let timerId = null;
  let payloadSnapshot = [];
  let resultRings = [];

  function stopAuto() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function notifyTopology() {
    if (!onStepChange) return;
    const N = resultRings.length;
    if (N === 0 || currentStep === 0) {
      onStepChange({ activeRingIdx: 0, activeEdgeIdx: null });
      return;
    }
    const unpackedIdx = (currentStep - 1) % N;
    onStepChange({ activeRingIdx: currentStep % N, activeEdgeIdx: unpackedIdx });
  }

  function render() {
    clear(mount);
    const N = resultRings.length;
    if (N === 0) return;

    const box = el('div', { className: 'stepper-box' });

    const prevBtn = el('button', {
      type: 'button',
      className: 'btn btn-xs',
      text: '上一步',
      disabled: currentStep === 0,
      onClick: () => {
        stopAuto();
        currentStep = Math.max(0, currentStep - 1);
        render();
        notifyTopology();
      },
    });

    const nextBtn = el('button', {
      type: 'button',
      className: 'btn btn-xs',
      text: '下一步',
      disabled: currentStep === N,
      onClick: () => {
        stopAuto();
        currentStep = Math.min(N, currentStep + 1);
        render();
        notifyTopology();
      },
    });

    const autoBtn = el('button', {
      type: 'button',
      className: 'btn btn-xs',
      text: timerId !== null ? '暂停演示' : '自动演示',
      onClick: () => {
        if (timerId !== null) {
          stopAuto();
          render();
          return;
        }
        if (currentStep >= N) currentStep = 0;
        timerId = setInterval(() => {
          currentStep += 1;
          render();
          notifyTopology();
          if (currentStep >= N) {
            stopAuto();
            render();
          }
        }, 1200);
        render();
      },
    });

    const resetBtn = el('button', {
      type: 'button',
      className: 'btn btn-xs',
      text: '重置',
      disabled: currentStep === 0 && timerId === null,
      onClick: () => {
        stopAuto();
        currentStep = 0;
        render();
        notifyTopology();
      },
    });

    const controls = el('div', { className: 'stepper-controls' }, [
      el('div', { className: 'stepper-btns' }, [prevBtn, nextBtn, autoBtn, resetBtn]),
      el('span', { className: 'stepper-progress mono', text: `第 ${currentStep} / ${N} 步` }),
    ]);

    const stage = el('div', { className: 'stepper-stage' });
    const entry = resultRings[0];

    if (currentStep === 0) {
      stage.append(
        el('div', { className: 'stepper-stage-title', text: `初始入口：${entry.name}` }),
        el('div', { className: 'stepper-col' }, [
          el('span', { className: 'stepper-col-label', text: '入口包指纹' }),
          el('div', { className: 'mono xsmall', text: `体积：${formatBytes(entry.bytes.length)} (${entry.bytes.length.toLocaleString()} B)` }),
          el('div', { className: 'mono xsmall', text: `CRC-32：${formatCrc32(entry.crc32)}` }),
          el('div', { className: 'sha-text mono', text: `SHA-256：${entry.sha256}` }),
        ])
      );
    } else {
      const sourceIdx = currentStep - 1;
      const nextIdx = currentStep % N;
      const sourceRing = resultRings[sourceIdx];
      const nextRing = resultRings[nextIdx];
      const userFiles = payloadSnapshot[sourceIdx] || [];

      stage.append(
        el('div', {
          className: 'stepper-stage-title',
          text: `第 ${currentStep} 层解压：解开 ${sourceRing.name}`,
        })
      );

      const userFileNodes = userFiles.length
        ? userFiles.map((f) =>
            el('li', { className: 'mono', text: `${f.name} (${formatBytes(f.size)})` })
          )
        : [el('li', { className: 'muted', text: '（无附加文件，仅包含下一环）' })];

      const cols = el('div', { className: 'stepper-cols' }, [
        el('div', { className: 'stepper-col' }, [
          el('span', { className: 'stepper-col-label', text: '解出的自定义文件' }),
          el('ul', { className: 'stepper-list' }, userFileNodes),
        ]),
        el('div', { className: 'stepper-col' }, [
          el('span', { className: 'stepper-col-label', text: `解出的下一环（第 ${nextIdx + 1} 环）` }),
          el('div', { className: 'mono xsmall', text: `${nextRing.name} · ${formatBytes(nextRing.bytes.length)}` }),
          el('div', { className: 'mono xsmall', text: `CRC-32：${formatCrc32(nextRing.crc32)}` }),
          el('div', { className: 'sha-text mono', text: `SHA-256：${nextRing.sha256.slice(0, 24)}…` }),
        ]),
      ]);

      stage.append(cols);

      if (currentStep === N) {
        stage.append(
          el('div', {
            className: 'stepper-match-banner mono',
            text: `闭环闭合：第 ${N} 层解出的 ${nextRing.name} 与初始入口包 SHA-256 完全一致 (${entry.sha256})`,
          })
        );
      }
    }

    box.append(controls, stage);
    mount.appendChild(box);
  }

  return {
    setData(ringsResult, inputRingsSnapshot) {
      stopAuto();
      currentStep = 0;
      resultRings = ringsResult || [];
      payloadSnapshot = (inputRingsSnapshot || []).map((r) =>
        (r.files || []).map((f) => ({ name: f.name, size: f.data.length }))
      );
      render();
    },
    destroy() {
      stopAuto();
    },
  };
}
