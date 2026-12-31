import { readFileSync } from "node:fs";
import type { ScreenFrame } from "../../../src/workstation/terminal/screen-shadow.js";
import { describe, expect, it } from 'vitest';
import { parsePanel } from '../../../src/workstation/terminal/claude-picker.js';
import { captured, long80, sizedSubscription, subscription } from "./fixtures/claude-picker.js";

describe('Claude picker screens', () => {
  it('recognizes the composer, both completions and adjacent focus', () => {
    expect(parsePanel(captured('after-reply'))).toEqual({ kind: 'composer', text: '' });
    expect(parsePanel(captured('model-pasted'))).toEqual({ kind: 'composer', text: '/model' });
    expect(parsePanel(captured('effort-pasted'))).toEqual({ kind: 'composer', text: '/effort' });
    expect(parsePanel(captured('model-list'))).toMatchObject({ kind: 'model', current: 3, focus: 3 });
    expect(parsePanel(captured('model-list-up'))).toMatchObject({ kind: 'model', current: 3, focus: 2 });
    expect(parsePanel(captured('effort-slider'))).toMatchObject({ kind: 'effort', focus: 1 });
    expect(parsePanel(captured('effort-right'))).toMatchObject({ kind: 'effort', focus: 2 });
    expect(parsePanel(captured('effort-left'))).toMatchObject({ kind: 'effort', focus: 1 });
    expect(parsePanel(captured('effort-haiku'))).toMatchObject({ kind: 'effort', focus: 2 });
    expect(parsePanel(captured('confirm'))).toEqual({ kind: 'confirm', target: 'Fable 5.2' });
  });

  it('rejects missing styles, partial redraws, changed legends and wrapped labels', () => {
    const frame = captured('model-list');
    const edit = (y: number, fn: (row: string) => string) =>
      ({...frame, alternate: frame.alternate!.map((row, i) => i === y ? fn(row) : row)});
    expect(parsePanel({ ...frame, tail: '\x1b[' })).toBeNull();
    expect(parsePanel(edit(39, row => row.replace('❯', ' ')))).toBeNull();
    expect(parsePanel(edit(39, row => row.replace('✔', ' ')))).toBeNull();
    expect(parsePanel(edit(38, () => captured('model-list-up').alternate![38]))).toBeNull();
    expect(parsePanel(edit(44, row => row.slice(0, -1)))).toBeNull();
    expect(parsePanel(edit(44, row => row.replace('esc to cancel', 'échap pour annuler')))).toBeNull();
    expect(parsePanel({ ...frame, alternateWrapped: Array.from({length: 45}, (_, y) => y === 38) })).toBeNull();
    expect(parsePanel({ ...frame, alternate: [...frame.alternate!.slice(1), '\x1b[K'] })).toBeNull();
  });
});

