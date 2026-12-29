import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readToolProcess } from '../../src/workstation/portfolio/tool-process.js';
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

it('finds the tool behind its launcher, with the conversation of its command line', async () => {
  const proc = processes([[10, '/home', ['bash'], '11 12 '], [11, '/a', ['sleep', '5'], ''],
    [12, '/work/atlas', ['node', '/opt/bin/codex', 'resume', TALK], '13 '], [13, '/other', ['codex'], '']]);
  expect(await readToolProcess(10, proc)).toEqual({ folder: '/work/atlas', conversationId: TALK });
});

it('ignores an identifier that is not a conversation to open again', async () => {
  const proc = processes([[10, '/a', ['muse', '--session', TALK], ''], [11, '/b', ['node', '/lib/claude-code/cli.js', `--resume=${TALK}`], ''], [12, '/c', ['bash', TALK], '']]);
  expect(await readToolProcess(10, proc)).toEqual({ folder: '/a' });
  expect(await readToolProcess(11, proc)).toEqual({ folder: '/b', conversationId: TALK });
  expect(await readToolProcess(12, proc)).toEqual({ folder: '/c' });
  expect(await readToolProcess(99, proc)).toEqual({});
});
