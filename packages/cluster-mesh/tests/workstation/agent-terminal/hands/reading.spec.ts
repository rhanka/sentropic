// SPDX-License-Identifier: Apache-2.0
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { createListHand, createReadHand, createSearchHand, type ReadLedger } from '../../../../src/workstation/agent-terminal/hands/reading.js';
import { clip, cleanOutput, makeVisible, maskText } from '../../../../src/workstation/agent-terminal/hands/text.js';
import { MEMORY, call, cleanScratch, never, scratch, yes } from './scratch.js';

afterEach(cleanScratch);

const KEY = `AKIA${'A1B2C3D4E5F6G7H8'}`;
const PEM = ['-----BEGIN', 'PRIVATE KEY-----'].join(' '), PEM_END = ['-----END', 'PRIVATE KEY-----'].join(' ');

const hands = (files: Record<string, string>) => {
  const { root, home } = scratch(files, MEMORY), folder = openFolder(root, home), ledger: ReadLedger = new Map();
  return { root, ledger, list: createListHand(folder), read: createReadHand(folder, ledger), search: createSearchHand(folder) };
};

describe('stp hands: text shown to the model and to the owner', () => {
  it('writes hidden control and direction characters', () => {
    expect(makeVisible('a\u202eb\u200bc\u001b[2Jd\u0007\ue0001')).toBe('a<U+202E>b<U+200B>c<U+001B>[2Jd<U+0007>\ue0001');
    expect(makeVisible('\u{e0041}\ufeff\r')).toBe('<U+E0041><U+FEFF><U+000D>');
    expect(makeVisible('é\tà\n漢 👍')).toBe('é\tà\n漢 👍');
    expect(cleanOutput('\u001b[31mred\u001b[0m\r\n10%\r20%\u001b]0;title\u0007')).toBe('red\n10%\n20%<U+001B>]0;title<U+0007>');
  });

  it('masks secret forms, the body of a private key included', () => {
    expect(maskText(`x ${KEY} y`)).toBe('x [masked] y');
    expect(maskText(`a\n${PEM}\nMIIabc+/=\nMIIdef\n${PEM_END}\nafter`)).toBe('a\n[masked]\n\n\n\nafter');
    expect(maskText(`${PEM}\nMIIabc`)).toBe('[masked]\n');
    expect(maskText(`check('${PEM}'); next(line)`)).toContain('); next(line)');
    expect(maskText('{"client_secret": "0123456789abcdef"}')).toBe('{"client_secret": "[masked]"}');
    expect(maskText('postgres://user:a-long-password@host/db')).toBe('postgres://user:[masked]@host/db');
  });

  it('keeps the start and the end of a long text within its size', () => {
    const cut = clip(`start ${'é'.repeat(5000)} end`, 1000);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(1000);
    expect(cut.text).toMatch(/^start .* end$/s);
    expect(cut.text).not.toContain('\ufffd');
  });
});