it('recognizes measured slider stops and the session-only Max legend', () => {
  expect(parsePanel(captured('effort-low'))).toMatchObject({ kind: 'effort', focus: 0 });
  expect(parsePanel(captured('effort-xhigh'))).toMatchObject({ kind: 'effort', focus: 3 });
  const xHigh = captured('effort-xhigh');
  const xHighAnimation = xHigh.alternate!.map(row => row.replace(/\x1b\[0;1;38;5;\d+m(?:x(?:\x1b\[0;1;38;5;\d+m)?)?high/,
    '\x1b[0;1;38;5;147mx\x1b[0;1;38;5;189mh\x1b[0;1;38;5;147migh'));
  expect(xHighAnimation).not.toEqual(xHigh.alternate);
  expect(parsePanel({ ...xHigh, alternate: xHighAnimation })).toMatchObject({ kind: 'effort', focus: 3 });
  const max = captured('effort-max-different-keys');
  expect(parsePanel(max)).toMatchObject({ kind: 'effort', focus: 4 });
  const unknownColor = max.alternate!.map(row => row.includes('tab to toggle')
    ? row.replace(/\x1b\[0;1;38;5;\d+m/, '\x1b[0;1;38;5;16m') : row);
  expect(parsePanel({ ...max, alternate: unknownColor })).toBeNull();
  const empty = captured('effort-cancelled');
  const alternate = empty.alternate!.map((row, index) => index === 42 ? '❯ \x1b[0;7m \x1b[0m       \x1b[K' : row);
  expect(parsePanel({ ...empty, alternate })).toEqual({ kind: 'composer', text: '' });
  expect(parsePanel({ ...empty, alternate, cursor: { x: 9, y: 42 } })).toBeNull();
  const padded = alternate.map((row, index) => index === 42 ? row.replace('       ', '            ') : row);
  expect(parsePanel({ ...empty, alternate: padded })).toEqual({ kind: 'composer', text: '' });
  expect(parsePanel({ ...max, alternate: max.alternate!.map(row =>
    row.replace('enter to use this session only', 'enter to save')) })).toBeNull();
  expect(parsePanel({ ...max, alternate: max.alternate!.map(row =>
    row.replace('May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.',
      'A different warning')) })).toBeNull();
  const xhigh = captured('effort-xhigh');
  const wrongStop = [...max.alternate!];
  wrongStop.splice(39, 2, ...xhigh.alternate!.slice(40, 42));
  expect(parsePanel({ ...max, alternate: wrongStop })).toBeNull();
});

it('admits neither a native permission nor a question as an owned panel', () => {
  expect(parsePanel(captured('permission'))).toBeNull();
  expect(parsePanel(captured('question'))).toBeNull();
  expect(parsePanel(captured('partial-paste'))).toEqual({ kind: 'composer', text: '/mod' });
});

it('reads the enabled variants when Claude omits models under a policy restriction', () => {
  expect(parsePanel(captured('model-restricted'))).toEqual({
    kind: 'model', names: [null, 'Sonnet 5.6', 'Haiku 5.5'], currentModel: 'Sonnet 5.6', current: 1, focus: 1,
  });
});

function editSubscription(name: Parameters<typeof subscription>[0], row: number, edit: (line: string) => string) {
  const frame = subscription(name);
  return { ...frame, normal: frame.normal.map((line, i) => i === row ? edit(line) : line) };
}

it('recognizes the subscription list, independent of border, prices and descriptions', () => {
  const expected = { kind: 'model', current: 1, currentModel: 'Opus 5.6', focus: 1,
    names: [null, 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5', null] };
  expect(parsePanel(subscription('model-list'))).toEqual(expected);
  expect(parsePanel(editSubscription('model-list', 16, row => row.replace('For your toughest challenges', 'Rewritten · $6 per Mtok')))).toEqual(expected);
  expect(parsePanel(editSubscription('model-list', 17, row => row.replace('Sonnet 5.6', 'Sonnet 5.60'))))
    .toEqual({ ...expected, names: [null, 'Opus 5.6', 'Fable 5.2', null, 'Haiku 5.5', null] });
  expect(parsePanel(editSubscription('model-list', 17, row => row.replace('Sonnet 5.6', '\x1b[0;2mSonnet 5.6\x1b[0m'))))
    .toEqual({ ...expected, names: [null, 'Opus 5.6', 'Fable 5.2', null, 'Haiku 5.5', null] });
});

it('reports the named default as current while retaining its non-target row', () => {
  const frame = subscription('model-list');
  const normal = [...frame.normal];
  normal[14] = normal[14]!.replace('Default (recommended)', '\x1b[0;38;5;114mDefault (recommended) ✔\x1b[0m');
  normal[15] = normal[15]!.replace('\x1b[0;38;5;114mOpus 5.6 ✔', '\x1b[0;38;5;153mOpus 5.6');
  expect(parsePanel({ ...frame, normal })).toMatchObject({ kind: 'model', current: 0, currentModel: 'Opus 5.6', focus: 1,
    names: [null, 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5', null] });
});

it('fails closed on duplicate marks, missing focus style and a changed session-only legend', () => {
  expect(parsePanel(editSubscription('model-list', 16, row => row.replace('Fable 5.2', '\x1b[0;38;5;114mFable 5.2 ✔\x1b[0m')))).toBeNull();
  expect(parsePanel(editSubscription('model-list', 15, row => row.replace('\x1b[0;38;5;153m❯', '❯')))).toBeNull();
  expect(parsePanel(editSubscription('model-list', 23, row => row.replace('s to use this session only', 'enter to apply')))).toBeNull();
  expect(parsePanel(editSubscription('model-list', 16, row => row.replace('toughest challenges', 'tough…')))).toBeNull();
});

it('recognizes subscription completions and the slider in the normal buffer', () => {
  expect(parsePanel(subscription('model-pasted'))).toEqual({ kind: 'composer', text: '/model' });
  expect(parsePanel(subscription('effort-pasted'))).toEqual({ kind: 'composer', text: '/effort' });
  expect(parsePanel(subscription('effort-slider'))).toMatchObject({ kind: 'effort', focus: 1 });
  expect(parsePanel(subscription('model-kept'))).toEqual({ kind: 'composer', text: '' });
  expect(parsePanel(subscription('effort-cancelled'))).toEqual({ kind: 'composer', text: '' });
});

it('requires both dim style and the start cursor to treat a suggestion as empty', () => {
  const frame = subscription('empty');
  expect(parsePanel(frame)).toEqual({ kind: 'composer', text: '' });
  expect(parsePanel({ ...frame, cursor: { ...frame.cursor, x: 10 } })).toBeNull();
  expect(parsePanel(editSubscription('empty', 9, row => row.replace('\x1b[0;2m', '')))).toBeNull();
});

it.each(['80x30', '180x49', '197x63'] as const)('reads the complete subscription capture at %s', size => {
  const frame = (name: Parameters<typeof sizedSubscription>[1]) => sizedSubscription(size, name);
  for (const name of ['empty', 'model-kept', 'effort-cancelled'] as const) {
    expect(parsePanel(frame(name)), name).toEqual({ kind: 'composer', text: '' });
  }
  expect(parsePanel(frame('model-pasted'))).toEqual({ kind: 'composer', text: '/model' });
  expect(parsePanel(frame('effort-pasted'))).toEqual({ kind: 'composer', text: '/effort' });
  expect(parsePanel(frame('model-list'))).toEqual({ kind: 'model', current: 1, currentModel: 'Opus 5.6', focus: 1,
    names: [null, 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5', ...(size === '180x49' ? [] : [null])] });
  expect(parsePanel(frame('effort-slider'))).toMatchObject({ kind: 'effort', focus: 1, ultracodeOff: true });
  expect(parsePanel(frame('effort-right'))).toMatchObject({ kind: 'effort', focus: 2, ultracodeOff: true });
});

it.each(['80x30', '180x49', '197x63'] as const)('accepts either model row format at %s', size => {
  const destination = sizedSubscription(size, 'model-list');
  const source = sizedSubscription(size === '180x49' ? '80x30' : '180x49', 'model-list');
  const first = source.normal.findIndex(row => row.includes('Select model'));
  const last = source.normal.findIndex(row => row.includes('to navigate'));
  const normal = Array<string>(destination.rows).fill('\x1b[K');
  const start = 1;
  normal[0] = '─'.repeat(destination.cols);
  normal.splice(start, last - first + 1, ...source.normal.slice(first, last + 1));
  const frame = { ...destination, normal, cursor: { x: 2, y: start + source.cursor.y - first } };
  expect(parsePanel(frame)).toMatchObject({ kind: 'model', currentModel: 'Opus 5.6', focus: 1 });
  const height = last - first + 2;
  expect(parsePanel({ ...frame, rows: height, normal: normal.slice(0, height) })).toMatchObject({ kind: 'model' });
  expect(parsePanel({ ...frame, rows: height - 1, normal: normal.slice(0, height - 1) })).toBeNull();
});

it('finds the panel and an empty composer below a long normal-buffer conversation', () => {
  for (const [name, kind] of [['empty', 'composer'], ['model-list', 'model']] as const) {
    const frame = sizedSubscription('180x49', name);
    const start = frame.normal.findIndex(row => row !== '\x1b[K');
    const end = frame.normal.map(row => row !== '\x1b[K').lastIndexOf(true);
    const block = frame.normal.slice(start, end + 1);
    const before = frame.rows - block.length;
    const history = Array.from({ length: before }, (_, index) => `Historical reply ${index}\x1b[K`);
    expect(parsePanel({ ...frame, normal: [...history, ...block],
      cursor: { ...frame.cursor, y: frame.cursor.y + before - start },
      normalWrapped: history.map((_, index) => index % 2 !== 0) })).toMatchObject({ kind });
  }
});

it('rejects a cut, wrapped, or misaligned effort panel', () => {
  const frame = sizedSubscription('197x63', 'effort-slider');
  const edit = (pattern: RegExp, value: string) => ({ ...frame, normal: frame.normal.map(row => row.replace(pattern, value)) });
  expect(parsePanel(edit(/esc to cancel/, 'esc to can'))).toBeNull();
  expect(parsePanel(edit(/─(\x1b\[0;1m▲\x1b\[0;38;5;248m)/, '$1─'))).toBeNull();
  expect(parsePanel(edit(/low     /, 'low      '))).toBeNull();
  const ruler = frame.normal.findIndex(row => row.includes('Ultracode'));
  expect(parsePanel({ ...frame, normalWrapped: Array.from({ length: frame.rows }, (_, i) => i === ruler) })).toBeNull();
  expect(parsePanel({ ...sizedSubscription('80x30', 'empty'), cols: 79 })).toBeNull();
});

it('recognizes the empty editor across permission modes and without a status footer', () => {
  const frame = sizedSubscription('180x49', 'empty');
  for (const footer of ['  ? for shortcuts', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '']) {
    const normal = frame.normal.map((row, i) => i === frame.cursor.y + 2 ? footer + '\x1b[K' : row);
    expect(parsePanel({ ...frame, normal })).toEqual({ kind: 'composer', text: '' });
  }
});


it('accepts full-width and multiline status footers while blocking panel content', () => {
  const frame = sizedSubscription('180x49', 'empty');
  const withFooter = (...lines: string[]) => {
    const normal = [...frame.normal];
    normal.splice(frame.cursor.y + 2, lines.length, ...lines);
    return { ...frame, normal };
  };
  const full = '  ' + 'x'.repeat(frame.cols - 2);
  expect(parsePanel(withFooter(full, '  Remote Control active\x1b[K', '  host status\x1b[K')))
    .toEqual({ kind: 'composer', text: '' });
  for (const footer of ['  ❯ /model Switch model\x1b[K', '  Switch model?\x1b[K',
    '  1. Yes\x1b[K', '  ╭─ Unknown panel\x1b[K']) {
    expect(parsePanel(withFooter('  Remote Control active\x1b[K', footer))).toBeNull();
  }
});


it('recognizes the wrapped Max panels, partial completion and confirmation from an 80-column capture', () => {
  expect(parsePanel(long80('one-del-low'))).toEqual({ kind: 'composer', text: '/mode' });
  expect(parsePanel(long80('list-max'))).toMatchObject({ kind: 'model', current: 3, focus: 3, currentModel: 'Sonnet 5.6' });
  expect(parsePanel(long80('slider-max'))).toMatchObject({ kind: 'effort', focus: 4 });
  const slider = long80('slider-max');
  const clamped = { ...slider, rows: slider.cursor.y, normal: slider.normal.slice(0, slider.cursor.y),
    cursor: { x: 0, y: slider.cursor.y - 1 } };
  expect(parsePanel(clamped)).toMatchObject({ kind: 'effort', focus: 4 });
  const confirm = long80('confirm');
  expect(parsePanel(confirm)).toEqual({ kind: 'confirm', target: 'Fable 5.2' });
  const mismatched = { ...confirm, normal: confirm.normal.map(row => row.replace('Yes, switch to Fable 5.2', 'Yes, switch to Sonnet 5.6')) };
  expect(parsePanel(mismatched)).toBeNull();
});

it('recognizes custom slash names and wrapped descriptions after Delete', () => {
  const frame = long80('one-del-low');
  const y = frame.cursor.y;
  const normal = [...frame.normal];
  normal[y] = '❯ /\x1b[K';
  normal[y + 2] = '  \x1b[0;38;5;153m❯ /h2a:Model_42\x1b[0m  Fixture\x1b[K';
  normal[y + 3] = '    /h2a:rc  Other fixture\x1b[K';
  normal[y + 4] = '             \x1b[0;38;5;248m1. Wrapped description\x1b[0m\x1b[K';
  normal.fill('\x1b[K', y + 5);
  const prefix = { ...frame, normal, cursor: { x: 3, y } };
  expect(parsePanel(prefix)).toEqual({ kind: 'composer', text: '/' });
  const card = [...normal];
  card[y + 4] = '    1. Yes\x1b[K';
  expect(parsePanel({ ...prefix, normal: card })).toBeNull();
});

it('allows an OSC 8 link in the status footer below the composer or completions', () => {
  for (const name of ['empty', 'model-pasted'] as const) {
    const frame = sizedSubscription('180x49', name);
    const end = frame.normal.map(row => row !== '\x1b[K').lastIndexOf(true);
    const hyperlink = '  Remote Control \x1b]8;;https://example.invalid/session\x1b\\open session\x1b]8;;\x1b\\\x1b[K';
    const normal = [...frame.normal];
    normal[end + 1] = hyperlink;
    expect(parsePanel({ ...frame, normal })).toEqual({ kind: 'composer', text: name === 'empty' ? '' : '/model' });
    normal[end + 2] = '  ╭─ Unknown panel\x1b[K';
    expect(parsePanel({ ...frame, normal })).toBeNull();
  }
});

it('replays the measured truecolor panels and custom completion cleanup at every size', () => {
  const frames: Record<string, ScreenFrame> = JSON.parse(
    readFileSync(new URL('./fixtures/claude-truecolor.json', import.meta.url), 'utf8'));
  for (const [name, frame] of Object.entries(frames)) {
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    const level = name.split('-')[1]!;
    if (name.endsWith('-focused')) {
      expect.soft(parsePanel(frame), name).toMatchObject({ kind: 'effort', focus: levels.indexOf(level) });
    } else if (name.endsWith('-confirm')) {
      expect.soft(parsePanel(frame), name).toEqual({ kind: 'confirm', target: 'Opus 5.6' });
    } else if (name.endsWith('-model-open')) {
      expect.soft(parsePanel(frame), name).toMatchObject({ kind: 'model', currentModel: 'Sonnet 5.6' });
    } else {
      const text = name.endsWith('-typed') ? '/model' : name.endsWith('-del-5') ? '/mode' : name.endsWith('-del-1') ? '/' : '';
      expect.soft(parsePanel(frame), name).toEqual({ kind: 'composer', text });
    }
  }
  const frame = frames['180x49-high-focused']!;
  for (const pen of ['38;5;153', '38;2;177;185;248']) {
    const normal = frame.normal.map(row => row.replace('38;2;177;185;249mhigh', pen + 'mhigh'));
    expect(parsePanel({ ...frame, normal })).toBeNull();
  }
});
