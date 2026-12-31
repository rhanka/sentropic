import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EXCHANGE_LIMITS, ExchangeError, makeShareable, mergeExchange, planImport, readExchange, writeExchange,
  type DocumentView, type ExchangeFile,
} from '../src/exchange/index.js';

const fixture = (name: string) => readFileSync(new URL('./fixtures/exchange/' + name + '.yaml', import.meta.url), 'utf8');
const body = (source: string) => source.split('\n').filter(line => !line.startsWith('#')).join('\n');
const full = () => readExchange(fixture('full'));

describe('exchange YAML', () => {
  it.each(['full', 'choice-1-every-form'])('round trips the %s example', name => {
    const source = fixture(name);
    const wire = writeExchange(readExchange(new TextEncoder().encode('\ufeff' + source.replaceAll('\n', '\r\n'))));
    expect(body(wire)).toBe(body(source));
  });

  it('reports the path on both sides and the input line when reading', () => {
    const input = fixture('full').replace('name: "Mina"', 'name: "\\u202eAda"');
    expect(() => readExchange(input)).toThrow(expect.objectContaining({
      code: 'invalid', field: 'threads[0].messages[0].name', line: 24,
    }));
    const file = full();
    const message = file.threads![0].messages![0];
    Object.assign(message, { name: '\u202eAda' });
    expect(() => writeExchange(file)).toThrow(expect.objectContaining({
      code: 'invalid', field: 'threads[0].messages[0].name',
    }));
  });

  it('enforces grammar, IDs, cardinality and strict UTF-8', () => {
    const source = fixture('full');
    for (const [input, code] of [
      [source.replace('output: full', 'output: full\noutput: full'), 'duplicate'],
      [source.replace('output: full', 'output: full\nowner: "Reader"'), 'unknown-field'],
      [source.replace('comments-exchange/1', 'comments-exchange/2'), 'unknown-version'],
      [source.replace('output: full', 'output: [full]'), 'not-allowed'],
      [source.replace('09520115-5829-416c-b5a6-1d78466afc7d', '943037cd-5c83-4ae7-a7a3-81c4a9134b9c'), 'duplicate'],
    ]) expect(() => readExchange(input)).toThrow(expect.objectContaining({ code }));
    expect(() => readExchange(new Uint8Array([0xc3, 0x28]))).toThrow(ExchangeError);
    expect(() => readExchange(new Uint8Array(EXCHANGE_LIMITS.bytes + 1)))
      .toThrow(expect.objectContaining({ code: 'too-large' }));
  });

  it('counts Unicode code points and escapes text destined for an embed', () => {
    const file = full();
    file.document.title = '🌱'.repeat(300);
    Object.assign(file.threads![0].messages![0], { text: 'Compare <leaves> & \u202eseeds' });
    const wire = writeExchange(file);
    expect(wire).toContain('\\u003cleaves\\u003e \\u0026 \\u202e');
    expect(readExchange(wire)).toEqual(file);
    file.document.title += '🌱';
    expect(() => writeExchange(file)).toThrow(expect.objectContaining({ field: 'document.title' }));
  });
});

describe('exchange operations', () => {
  it('merges both orders and repeated files to the expected answer', () => {
    const left = readExchange(fixture('merge-6-changed-answer-a'));
    const right = readExchange(fixture('merge-6-changed-answer-b'));
    const expected = body(fixture('merge-6-changed-answer-result'));
    for (const [first, second] of [[left, right], [right, left]]) {
      const merged = mergeExchange(first, second);
      expect(body(writeExchange(merged))).toBe(expected);
      expect(body(writeExchange(mergeExchange(merged, first)))).toBe(expected);
    }
    const plan = planImport(right, left, 'c1a17edf-7e4d-4a5e-9b0c-5d8f0f3f6a01', null);
    expect(plan.different).toHaveLength(1);
    expect(plan.different[0].kept).not.toBe(plan.different[0].other);
  });

  it('keeps the deletion mark even if the live revision is newer', () => {
    const file = full();
    const first = file.threads![0];
    const id = first.messages![0].id;
    const deletion: ExchangeFile = { ...file, threads: [{ ...first, messages: [{ id, deleted: true }] }] };
    expect(mergeExchange(file, deletion).threads![0].messages).toContainEqual({ id, deleted: true });
  });

  it('filters a whole thread when its quote or a chosen option differs', () => {
    const file = readExchange(fixture('choice-1-every-form'));
    const view: DocumentView = {
      id: file.document.id, version: '2', title: 'Garden notebook', mark: null,
      passage: () => ({ part: 'question', label: 'New label', mark: 'open', words: 'A changed question' }),
    };
    const result = makeShareable(file, view);
    expect(result.removed).toBe(file.threads!.length);
    expect(result.threads).toBeUndefined();
    expect(result.document.title).toBe(view.title);
    expect(makeShareable(result, view).removed).toBe(result.removed);
  });
});
