import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { parsePanel } from '../../../src/workstation/terminal/claude-picker.js';
import { activeRows, plainRow, ScreenShadow, type HeadlessCtor } from '../../../src/workstation/terminal/screen-shadow.js';

const sizes = ['80x30', '180x49', '197x63'];
const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const headless = process.env.STATION_CAPTURE_HEADLESS;
const capture = (size: string, file: string) =>
  new URL(`../../../../../.h2a/claude-captures/long-${size}/${file}`, import.meta.url);

it.skipIf(!headless).each(sizes)('replays all long Claude shadow marks at %s', async size => {
  const { Terminal } = createRequire(import.meta.url)(headless!) as { Terminal: HeadlessCtor };
  const [cols, rows] = size.split('x').map(Number);
  const shadow = new ScreenShadow(Terminal, cols!, rows!);
  try {
    const raw = readFileSync(capture(size, 'raw.log'));
    const list = readFileSync(capture(size, 'marks.tsv'), 'utf8').trim().split('\n');
    expect(list).toHaveLength(35);
    let from = 0;
    for (const [i, mark] of list.entries()) {
      const [, name, offset] = mark.split('\t');
      const end = Number(offset);
      shadow.feed(i + 1, raw.subarray(from, end).toString('utf8'));
      from = end;
      const frame = await shadow.snapshot();
      const panel = parsePanel(frame);
      const stop = levels.indexOf(name!.split('-').at(-1)!);
      expect.soft(frame.alternate, name).toBeUndefined();
      if (name!.startsWith('slider-')) {
        expect.soft(panel, name).toMatchObject({ kind: 'effort', focus: stop });
      } else if (name!.startsWith('list-') || name === 'confirm-back') {
        expect.soft(panel, name).toMatchObject({ kind: 'model', currentModel: 'Sonnet 5.6' });
      } else if (name === 'confirm') {
        expect.soft(panel, name).toEqual({ kind: 'confirm', target: 'Fable 5.2' });
      } else {
        const text = name!.startsWith('one-del-') ? '/mode' : name!.startsWith('pasted-') ? '/model' : '';
        expect.soft(panel, name).toEqual({ kind: 'composer', text });
      }
      if (name === 'model-set') expect(activeRows(frame).map(plainRow).join('\n')).toContain('Fable 5.2');
    }
  } finally {
    shadow.dispose();
  }
}, 10_000);
