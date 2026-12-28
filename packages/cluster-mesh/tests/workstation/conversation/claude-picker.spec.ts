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
  const max = captured('effort-max-different-keys');
  expect(parsePanel(max)).toMatchObject({ kind: 'effort', focus: 4 });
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

