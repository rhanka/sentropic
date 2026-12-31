import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  EXCHANGE_LIMITS, ExchangeError, makeShareable, mergeExchange, planImport, readExchange, writeExchange,
  type DocumentView, type ExchangeFile,
} from '../src/exchange/index.js';

const fixture = (name: string) => readFileSync(new URL('./fixtures/exchange/' + name + '.yaml', import.meta.url), 'utf8');
const body = (source: string) => source.split('\n').filter(line => !line.startsWith('#')).join('\n');
const full = () => readExchange(fixture('full'));

describe('exchange YAML', () => {
  it('locates a missing top-level field at the output declaration', () => {
    const source = fixture('full').replace('output: full', 'output: shareable');
    const line = source.split('\n').indexOf('output: shareable') + 1;
    expect(() => readExchange(source)).toThrow(expect.objectContaining({ code: 'invalid', line }));
  });

  it('accepts the largest safe removal count and refuses larger counts', () => {
    const file: ExchangeFile = { ...full(), output: 'shareable', removed: Number.MAX_SAFE_INTEGER };
    const wire = writeExchange(file);
    expect(readExchange(wire).removed).toBe(Number.MAX_SAFE_INTEGER);
    for (const count of ['9007199254740992', '9007199254740993', '9'.repeat(200)]) {
      expect(() => readExchange(wire.replace(String(file.removed), count)))
        .toThrow(expect.objectContaining({ code: 'invalid', line: 4 }));
    }
    expect(() => writeExchange({ ...file, removed: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('rejects an overlong removal count before numeric conversion', () => {
    const count = '9'.repeat(200);
    const source = fixture('full').replace('output: full', 'output: shareable\nremoved: ' + count);
    const convert = vi.fn();
    vi.stubGlobal('Number', new Proxy(Number, {
      apply(target, receiver, args) {
        if (args[0] === count) convert(count);
        return Reflect.apply(target, receiver, args);
      },
    }));
    try {
      expect(() => readExchange(source)).toThrow(expect.objectContaining({ code: 'invalid', path: 'removed' }));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(convert).not.toHaveBeenCalled();
  });

  it.each([
    { values: { also: ['gdn-y36104', 'gdn-y36104'] }, code: 'duplicate', path: 'also[1]',
      replacement: '      also:\n        - "gdn-y36104"\n        - "gdn-y36104"\n      quote: "Team one"' },
    { values: { quote: '🌱'.repeat(201) }, code: 'invalid', path: 'quote',
      replacement: '      quote: "' + '🌱'.repeat(201) + '"' },
  ])('checks block place $path on both sides', ({ values, code, path, replacement }) => {
    const updated = fixture('full').replace('      quote: "Team one"', replacement);
    const file = full();
    Object.assign(file.threads!.find(thread => thread.place.kind === 'block')!.place, values);
    for (const operation of [() => readExchange(updated), () => writeExchange(file)])
      expect(operation).toThrow(expect.objectContaining({ code, path: 'threads[1].place.' + path }));
  });
  it.each(['full', 'choice-1-every-form', 'text-only'])('round trips the %s example', name => {
    const source = fixture(name);
    const wire = writeExchange(readExchange(new TextEncoder().encode('\ufeff' + source.replaceAll('\n', '\r\n'))));
    expect(body(wire)).toBe(body(source));
  });

  it('reports the path on both sides and the input line when reading', () => {
    const input = fixture('full').replace('name: "Mina"', 'name: "\\u202eAda"');
    expect(() => readExchange(input)).toThrow(expect.objectContaining({
      code: 'invalid', path: 'threads[0].messages[0].name', line: 24,
    }));
    const file = full();
    const message = file.threads![0].messages![0];
    Object.assign(message, { name: '\u202eAda' });
    expect(() => writeExchange(file)).toThrow(expect.objectContaining({
      code: 'invalid', path: 'threads[0].messages[0].name',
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
    expect(() => writeExchange(file)).toThrow(expect.objectContaining({ path: 'document.title' }));
  });
});

describe('exchange operations', () => {
  it('rejects invalid records in either merge operand', () => {
    const good = full();
    const bad = full();
    const { messages: _messages, ...thread } = bad.threads![0];
    bad.threads!.push(thread);
    for (const [left, right] of [[good, bad], [bad, good]]) {
      expect(() => mergeExchange(left, right)).toThrow(expect.objectContaining({ code: 'duplicate' }));
    }
    Object.assign(good.threads![0].messages![0], { edited: undefined });
    expect(() => mergeExchange(good, full())).toThrow(ExchangeError);
  });
  it('shows the winning answer and the entire alternative body', () => {
    const left = readExchange(fixture('merge-6-changed-answer-a'));
    const right = readExchange(fixture('merge-6-changed-answer-b'));
    const plan = planImport(right, left, 'c1a17edf-7e4d-4a5e-9b0c-5d8f0f3f6a01', null);
    expect(plan.different).toEqual([{
      id: left.threads![0].messages![0].id, kind: 'message',
      kept: 'No', other: 'Yes, from April to September\n\nSaturdays are enough in winter.',
    }]);
  });

  it('identifies the original text and quote for each kind of same-id difference', () => {
    const left = readExchange(fixture('merge-5-same-id-a'));
    const right = readExchange(fixture('merge-5-same-id-b'));
    expect(planImport(left, right, '', null).different).toEqual([
      { id: left.threads![0].messages![0].id, kind: 'message',
        kept: 'The lid of the bin is fine.', other: 'The lid of the bin is broken.' },
      { id: left.threads![1].id, kind: 'thread', kept: 'Bring seeds in paper bags, with the year written on them.',
        other: 'Tools go back in the shed before dusk.' },
    ]);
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
