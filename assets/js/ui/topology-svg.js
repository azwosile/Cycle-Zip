/**
 * Interactive SVG cycle topology renderer for N = 1..6 rings.
 * Features exact ray-box intersection (zero arrow clipping on N=5/6),
 * liquid glass node gradients, specular top rim, and subtle flowing edges.
 */

import { clear, svgEl, formatBytes, truncateMiddle } from './dom.js';

const W = 440;
const H = 252;
const NODE_W = 112;
const NODE_H = 42;

function computeNodePositions(count) {
  if (count === 1) {
    return [{ x: 136, y: H / 2 }];
  }
  if (count === 2) {
    return [
      { x: 106, y: H / 2 },
      { x: 334, y: H / 2 },
    ];
  }
  const cx = W / 2;
  const cy = H / 2;
  const rx = count >= 5 ? 150 : 138;
  const ry = count >= 5 ? 88 : 80;
  const pts = [];
  for (let i = 0; i < count; i++) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count;
    pts.push({
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    });
  }
  return pts;
}

function rayBoxDistance(ux, uy, pad) {
  const halfW = NODE_W / 2 + pad;
  const halfH = NODE_H / 2 + pad;
  const tx = Math.abs(ux) > 1e-6 ? halfW / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? halfH / Math.abs(uy) : Infinity;
  return Math.min(tx, ty);
}

function buildCurvedEdge(p1, p2, count) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;

  // Outward normal for clockwise polygon
  const nx = uy;
  const ny = -ux;
  const bend = count === 2 ? 44 : count >= 5 ? 16 : 22;

  // Control point slightly bowed outward from chord midpoint
  const cpx = (p1.x + p2.x) / 2 + nx * bend;
  const cpy = (p1.y + p2.y) / 2 + ny * bend;

  // Tangent directions from p1 -> cp and p2 -> cp for accurate ray-box clipping
  const d1x = cpx - p1.x;
  const d1y = cpy - p1.y;
  const len1 = Math.hypot(d1x, d1y) || 1;
  const u1x = d1x / len1;
  const u1y = d1y / len1;

  const d2x = cpx - p2.x;
  const d2y = cpy - p2.y;
  const len2 = Math.hypot(d2x, d2y) || 1;
  const u2x = d2x / len2;
  const u2y = d2y / len2;

  const padStart = Math.min(rayBoxDistance(u1x, u1y, 3), Math.max(0, len1 - 2));
  const padEnd = Math.min(rayBoxDistance(u2x, u2y, 6), Math.max(0, len2 - 2));

  const sx = p1.x + u1x * padStart;
  const sy = p1.y + u1y * padStart;
  const ex = p2.x + u2x * padEnd;
  const ey = p2.y + u2y * padEnd;

  // Midpoint on quadratic Bezier (t = 0.5)
  const lx = 0.25 * sx + 0.5 * cpx + 0.25 * ex;
  const ly = 0.25 * sy + 0.5 * cpy + 0.25 * ey;

  return {
    d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cpx.toFixed(1)} ${cpy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    lx,
    ly,
  };
}

/**
 * Render the interactive cycle SVG.
 * @param {HTMLElement} mount
 * @param {object} opts
 * @param {Array<{name: string, files: Array<{data: Uint8Array}>}>} opts.rings
 * @param {number|null} opts.activeRingIdx
 * @param {number|null} opts.activeEdgeIdx
 * @param {boolean} opts.verified
 * @param {(idx: number) => void} opts.onSelectRing
 */
