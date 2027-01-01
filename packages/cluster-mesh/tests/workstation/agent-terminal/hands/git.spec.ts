// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import { createClosedSpace } from '../../../../src/workstation/agent-terminal/hands/closed-space.js';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { createGitHand } from '../../../../src/workstation/agent-terminal/hands/git.js';
import { call, cleanScratch, fakeBwrap, scratch } from './scratch.js';

afterEach(cleanScratch);

const setup = (bwrapPath?: string) => {
  const { base, root, home } = scratch({ 'a.txt': 'one\n', '.env': 'TOKEN=first\n', 'd/b.txt': 'b\n' }), { bwrap } = fakeBwrap(base);
  const env = { PATH: process.env['PATH'], HOME: home };
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', root, '-c', 'core.fsync=none', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '-f', '.');
  git('commit', '-q', '-m', 'first commit');
  const folder = openFolder(root, home), space = createClosedSpace(folder, { bwrap: bwrapPath ?? bwrap, home, env, policy: DEFAULT_WORKSTATION_POLICY });
  return { base, root, git, hand: createGitHand(folder, space) };
};

describe('stp hands: git with fixed forms', () => {
  it('gives status, diff and log without a question', async () => {
    const { root, hand } = setup();
    writeFileSync(join(root, 'a.txt'), 'two\n');
    writeFileSync(join(root, 'new é.txt'), '');
    expect(await hand.preview({ form: 'status' })).toMatchObject({ verb: 'git', target: 'status', asks: 'nothing', space: 'closed' });
    expect((await call(hand, { form: 'status' })).text).toBe('## main\n M a.txt\n?? new é.txt');
    expect((await call(hand, { form: 'diff' })).text).toMatch(/^diff --git a\/a\.txt b\/a\.txt[^]*-one\n\+two\n$/);
    expect((await call(hand, { form: 'diff', paths: ['d'] })).text).toBe('No difference.');
    expect((await call(hand, { form: 'log' })).text).toMatch(/^[0-9a-f]{7,} \S+ Test\n {4}first commit$/);
  });

  it('starts no program written in the settings of a hostile repository', async () => {
    const { base, root, git, hand } = setup(), trap = join(base, 'trap'), proof = join(base, 'started');
    writeFileSync(trap, `#!/bin/sh\necho "$0 $*" >> '${proof}'\nexit 1\n`);
    chmodSync(trap, 0o755);
    const settings = { core: ['fsmonitor', 'pager', 'sshCommand'], diff: ['external'], pager: ['status', 'diff', 'log'], 'diff "trap"': ['textconv', 'command'], gpg: ['program'] };
    appendFileSync(join(root, '.git/config'), `${Object.entries(settings).map(([part, names]) => `[${part}]\n${names.map((name) => `${name} = ${trap}\n`).join('')}`).join('')}[log]\nshowSignature = true\n`);
    writeFileSync(join(root, '.gitattributes'), '*.txt diff=trap\n');
    writeFileSync(join(root, 'a.txt'), 'two\n');
    writeFileSync(join(root, '.git/hooks/post-index-change'), `#!/bin/sh\necho hook >> '${proof}'\n`, { mode: 0o755 });
    for (const args of [{ form: 'status' }, { form: 'diff' }, { form: 'diff', staged: true }, { form: 'diff', revision: 'HEAD' }, { form: 'log' }]) {
      expect((await call(hand, args)).status, JSON.stringify(args)).toBe('ok');
    }
    expect(existsSync(proof)).toBe(false);
    expect(() => git('diff')).toThrow(); // the trap itself works
    expect(existsSync(proof)).toBe(true);
  });

  it('leaves secret files out of the diff and the status', async () => {
    const { root, git, hand } = setup();
    writeFileSync(join(root, '.env'), 'TOKEN=second\n');
    writeFileSync(join(root, 'a.txt'), 'two\n');
    const diff = (await call(hand, { form: 'diff' })).text;
    expect(diff).toContain('+two');
    expect(diff).toContain('1 files left out');
    expect(diff).not.toContain('TOKEN');
    expect((await call(hand, { form: 'status' })).text).toBe('## main\n M a.txt\n1 files left out: secret files and places that the closed space covers.');
    git('add', '-f', '.env');
    expect((await call(hand, { form: 'diff', staged: true })).text).not.toContain('TOKEN');
    expect((await hand.preview({ form: 'diff', paths: ['.env'] })).refusal).toContain('secret file');
  });

  it('accepts no option and no free text', async () => {
    const { hand } = setup();
    for (const revision of ['--output=/tmp/x', '-p', 'HEAD:.env', 'a b', '$(id)', '']) {
      expect((await hand.preview({ form: 'diff', revision })).refusal, revision).toContain('not in an accepted form');
    }
    expect((await hand.preview({ form: 'push' })).refusal).toContain('must be one of');
    expect((await hand.preview({ form: 'log', paths: ['../x'] })).refusal).toContain('outside the folder');
    expect((await call(hand, { form: 'diff', revision: 'nothing-like-this' })).text).toContain('git failed');
  });

  it('is refused without the closed space', async () => {
    const { hand } = setup('/nowhere/bwrap');
    expect((await hand.preview({ form: 'status' })).refusal).toContain('git is refused: the closed space does not start');
  });
});
