// SPDX-License-Identifier: Apache-2.0
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { unifiedDiff } from '../../../../src/workstation/agent-terminal/hands/diff.js';
import { createCreateHand, createEditHand } from '../../../../src/workstation/agent-terminal/hands/editing.js';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { createReadHand, type ReadLedger } from '../../../../src/workstation/agent-terminal/hands/reading.js';
import { MEMORY, call, cleanScratch, never, scratch, yes } from './scratch.js';

afterEach(cleanScratch);

const hands = (files: Record<string, string>) => {
  const { base, root, home } = scratch(files, MEMORY), folder = openFolder(root, home), ledger: ReadLedger = new Map();
  const text = (name: string) => readFileSync(join(root, name), 'utf8');
  return { base, root, text, read: createReadHand(folder, ledger), edit: createEditHand(folder, ledger), create: createCreateHand(folder, ledger) };
};

describe('stp hands: the diff', () => {
  it('shows every changed line with its place', () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
    const diff = unifiedDiff(before, before.replace('l5\n', 'L5\nnew\n').replace('l25\n', ''));
    expect(diff).toMatchObject({ added: 2, removed: 2 });
    expect(diff.text).toBe(['@@ -2,7 +2,8 @@', ' l2', ' l3', ' l4', '-l5', '+L5', '+new', ' l6', ' l7', ' l8',
      '@@ -22,7 +23,6 @@', ' l22', ' l23', ' l24', '-l25', ' l26', ' l27', ' l28'].join('\n'));
    expect(unifiedDiff('', 'a\n').text).toBe('@@ -0,0 +1,1 @@\n+a');
    expect(unifiedDiff('a\n', 'a').text).toBe('@@ -1,1 +1,1 @@\n-a\n+a\n\\ No newline at end of file');
    expect(unifiedDiff('a\nb\nc\n', 'c\na\nb\n').text.split('\n').slice(1).sort()).toEqual([' a', ' b', '+c', '-c']);
  });
});

