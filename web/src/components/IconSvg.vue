<script lang="ts">
import { createCommentVNode, h, type FunctionalComponent } from 'vue';

type Shape = ['path' | 'circle' | 'rect', Record<string, number | string>];
const path = (d: string, attrs?: Record<string, string>): Shape => ['path', { d, ...attrs }];
const circle = (cx: number, cy: number, r: number): Shape => ['circle', { cx, cy, r }];
const dot = (cx: number, cy: number, r: number): Shape =>
  ['circle', { cx, cy, r, fill: 'currentColor', stroke: 'none' }];
const rect = (x: number, y: number, width: number, height: number, rx: number): Shape =>
  ['rect', { x, y, width, height, rx }];

const bookmark = 'M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1Z';
const heart = 'M12 20.5s-7.5-4.8-9.3-9A5.4 5.4 0 0 1 12 6.2a5.4 5.4 0 0 1 9.3 5.3c-1.8 4.2-9.3 9-9.3 9Z';
const chevronLeft = 'm15 18-6-6 6-6';

// Share only the geometry. Each rendered SVG gets its own VNodes.
const icons = {
  home: [path('M3 10.5 12 3l9 7.5'), path('M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5'), path('M9 21v-6h6v6')],
  article: [
    path('M6 3h9l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z'),
    path('M14 3v5h5'),
    path('M8.5 12h7'),
    path('M8.5 16h5'),
  ],
  grid: [rect(3, 3, 7, 7, 1.5), rect(14, 3, 7, 7, 1.5), rect(3, 14, 7, 7, 1.5), rect(14, 14, 7, 7, 1.5)],
  chat: [path('M21 11.5a8.5 8.5 0 0 1-8.5 8.5 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7A8.4 8.4 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3h.5A8.5 8.5 0 0 1 21 11.5Z')],
  pen: [path('M12 20h9'), path('M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z')],
  bookmark: [path(bookmark)],
  'bookmark-filled': [path(bookmark, { fill: 'currentColor' })],
  user: [circle(12, 8, 4), path('M4 20a8 8 0 0 1 16 0')],
  shield: [path('M12 3 4 6.5v5.2c0 5.1 3.4 9.1 8 10.3 4.6-1.2 8-5.2 8-10.3V6.5L12 3Z'), path('m9 12 2 2 4-4')],
  search: [circle(11, 11, 7), path('m20 20-3.5-3.5')],
  sun: [
    circle(12, 12, 4),
    path('M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'),
  ],
  moon: [path('M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z')],
  monitor: [rect(2, 3, 20, 14, 2), path('M8 21h8M12 17v4')],
  calendar: [rect(3, 4, 18, 18, 2), path('M16 2v4M8 2v4M3 10h18M9 15l2 2 4-4')],
  heart: [path(heart)],
  'heart-filled': [path(heart, { fill: 'currentColor' })],
  comment: [path('M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z')],
  flag: [path('M5 21V4m0 0h11l-2 4.5L16 13H5')],
  pin: [path('m12 17 0 5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a1 1 0 0 0 0-2H8a1 1 0 0 0 0 2h1v4.76Z')],
  share: [circle(18, 5, 3), circle(6, 12, 3), circle(18, 19, 3), path('m8.6 13.5 6.8 4M15.4 6.5l-6.8 4')],
  image: [rect(3, 4, 18, 16, 2), circle(8.5, 9.5, 1.5), path('m21 16-5-5-6 6-2-2-5 5')],
  poll: [path('M4 20V10M10 20V4M16 20v-7M22 20H2')],
  lock: [rect(4, 11, 16, 10, 2), path('M8 11V7a4 4 0 0 1 8 0v4')],
  users: [circle(9, 7, 3.5), path('M2 20a7 7 0 0 1 14 0'), circle(17, 9, 2.5), path('M17 14.5a5 5 0 0 1 5 5.5')],
  eye: [path('M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7-10-7-10-7Z'), circle(12, 12, 3)],
  'eye-off': [
    path('M17.9 17.9A10.6 10.6 0 0 1 12 19c-6.2 0-10-7-10-7a18.8 18.8 0 0 1 4.2-5M9.9 4.2A10.5 10.5 0 0 1 12 5c6.2 0 10 7 10 7a18.5 18.5 0 0 1-2.5 3.4'),
    path('m3 3 18 18'),
  ],
  x: [path('M18 6 6 18M6 6l12 12')],
  plus: [path('M12 5v14M5 12h14')],
  trash: [path('M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14')],
  back: [path(chevronLeft)],
  reply: [path('M9 17 4 12l5-5'), path('M20 18v-2a4 4 0 0 0-4-4H4')],
  send: [path('m22 2-7 20-4-9-9-4Z'), path('M22 2 11 13')],
  refresh: [path('M21 12a9 9 0 1 1-2.64-6.36L21 8'), path('M21 3v5h-5')],
  alert: [path('M12 3 2 20h20L12 3Z'), path('M12 9v4M12 17h.01')],
  check: [path('m5 12 5 5L20 7')],
  verified: [dot(12, 12, 10), path('m8.5 12.2 2.4 2.4 4.8-5.2', { stroke: '#ffffff', 'stroke-width': '2.2' })],
  mail: [rect(3, 5, 18, 14, 2), path('m3 7 9 6 9-6')],
  bell: [path('M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9'), path('M13.73 21a2 2 0 0 1-3.46 0')],
  login: [path('M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4'), path('m10 17 5-5-5-5M15 12H3')],
  logout: [path('M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'), path('m16 17 5-5-5-5M21 12H9')],
  'chevron-left': [path(chevronLeft)],
  'chevron-right': [path('m9 18 6-6-6-6')],
  award: [circle(12, 9, 6), path('m8.2 14.3-1.7 7L12 18.6l5.5 2.7-1.7-7')],
  bug: [
    path('m8 2 1.88 1.88M14.12 3.88 16 2'),
    path('M9 7.13v-1a3.003 3.003 0 1 1 6 0v1'),
    path('M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6Z'),
    path('M12 20v-9'),
    path('M6.53 9C4.6 8.8 3 7.1 3 5'),
    path('M6 13H2'),
    path('M3 21c0-2.1 1.7-3.9 3.8-4'),
    path('M20.97 5c0 2.1-1.6 3.8-3.5 4'),
    path('M22 13h-4'),
    path('M17.2 17c2.1.1 3.8 1.9 3.8 4'),
  ],
  more: [dot(5, 12, 1.7), dot(12, 12, 1.7), dot(19, 12, 1.7)],
  settings: [
    circle(12, 12, 3),
    path('M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.84 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z'),
  ],
  sparkles: [
    path('M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z'),
    path('M5 18l.8 2.2L8 21l-2.2.8L5 24l-.8-2.2L2 21l2.2-.8L5 18Z', { transform: 'translate(0 -2)' }),
    path('M19 2l.7 1.8L21.5 4.5l-1.8.7L19 7l-.7-1.8-1.8-.7 1.8-.7L19 2Z'),
  ],
  upload: [path('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'), path('M17 8l-5-5-5 5'), path('M12 3v12')],
  download: [path('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'), path('M7 10l5 5 5-5'), path('M12 15V3')],
  trophy: [
    path('M6 9H4.5a2.5 2.5 0 0 1 0-5H6'),
    path('M18 9h1.5a2.5 2.5 0 0 0 0-5H18'),
    path('M4 22h16'),
    path('M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22'),
    path('M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22'),
    path('M18 2H6v7a6 6 0 0 0 12 0V2Z'),
  ],
  copy: [rect(9, 9, 13, 13, 2), path('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1')],
  'arrow-right': [path('M5 12h14'), path('m12 5 7 7-7 7')],
  'arrow-up': [path('M12 19V5'), path('m5 12 7-7 7 7')],
  gamepad: [rect(2, 6, 20, 12, 4), path('M6 12h4M8 10v4'), dot(15.5, 11, 1), dot(17.5, 13, 1)],
};

export type IconName = keyof typeof icons;

const IconSvg: FunctionalComponent<{ name: IconName; size?: number }> = ({ name, size = 18 }) => {
  const shapes = typeof name === 'string' && icons[name];
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', class: 'shrink-0',
  }, Array.isArray(shapes) ? shapes.map(([tag, attrs]) => h(tag, attrs)) : [createCommentVNode('')]);
};
IconSvg.props = ['name', 'size'];

export default IconSvg;
</script>
