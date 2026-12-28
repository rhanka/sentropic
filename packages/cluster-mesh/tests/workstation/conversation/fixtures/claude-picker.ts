import type { ScreenFrame } from '../../../../src/workstation/terminal/screen-shadow.js';
import longCapture from './claude-long-80x30.json';
import captures from './claude-picker.json';

import subscriptionCaptures from './claude-subscription.json';
import sizedCaptures from './claude-subscription-sizes.json';
export function captured(name: keyof typeof captures): ScreenFrame {
  const { seq, cursor, start, rows } = captures[name];
  return {
    coverage: 'complete', cols: 150, rows: 45, seq, cursor,
    normal: Array(45).fill('\x1b[K'), alternate: [...Array(start).fill('\x1b[K'), ...rows],
    tail: '', modes: '', modesAfter: '', pen: '',
  };
}

export function subscription(name: keyof typeof subscriptionCaptures): ScreenFrame {
  const { cursor, start, rows } = subscriptionCaptures[name];
  const normal = Array<string>(45).fill('\x1b[K');
  normal.splice(start, rows.length, ...rows);
  return { coverage: 'complete', cols: 150, rows: 45, seq: 1, cursor, normal,
    tail: '', modes: '', modesAfter: '', pen: '' };
}

export function sizedSubscription(size: keyof typeof sizedCaptures, name: keyof typeof sizedCaptures['80x30']): ScreenFrame {
  const [cols, rows] = size.split('x').map(Number) as [number, number];
  const sample = sizedCaptures[size][name];
  const normal = Array<string>(rows).fill('\x1b[K');
  normal.splice(sample.start, sample.rows.length, ...sample.rows);
  return { coverage: 'complete', cols, rows, seq: 1, cursor: sample.cursor, normal,
    tail: '', modes: '', modesAfter: '', pen: '' };
}


export function long80(name: keyof typeof longCapture): ScreenFrame {
  const sample = longCapture[name];
  const normal = [...sample.rows, ...Array<string>(30 - sample.rows.length).fill('\x1b[K')];
  return { ...sizedSubscription('80x30', 'empty'), normal, cursor: sample.cursor };
}
