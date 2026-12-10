import { h, s } from './dom';
import { pingBand } from './ping';

type Shape = readonly [tag: 'path' | 'rect' | 'circle' | 'ellipse', attrs: Readonly<Record<string, string | number>>];

const p = (d: string): Shape => ['path', { d }];
const circle = (cx: number, cy: number, r: number, extra: Record<string, string | number> = {}): Shape => ['circle', { cx, cy, r, ...extra }];
const rect = (x: number, y: number, width: number, height: number, rx: number, extra: Record<string, string | number> = {}): Shape => [
  'rect',
  { x, y, width, height, rx, ...extra },
];

export const ICONS = {
  lock: [rect(5, 11, 14, 9, 1.5), p('M8 11V8a4 4 0 0 1 8 0v3')],
  copy: [rect(9, 9, 11, 11, 2), p('M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3')],
  mic: [rect(9, 3, 6, 11, 3), p('M5.5 11a6.5 6.5 0 0 0 13 0'), p('M12 17.5V21'), p('M9 21h6')],
  'mic-off': [rect(9, 3, 6, 11, 3), p('M5.5 11a6.5 6.5 0 0 0 13 0'), p('M12 17.5V21'), p('M9 21h6'), p('M4 4l16 16')],
  headphones: [p('M4 15v-3a8 8 0 0 1 16 0v3'), rect(3, 14, 4, 6, 1.5), rect(17, 14, 4, 6, 1.5)],
  'headphones-off': [p('M4 15v-3a8 8 0 0 1 16 0v3'), rect(3, 14, 4, 6, 1.5), rect(17, 14, 4, 6, 1.5), p('M4 4l16 16')],
  smile: [circle(12, 12, 9), p('M8.5 14a4 4 0 0 0 7 0'), circle(9, 10, 0.8, { fill: 'currentColor', stroke: 'none' }), circle(15, 10, 0.8, { fill: 'currentColor', stroke: 'none' })],
  volume: [p('M4 10v4h3.5L12 18V6L7.5 10H4Z'), p('M15 9.2a4 4 0 0 1 0 5.6'), p('M17.5 7a7 7 0 0 1 0 10')],
  'volume-off': [p('M4 10v4h3.5L12 18V6L7.5 10H4Z'), p('M16 9.5l5 5'), p('M21 9.5l-5 5')],
  fullscreen: [p('M4 9V4h5'), p('M15 4h5v5'), p('M20 15v5h-5'), p('M9 20H4v-5')],
  help: [circle(12, 12, 9), p('M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.8.5-1.1 1-1.1 1.8'), circle(12, 17, 0.8, { fill: 'currentColor', stroke: 'none' })],
  leave: [p('M10 4H5v16h5'), p('M14 8l4 4-4 4'), p('M9 12h9')],
  close: [p('M6 6l12 12'), p('M18 6L6 18')],
  info: [circle(12, 12, 9), p('M12 11v5.5'), circle(12, 7.8, 0.8, { fill: 'currentColor', stroke: 'none' })],
  warning: [p('M12 4l9 16H3L12 4Z'), p('M12 10v4'), circle(12, 17, 0.8, { fill: 'currentColor', stroke: 'none' })],
  blocking: [circle(12, 12, 9), p('M8.5 8.5l7 7'), p('M15.5 8.5l-7 7')],
  users: [circle(9, 8.5, 3), p('M3.5 19a5.5 5.5 0 0 1 11 0'), circle(17, 9.5, 2.3), p('M16 14.2a4.5 4.5 0 0 1 5 4.8')],
  route: [circle(5, 12, 2), circle(19, 12, 2), p('M7 12h10')],
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 22): SVGSVGElement {
  const svg = s('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.5,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
    class: `icon icon-${name}`,
  });
  for (const [tag, attrs] of ICONS[name]) {
    const shape = s(tag);
    for (const [key, value] of Object.entries(attrs)) shape.setAttribute(key, String(value));
    svg.appendChild(shape);
  }
  return svg;
}

const BAR_X = [1, 5.4, 9.8, 14.2, 18.6] as const;
const BAR_HEIGHT = [5, 9, 13, 17, 21] as const;

export function pingBars(rttMs: number | null): SVGSVGElement {
  const band = pingBand(rttMs);
  const svg = s('svg', {
    viewBox: '0 0 22 22',
    width: 22,
    height: 22,
    'aria-hidden': 'true',
    focusable: 'false',
    class: `ping-bars ping-${band.tone}`,
  });
  BAR_X.forEach((x, index) => {
    const filled = index < band.bars;
    const height = BAR_HEIGHT[index] ?? 5;
    svg.appendChild(
      s('rect', {
        x,
        y: 22 - height,
        width: 3,
        height,
        rx: 0.5,
        class: filled ? 'ping-bar is-filled' : 'ping-bar',
        style: `--bar-index:${index}`,
      }),
    );
  });
  if (band.bars === 0 && rttMs === null) return svg;
  if (band.bars === 0) svg.appendChild(s('path', { d: 'M2 21L20 3', class: 'ping-cut' }));
  return svg;
}

export function pingCut(): SVGSVGElement {
  const svg = pingBars(Number.NaN);
  return svg;
}

const LOGO_TILE = 'M7 0H32V25L25 32H0V7Z';
const LOGO_SHARDS = ['M9 6L16.69 10.27L14 23.22L9 26Z', 'M19.38 11.77L27 16L17.39 21.34Z'];

export function brand(small = false): HTMLElement {
  const mark = s('svg', { viewBox: '0 0 32 32', 'aria-hidden': 'true', focusable: 'false', class: 'brand-mark' },
    s('path', { d: LOGO_TILE, class: 'brand-tile' }),
    ...LOGO_SHARDS.map(d => s('path', { d, class: 'brand-shard' })));
  return h('p', { class: small ? 'brand brand--small' : 'brand' }, mark, h('span', null, 'live-', h('span', { class: 'brand-accent', text: 'p2p' })));
}