export function renderTopologySvg(mount, opts) {
  clear(mount);
  const { rings, activeRingIdx = null, activeEdgeIdx = null, verified = false, onSelectRing } = opts;
  const count = rings.length;
  if (count === 0) return;

  const svg = svgEl('svg', {
    class: 'topology-svg',
    viewBox: `0 0 ${W} ${H}`,
    role: 'img',
    'aria-label': `${count} 环循环路径图`,
  });

  // Gradients, subtle glass shadow & arrowhead markers
  const defs = svgEl('defs', {}, [
    svgEl('linearGradient', { id: 'topo-node-glass', x1: '0%', y1: '0%', x2: '0%', y2: '100%' }, [
      svgEl('stop', { offset: '0%', 'stop-color': 'var(--topo-node-top)' }),
      svgEl('stop', { offset: '100%', 'stop-color': 'var(--topo-node-bottom)' }),
    ]),
    svgEl('filter', { id: 'topo-node-shadow', x: '-12%', y: '-18%', width: '124%', height: '148%' }, [
      svgEl('feDropShadow', {
        dx: '0',
        dy: '2',
        stdDeviation: '2.5',
        'flood-color': '#0f172a',
        'flood-opacity': '0.14',
      }),
    ]),
    svgEl('marker', {
      id: 'arrow-default',
      viewBox: '0 0 10 10',
      refX: '8.5',
      refY: '5',
      markerWidth: '6',
      markerHeight: '6',
      orient: 'auto-start-reverse',
    }, [svgEl('path', { d: 'M 0 1.5 L 9 5 L 0 8.5 z', fill: 'var(--border-strong)' })]),
    svgEl('marker', {
      id: 'arrow-active',
      viewBox: '0 0 10 10',
      refX: '8.5',
      refY: '5',
      markerWidth: '6.5',
      markerHeight: '6.5',
      orient: 'auto-start-reverse',
    }, [svgEl('path', { d: 'M 0 1.5 L 9 5 L 0 8.5 z', fill: 'var(--accent)' })]),
    svgEl('marker', {
      id: 'arrow-verified',
      viewBox: '0 0 10 10',
      refX: '8.5',
      refY: '5',
      markerWidth: '6',
      markerHeight: '6',
      orient: 'auto-start-reverse',
    }, [svgEl('path', { d: 'M 0 1.5 L 9 5 L 0 8.5 z', fill: 'var(--status-ok)' })]),
  ]);
  svg.appendChild(defs);

  const positions = computeNodePositions(count);

  // Draw edges
  if (count === 1) {
    const p = positions[0];
    const x0 = p.x + NODE_W / 2 + 2;
    const y0 = p.y - 10;
    const x1 = p.x + NODE_W / 2 + 5;
    const y1 = p.y + 10;
    const d = `M ${x0} ${y0} C ${x0 + 102} ${y0 - 62}, ${x1 + 102} ${y1 + 62}, ${x1} ${y1}`;
    const isEdgeActive = activeEdgeIdx === 0 || activeRingIdx === 0;
    const edgeClass = isEdgeActive ? 'topo-edge active' : verified ? 'topo-edge verified' : 'topo-edge';
    const flowClass = isEdgeActive
      ? 'topo-edge-flow active'
      : verified
        ? 'topo-edge-flow verified'
        : 'topo-edge-flow';
    const markerUrl = isEdgeActive
      ? 'url(#arrow-active)'
      : verified
        ? 'url(#arrow-verified)'
        : 'url(#arrow-default)';

    const basePath = svgEl('path', { class: edgeClass, d, 'marker-end': markerUrl }, [
      svgEl('title', { text: `第 1 次解压：${rings[0].name} → 还原自身` }),
    ]);
    svg.appendChild(basePath);
    svg.appendChild(svgEl('path', { class: flowClass, d }));

    // Pill label placed cleanly outside the rightmost apex of the cubic curve
    const pillX = x0 + 88;
    const pillY = p.y - 10;
    svg.appendChild(
      svgEl('rect', {
        class: 'topo-label-pill',
        x: pillX,
        y: pillY,
        width: 82,
        height: 20,
        rx: '10',
      })
    );
    svg.appendChild(
      svgEl('text', {
        class: 'topo-edge-label',
        x: pillX + 41,
        y: p.y + 3,
        'text-anchor': 'middle',
        text: '解压还原自身',
      })
    );
  } else {
    for (let i = 0; i < count; i++) {
      const next = (i + 1) % count;
      const edge = buildCurvedEdge(positions[i], positions[next], count);
      const isEdgeActive = activeEdgeIdx === i || (activeEdgeIdx === null && activeRingIdx === i);
      const edgeClass = isEdgeActive ? 'topo-edge active' : verified ? 'topo-edge verified' : 'topo-edge';
      const flowClass = isEdgeActive
        ? 'topo-edge-flow active'
        : verified
          ? 'topo-edge-flow verified'
          : 'topo-edge-flow';
      const markerUrl = isEdgeActive
        ? 'url(#arrow-active)'
        : verified
          ? 'url(#arrow-verified)'
          : 'url(#arrow-default)';

      const fromLetter = String.fromCharCode(65 + i);
      const toLetter = String.fromCharCode(65 + next);

      svg.appendChild(
        svgEl('path', { class: edgeClass, d: edge.d, 'marker-end': markerUrl }, [
          svgEl('title', { text: `第 ${i + 1} 次解压：环 ${fromLetter} → 环 ${toLetter}` }),
        ])
      );
      svg.appendChild(svgEl('path', { class: flowClass, d: edge.d }));

      // Micro frosted pill behind step index
      const pillW = 22;
      const pillH = 15;
      svg.appendChild(
        svgEl('rect', {
          class: 'topo-label-pill',
          x: (edge.lx - pillW / 2).toFixed(1),
          y: (edge.ly - pillH / 2).toFixed(1),
          width: pillW,
          height: pillH,
          rx: '7.5',
        })
      );
      svg.appendChild(
        svgEl('text', {
          class: 'topo-edge-label',
          x: edge.lx.toFixed(1),
          y: (edge.ly + 3).toFixed(1),
          'text-anchor': 'middle',
          text: `#${i + 1}`,
        })
      );
    }
  }

  // Draw glass nodes
  rings.forEach((ring, idx) => {
    const p = positions[idx];
    const letter = String.fromCharCode(65 + idx);
    const totalBytes = ring.files.reduce((sum, f) => sum + f.data.length, 0);
    const isActive = activeRingIdx === idx;
    const nodeClass = isActive
      ? 'topo-node active'
      : verified
        ? 'topo-node verified'
        : 'topo-node';

    const g = svgEl('g', {
      class: nodeClass,
      role: 'button',
      tabindex: '0',
      'aria-label': `定位到第 ${idx + 1} 环 ${ring.name}`,
      onClick: () => onSelectRing && onSelectRing(idx),
      onKeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (onSelectRing) onSelectRing(idx);
        }
      },
    });

    const rx = p.x - NODE_W / 2;
    const ry = p.y - NODE_H / 2;

    g.appendChild(
      svgEl('rect', {
        class: 'topo-node-rect',
        x: rx.toFixed(1),
        y: ry.toFixed(1),
        width: NODE_W,
        height: NODE_H,
        rx: '8',
        filter: 'url(#topo-node-shadow)',
      })
    );

    // Top specular glass rim highlight
    g.appendChild(
      svgEl('line', {
        class: 'topo-node-rim',
        x1: (rx + 8).toFixed(1),
        y1: (ry + 1.2).toFixed(1),
        x2: (rx + NODE_W - 8).toFixed(1),
        y2: (ry + 1.2).toFixed(1),
      })
    );

    g.appendChild(
      svgEl('text', {
        class: 'topo-node-title',
        x: p.x.toFixed(1),
        y: (p.y - 4).toFixed(1),
        'text-anchor': 'middle',
        text: `[${letter}] ${truncateMiddle(ring.name, 12)}`,
      })
    );

    g.appendChild(
      svgEl('text', {
        class: 'topo-node-sub',
        x: p.x.toFixed(1),
        y: (p.y + 12).toFixed(1),
        'text-anchor': 'middle',
        text: `${ring.files.length} 文件 · ${formatBytes(totalBytes)}`,
      })
    );

    svg.appendChild(g);
  });

  mount.appendChild(svg);
}