describe('stp hands: edit', () => {
  it('shows the change, then writes exactly it and keeps the mode of the file', async () => {
    const { root, text, read, edit } = hands({ 'a.sh': 'one\ntwo\n' }), args = { path: 'a.sh', old_text: 'two', new_text: 'deux $& $1' };
    chmodSync(join(root, 'a.sh'), 0o754);
    await call(read, { path: 'a.sh' });
    expect(await edit.preview(args)).toMatchObject({ asks: 'edit', target: 'a.sh', detail: '+1 -1', diff: '@@ -1,2 +1,2 @@\n one\n-two\n+deux $& $1' });
    expect(text('a.sh')).toBe('one\ntwo\n');
    expect(await edit.run(args, yes, never())).toMatchObject({ status: 'ok' });
    expect(text('a.sh')).toBe('one\ndeux $& $1\n');
    expect(statSync(join(root, 'a.sh')).mode & 0o777).toBe(0o754);
    expect(readdirSync(root)).toEqual(['a.sh']);
    expect(await call(edit, { path: 'a.sh', old_text: 'one', new_text: 'un' })).toMatchObject({ status: 'ok' });
  });

  it('changes nothing when the owner refuses', async () => {
    const { text, read, edit, create, root } = hands({ 'a.txt': 'one\n' });
    await call(read, { path: 'a.txt' });
    expect(await call(edit, { path: 'a.txt', old_text: 'one', new_text: 'two' }, { ...yes, allow: false })).toMatchObject({ status: 'error' });
    expect(await call(create, { path: 'b/c.txt', content: 'x' }, { ...yes, allow: false })).toMatchObject({ status: 'error' });
    expect(text('a.txt')).toBe('one\n');
    expect(existsSync(join(root, 'b'))).toBe(false);
  });

  it('refuses a file that was not read, or that changed since', async () => {
    const { root, text, read, edit } = hands({ 'a.txt': 'one\n' }), args = { path: 'a.txt', old_text: 'one', new_text: 'two' };
    expect((await edit.preview(args)).refusal).toBe('read a.txt before you edit it');
    await call(read, { path: 'a.txt' });
    writeFileSync(join(root, 'a.txt'), 'one\nby the owner\n');
    expect((await edit.preview(args)).refusal).toContain('changed since it was read');
    await call(read, { path: 'a.txt' });
    expect((await edit.preview(args)).refusal).toBeUndefined();
    writeFileSync(join(root, 'a.txt'), 'one\nby the owner, again\n');
    expect(await edit.run(args, yes, never())).toMatchObject({ status: 'error', text: expect.stringContaining('changed since it was shown') });
    expect(text('a.txt')).toBe('one\nby the owner, again\n');
    expect(readdirSync(root)).toEqual(['a.txt']);
  });

  it('runs only the call that was shown, once', async () => {
    const { text, read, edit } = hands({ 'a.txt': 'one one\n' });
    await call(read, { path: 'a.txt' });
    const args = { path: 'a.txt', old_text: 'one one', new_text: 'one' };
    expect((await edit.preview(args)).refusal).toBeUndefined();
    expect((await edit.run({ ...args, new_text: 'other' }, yes, never())).text).toContain('was not shown to the owner');
    expect(await edit.run(args, yes, never())).toMatchObject({ status: 'ok' });
    expect((await edit.run(args, yes, never())).text).toContain('was not shown to the owner');
    expect(text('a.txt')).toBe('one\n');
  });

  it('does not write through a link put in place after the approval', async () => {
    const { base, root, read, edit } = hands({ 'd/a.txt': 'one\n' }), args = { path: 'd/a.txt', old_text: 'one', new_text: 'two' };
    mkdirSync(join(base, 'other'));
    writeFileSync(join(base, 'other', 'a.txt'), 'one\n');
    await call(read, { path: 'd/a.txt' });
    await edit.preview(args);
    renameSync(join(root, 'd'), join(root, 'old'));
    symlinkSync(join(base, 'other'), join(root, 'd'));
    expect(await edit.run(args, yes, never())).toMatchObject({ status: 'error' });
    expect(readFileSync(join(base, 'other', 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('refuses an unclear or useless replacement', async () => {
    const { read, edit } = hands({ 'a.txt': 'x\nx\n' });
    await call(read, { path: 'a.txt' });
    const refusal = async (args: object) => (await edit.preview({ path: 'a.txt', ...args })).refusal;
    expect(await refusal({ old_text: 'x', new_text: 'y' })).toContain('in 2 places');
    expect(await refusal({ old_text: 'x', new_text: 'y', all: true })).toBeUndefined();
    expect(await refusal({ old_text: 'z', new_text: 'y' })).toContain('is not in a.txt');
    expect(await refusal({ old_text: '', new_text: 'y' })).toContain('is not in a.txt');
    expect(await refusal({ old_text: 'x', new_text: 'x', all: true })).toContain('changes nothing');
    expect(await refusal({ old_text: 'x\nx', new_text: '[masked]' })).toContain('replaces a secret');
    expect(await refusal({ old_text: 'x\nx', new_text: 'a\0' })).toContain('not a valid text');
    expect(await refusal({ old_text: 'x\nx', new_text: 'y\n'.repeat(2000) })).toContain('Make several smaller changes');
  });

  it('shows hidden characters and masks secrets in the diff', async () => {
    const secret = `AKIA${'A1B2C3D4E5F6G7H8'}`, { read, edit, text } = hands({ 'a.txt': `key = ${secret} # old\n` });
    await call(read, { path: 'a.txt' });
    const args = { path: 'a.txt', old_text: '# old', new_text: '# new\u202e' }, preview = await edit.preview(args);
    expect(preview.diff).toBe('@@ -1,1 +1,1 @@\n-key = [masked] # old\n+key = [masked] # new<U+202E>');
    expect(preview.detail).toBe('+1 -1, known secret forms are masked below, 1 hidden characters, written <U+...>');
    await edit.run(args, yes, never());
    expect(text('a.txt')).toBe(`key = ${secret} # new\u202e\n`);
  });

  it('keeps the line ends of a CRLF file', async () => {
    const { text, read, edit } = hands({ 'a.txt': 'one\r\ntwo\r\n' });
    await call(read, { path: 'a.txt' });
    const args = { path: 'a.txt', old_text: 'one\ntwo', new_text: 'one\nmore\ntwo' };
    expect((await edit.preview(args)).diff).toBe('@@ -1,2 +1,3 @@\n one\n+more\n two');
    await edit.run(args, yes, never());
    expect(text('a.txt')).toBe('one\r\nmore\r\ntwo\r\n');
  });
});

describe('stp hands: create', () => {
  it('creates a file with its folders and never replaces one', async () => {
    const { root, text, create } = hands({ 'a.txt': 'one\n' });
    expect(await call(create, { path: 'n/m/b.txt', content: 'new\n' })).toMatchObject({ status: 'ok' });
    expect(text('n/m/b.txt')).toBe('new\n');
    expect((await create.preview({ path: 'a.txt', content: 'x' })).refusal).toContain('exists: use edit');
    const args = { path: 'late.txt', content: 'model' };
    expect((await create.preview(args)).refusal).toBeUndefined();
    writeFileSync(join(root, 'late.txt'), 'owner');
    expect(await create.run(args, yes, never())).toMatchObject({ status: 'error', text: 'the system refused: EEXIST' });
    expect(text('late.txt')).toBe('owner');
  });

  it('refuses git data, secret files and places outside, for create and edit', async () => {
    const { base, root, create, edit } = hands({ '.git/config': 'x', '.env': 'A=1' });
    symlinkSync(base, join(root, 'up'));
    for (const hand of [create, edit]) {
      const rest = hand === create ? { content: 'x' } : { old_text: 'x', new_text: 'y' };
      for (const [path, cause] of [['.git/config', 'git data'], ['.git/hooks/pre-commit', 'git data'], ['.env', 'secret file'], ['.env.new', 'secret file'], ['../x', 'outside'], ['up/x', 'outside']]) {
        const preview = await hand.preview({ path, ...rest });
        expect(preview.refusal, path).toContain(cause);
        expect(await hand.run({ path, ...rest }, yes, never())).toMatchObject({ status: 'error' });
      }
    }
    expect(readFileSync(join(root, '.git/config'), 'utf8')).toBe('x');
  });
});