describe('stp hands: list, read and search', () => {
  it('lists a folder and names secret files without opening them', async () => {
    const { list } = hands({ '.env': 'A=1', 'src/a.ts': '', 'src/b.spec.ts': '', 'node_modules/x/a.ts': '', '.git/config': '' });
    expect((await call(list, {})).text).toBe('.env (secret: not readable)\nnode_modules/\nsrc/');
    expect((await call(list, { files: '**/*.ts' })).text).toBe('src/a.ts\nsrc/b.spec.ts\nNot entered: node_modules. Give one as `path` to enter it.');
    expect((await call(list, { files: '*.spec.{ts,js}' })).text).toContain('src/b.spec.ts');
    expect((await call(list, { path: 'node_modules', files: '*.ts' })).text).toBe('node_modules/x/a.ts');
  });

  it('reads a part of a file with line numbers and remembers its state', async () => {
    const { read, ledger } = hands({ 'a.txt': 'one\ntwo\u202e\nthree\n' });
    expect(await read.preview({ path: 'a.txt', from: 2, lines: 2 })).toMatchObject({ verb: 'read', target: 'a.txt', detail: '2-3', asks: 'nothing' });
    expect(await call(read, { path: 'a.txt', from: 2, lines: 2 })).toEqual({ status: 'ok', text: 'Lines 2-3 of 3.\n2\ttwo<U+202E>\n3\tthree', truncated: false });
    expect(ledger.get('a.txt')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stays under its size and says what was not given', async () => {
    const { read } = hands({ 'big.txt': `${'x'.repeat(100)}\n`.repeat(5000) });
    const done = await call(read, { path: 'big.txt', lines: 5000 });
    expect(Buffer.byteLength(done.text)).toBeLessThanOrEqual(read.resultBytes);
    expect(done.truncated).toBe(true);
    expect(done.text).toMatch(/^Lines 1-\d{3} of 5000\./);
  });

  it('masks secrets in what it reads and finds, and never opens a secret file', async () => {
    const { read, search } = hands({ 'a.txt': `key ${KEY}\nplain\n`, '.env': 'plain=1', 'long.txt': `${'x'.repeat(1990)} ${KEY}`, 'k/server.key': 'plain' });
    expect((await call(read, { path: 'a.txt' })).text).toContain('1\tkey [masked]');
    expect((await call(read, { path: '.env' })).text).toContain('secret file');
    expect((await call(read, { path: 'long.txt' })).text).not.toContain('AKIA'); // a line cut inside a secret
    expect((await call(search, { text: 'plain' })).text).toBe('1 lines in 1 files.\na.txt:2: plain');
    expect((await call(search, { text: KEY.slice(0, 8) })).text).toBe('No match.');
    expect((await call(search, { text: 'plain', path: '.env' })).text).toContain('secret file');
  });

  it('searches with a pattern, a file filter and any case', async () => {
    const { search } = hands({ 'a.ts': 'Alpha\nbeta', 'b.md': 'alpha', 'c/d.ts': 'a.pha' });
    expect((await call(search, { text: '^a.pha$', regex: true, ignore_case: true, files: '*.ts' })).text).toBe('2 lines in 2 files.\na.ts:1: Alpha\nc/d.ts:1: a.pha');
    expect((await call(search, { text: 'a.pha' })).text).toBe('1 lines in 1 files.\nc/d.ts:1: a.pha');
    expect((await search.preview({ text: '(', regex: true })).refusal).toContain('not a valid');
  });

  it('stops a pattern that would block the keyboard', async () => {
    const { search } = hands({ 'a.txt': `${'a'.repeat(60)}!` }), start = Date.now();
    const done = await call(search, { text: '^(a+)+$', regex: true });
    expect(done).toMatchObject({ status: 'error' });
    expect(done.text).toContain('too slow');
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('gives errors as results, for a missing file, a wrong argument and a stop', async () => {
    const { root, read, list } = hands({ 'a.bin': 'a\0b' });
    expect(await read.preview({ path: 'no\u001b[2Jne' })).toMatchObject({ target: 'no<U+001B>[2Jne', refusal: 'no<U+001B>[2Jne does not exist' });
    expect((await read.preview({ path: 'none' })).refusal).toBe('none does not exist');
    expect((await read.preview({ path: 3 })).refusal).toBe('argument path must be of type string');
    expect((await read.preview({})).refusal).toBe('argument path is missing');
    expect((await read.preview({ path: 'a', other: 1 })).refusal).toBe('unknown argument other');
    expect((await read.preview(null as unknown as object)).refusal).toContain('must be an object');
    expect(await read.run({ path: 'a.bin' }, yes, never())).toMatchObject({ status: 'error', text: 'a.bin is a binary file' });
    writeFileSync(join(root, 'x'), 'x');
    expect(await read.run({ path: 'x' }, { ...yes, allow: false }, never())).toMatchObject({ status: 'error', text: expect.stringContaining('Refused by the owner') });
    expect(await list.run({ files: '*' }, yes, AbortSignal.abort())).toMatchObject({ status: 'interrupted' });
  });
});
