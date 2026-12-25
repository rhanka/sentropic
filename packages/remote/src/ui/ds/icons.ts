import type { Shape, Tone } from './contract.ts';

// The icons of the page: the Lucide paths (ISC) that the design system draws, one path each. `circle`, `pause`, `play` and
// `point` are drawn here in the same line: signs of a session that the design system does not have.
const PATHS = {
  back: 'M12 19l-7-7 7-7M19 12H5',
  check: 'M20 6 9 17l-5-5',
  chevron: 'M9 18l6-6-6-6',
  circle: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  close: 'M18 6 6 18M6 6l12 12',
  conversation: 'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
  down: 'M12 5v14M19 12l-7 7-7-7',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20',
  loop: 'M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5',
  more: 'M13 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0M20 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0M6 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4l13 8-13 8z',
  point: 'M13.5 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
  power: 'M12 2v10M18.4 6.6a9 9 0 1 1-12.77.04',
  release: 'M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15',
  retry: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5',
  send: 'M5 12l7-7 7 7M12 19V5',
  signOut: 'M16 17l5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4',
  siren: 'M7 18v-6a5 5 0 1 1 10 0v6M5 21a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-1a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2zM21 12h1M18.5 4.5 18 5M2 12h1M12 2v1M4.929 4.929l.707.707M12 12v6',
  stop: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
  terminal: 'M12 19h8M4 17l6-6-6-6',
} as const;
export type IconName = keyof typeof PATHS;

const SVG = 'http://www.w3.org/2000/svg';
const LOOK = {
  viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor',
  'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
};

/** A decorative icon: the name belongs to its button. Built through the DOM, never from markup. */
export function icon(doc: Document, name: IconName): SVGElement {
  const svg = doc.createElementNS(SVG, 'svg');
  for (const [key, value] of Object.entries(LOOK)) svg.setAttribute(key, value);
  const path = doc.createElementNS(SVG, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

/** The sign of a state, in the list and above the open session. A screen reader says its `name`, unless a word next to it does. */
export function sign(doc: Document, tone: Tone, shape: Shape, name?: string): HTMLElement {
  const node = doc.createElement('span');
  node.classList.add(...['', `--${shape}`, `--${tone}`].map((kind) => 'st-chatSessionList__sign' + kind));
  if (name) {
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', name);
  } else node.setAttribute('aria-hidden', 'true');
  node.append(shape === 'dot' ? Object.assign(doc.createElement('span'), { className: `st-statusDot__dot st-statusDot__dot--${tone}` }) : icon(doc, shape));
  return node;
}
