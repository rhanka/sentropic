import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readToolFolder } from '../../src/workstation/portfolio/tool-process.js';
import { temporaryFolder } from './conversation/fixtures.js';

const TALK = '11111111-2222-4333-8444-555555555555';

function processes(rows: readonly (readonly [pid: number, cwd: string, argv: readonly string[], children: string])[]): string {
  const proc = temporaryFolder();
  for (const [pid, cwd, argv, children] of rows) {
    mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
    symlinkSync(cwd, join(proc, String(pid), 'cwd'));
    writeFileSync(join(proc, String(pid), 'cmdline'), argv.map(word => `${word}\0`).join(''));
    writeFileSync(join(proc, String(pid), 'task', String(pid), 'children'), children);
  }
  return proc;
}

it('finds the tool behind its launcher', async () => {
  const proc = processes([[10, '/home', ['bash'], '11 12 '], [11, '/a', ['sleep', '5'], ''],
    [12, '/work/atlas', ['node', '/opt/bin/codex', 'resume', TALK], '13 '], [13, '/other', ['codex'], '']]);
  expect(await readToolFolder(10, proc)).toBe('/work/atlas');
});

it('gives the folder of the first process without a known tool', async () => {
  const proc = processes([[10, '/a', ['muse'], ''], [12, '/c', ['bash'], '']]);
  expect(await readToolFolder(10, proc)).toBe('/a');
  expect(await readToolFolder(12, proc)).toBe('/c');
  expect(await readToolFolder(99, proc)).toBeUndefined();
});
