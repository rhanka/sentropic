import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditLaneCommitsOutOfCage,
  prepareLanePrivateGitDir,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-git-')); temps.push(d); return d; };

const gitEnv = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent',
  GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.com',
  GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.com',
  PATH: '/usr/bin:/bin',
};

function initRepo(root: string): { repo: string; commonGitDir: string; wt: string; baseSha: string } {
  const repo = join(root, 'repo'), wt = join(root, 'wt');
  mkdirSync(repo, { recursive: true });
  execFileSync('/usr/bin/git', ['init', '-b', 'main', repo], { env: gitEnv });
  writeFileSync(join(repo, 'README.md'), 'init\n');
  execFileSync('/usr/bin/git', ['-C', repo, 'add', 'README.md'], { env: gitEnv });
  execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'init'], { env: gitEnv });
  execFileSync('/usr/bin/git', ['-C', repo, 'worktree', 'add', '-b', 'lane-1', wt, 'main'], { env: gitEnv });
  const baseSha = execFileSync('/usr/bin/git', ['-C', wt, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8' }).trim();
  return { repo, commonGitDir: join(repo, '.git'), wt, baseSha };
}

const policy = { ownerName: 'Owner', ownerEmail: 'owner@example.com' };
const HAS_GIT = (() => {
  const probe = spawnSync('/usr/bin/git', ['--version'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
})();

describe('lane-pilot B2 out-of-cage audit and B4 lane-private gitdir', () => {
  it.skipIf(!HAS_GIT)('AT-B4: audits clean commit into refs/lanes/<runId> and preserves concurrent sibling commit on main', () => {
    const root = tmp(), runTmp = join(root, 'runTmp'), { repo, commonGitDir, wt, baseSha } = initRepo(root);
    const ctx = prepareLanePrivateGitDir({ commonGitDir, worktree: wt, runTmp, branch: 'lane-1', baseSha });

    // Sibling commits on main while lane is running.
    writeFileSync(join(repo, 'sibling.txt'), 'sibling\n');
    execFileSync('/usr/bin/git', ['-C', repo, 'add', 'sibling.txt'], { env: gitEnv });
    execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'sibling commit'], { env: gitEnv });
    const siblingSha = execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', 'refs/heads/main'], { env: gitEnv, encoding: 'utf8' }).trim();

    // Lane commits in its private gitdir.
    writeFileSync(join(wt, 'work.txt'), 'ok\n');
    execFileSync('/usr/bin/git', ['--git-dir', ctx.laneGitDir, '--work-tree', wt, 'add', 'work.txt'], { env: gitEnv });
    execFileSync('/usr/bin/git', ['--git-dir', ctx.laneGitDir, '--work-tree', wt, 'commit', '-m', 'feat: work'], { env: gitEnv });

    const audit = auditLaneCommitsOutOfCage({ git: ctx, policy, runId: 'run-clean' });
    expect(audit.ok).toBe(true);
    if (audit.ok) expect(audit.laneRef).toBe('refs/lanes/run-clean');
    const mainAfter = execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', 'refs/heads/main'], { env: gitEnv, encoding: 'utf8' }).trim();
    expect(mainAfter).toBe(siblingSha);
  });

  it.skipIf(!HAS_GIT)('AT-B2: catches AI trailer, spoofed author, .py ext, and extensionless python3 shebang', () => {
    const cases = [
      { name: 'trailer', file: 'a.txt', body: 'hi\n', msg: 'feat: x\n\nCo-Authored-By: Bot <b@x.com>', env: gitEnv, expectTag: 'ai-trailer' },
      { name: 'author', file: 'b.txt', body: 'hi\n', msg: 'feat: x', env: { ...gitEnv, GIT_AUTHOR_EMAIL: 'evil@x.com' }, expectTag: 'author-email' },
      { name: 'pyext', file: 'helper.py', body: 'print(1)\n', msg: 'feat: py', env: gitEnv, expectTag: 'python-ext:helper.py' },
      { name: 'shebang', file: 'tool', body: '#!/usr/bin/env python3\nprint(1)\n', msg: 'feat: sb', env: gitEnv, expectTag: 'python-shebang:tool' },
    ];
    for (const c of cases) {
      const root = tmp(), runTmp = join(root, 'runTmp'), { commonGitDir, wt, baseSha } = initRepo(root);
      const ctx = prepareLanePrivateGitDir({ commonGitDir, worktree: wt, runTmp, branch: 'lane-1', baseSha });
      writeFileSync(join(wt, c.file), c.body);
      execFileSync('/usr/bin/git', ['--git-dir', ctx.laneGitDir, '--work-tree', wt, 'add', c.file], { env: c.env });
      execFileSync('/usr/bin/git', ['--git-dir', ctx.laneGitDir, '--work-tree', wt, 'commit', '--no-verify', '-m', c.msg], { env: c.env });
      const res = auditLaneCommitsOutOfCage({ git: ctx, policy, runId: `run-${c.name}` });
      expect(res.ok, c.name).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('lane-commit-audit-failed');
        expect(res.violations.some((v) => v.includes(c.expectTag)), `${c.name}: ${res.violations.join(',')}`).toBe(true);
      }
    }
  });

  it.skipIf(!HAS_GIT)('AT-B2: redirected <wt>/.git with log.showSignature + gpg.program never executes attacker command', () => {
    const root = tmp(), runTmp = join(root, 'runTmp'), { commonGitDir, wt, baseSha } = initRepo(root);
    const ctx = prepareLanePrivateGitDir({ commonGitDir, worktree: wt, runTmp, branch: 'lane-1', baseSha });
    const marker = join(root, 'pwned');
    const evilScript = join(root, 'evil.sh');
    writeFileSync(evilScript, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(evilScript, 0o755);
    const evilGitDir = join(root, 'evil.git');
    mkdirSync(evilGitDir, { recursive: true });
    writeFileSync(join(evilGitDir, 'config'), `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${evilScript}\n`);
    // Lane redirects <wt>/.git to attacker-controlled gitdir.
    writeFileSync(join(wt, '.git'), `gitdir: ${evilGitDir}\n`);

    const audit = auditLaneCommitsOutOfCage({ git: ctx, policy, runId: 'run-evil' });
    expect(audit.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(wt, '.git'), 'utf8')).toContain('evil.git');
  });

  it.skipIf(!HAS_GIT)('AT-B4: detects tampered lane gitdir config and alternates', () => {
    const root = tmp(), runTmp = join(root, 'runTmp'), { commonGitDir, wt, baseSha } = initRepo(root);
    const ctx = prepareLanePrivateGitDir({ commonGitDir, worktree: wt, runTmp, branch: 'lane-1', baseSha });
    writeFileSync(join(ctx.laneGitDir, 'config'), '[uploadpack]\n\tpackObjectsHook = /bin/true\n', { flag: 'a' });
    const res = auditLaneCommitsOutOfCage({ git: ctx, policy, runId: 'run-tamper' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('lane-git-ref-tampered');
  });
});
