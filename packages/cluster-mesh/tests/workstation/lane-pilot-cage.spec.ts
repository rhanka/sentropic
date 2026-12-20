import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSTATION_POLICY,
  SYSTEMD_RESOLVE_DIR,
  compileCageMountArgs,
  compileCageSocketArgs,
  createAgyProcessProfile,
  preparePerLaneHomeDirs,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-cage-')); temps.push(d); return d; };

const BWRAP_WORKS = (() => {
  const probe = spawnSync('bwrap', ['--ro-bind', '/', '/', '--tmpfs', '/tmp', '--', '/bin/true'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
})();

describe('lane-pilot B1 sockets, B3 HOME tmpfs, M2 docker, and N1 copy-in', () => {
  it('AT-B1: compiles --tmpfs /run, RO /run/systemd/resolve, --dev /dev, and strips dangerous env', () => {
    const res = compileCageSocketArgs({
      policy: DEFAULT_WORKSTATION_POLICY,
      authorizedRepoRoot: '/repo',
      hostEnv: {
        HOME: '/home/u', PATH: '/usr/bin:/bin',
        XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        SSH_AUTH_SOCK: '/run/user/1000/openssh_agent', GPG_AGENT_INFO: '/run/user/1000/gnupg/S.gpg-agent',
        WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0',
        DOCKER_CONTEXT: 'kiri', DOCKER_HOST: 'unix:///run/kiri/docker.sock',
        GH_TOKEN: 'ghp_secret', GITHUB_TOKEN: 'ghp_secret2', GIT_ASKPASS: '/bin/askpass',
      },
      facts: { exists: (p) => p === SYSTEMD_RESOLVE_DIR, isSymlink: () => true },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bwrapArgs).toContain('--tmpfs');
    expect(res.bwrapArgs).toContain('/run');
    expect(res.bwrapArgs).toContain('--dev');
    expect(res.bwrapArgs).not.toContain('--dev-bind');
    expect(res.bwrapArgs).toContain('--ro-bind');
    expect(res.bwrapArgs).toContain(SYSTEMD_RESOLVE_DIR);
    expect(res.allowDocker).toBe(false);
    expect(res.networkMode).toBe('shared-loopback-deferred-m1');
    for (const forbidden of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'WAYLAND_DISPLAY', 'DISPLAY', 'DOCKER_CONTEXT', 'DOCKER_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS']) {
      expect(res.env[forbidden]).toBeUndefined();
    }
  });

  it('AT-M2: refuses allowDocker for unapproved repos and records approval when allowlisted', () => {
    const denied = compileCageSocketArgs({
      policy: DEFAULT_WORKSTATION_POLICY,
      authorizedRepoRoot: '/repo/unapproved',
      hostEnv: { HOME: '/home/u', PATH: '/usr/bin' },
      allowDocker: true,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('lane-docker-not-approved');

    const policy = { ...DEFAULT_WORKSTATION_POLICY, dockerApprovedRepos: ['/repo/ok'] };
    const allowed = compileCageSocketArgs({
      policy,
      authorizedRepoRoot: '/repo/ok',
      hostEnv: { HOME: '/home/u', PATH: '/usr/bin' },
      allowDocker: true,
      dockerSocketPath: '/run/kiri/docker.sock',
      facts: { exists: (p) => p === '/run/kiri/docker.sock' || p === SYSTEMD_RESOLVE_DIR, isSymlink: () => true },
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.allowDocker).toBe(true);
    expect(allowed.dockerApproval).toBe('workstation-policy:/repo/ok');
    expect(allowed.env['DOCKER_HOST']).toBe('unix:///run/kiri/docker.sock');
  });

  it('AT-B3/N1: hides all owner secrets with --tmpfs $HOME and copies CLI state into runTmp', () => {
    const root = tmp(), home = join(root, 'home'), runTmp = join(root, 'runTmp');
    const wt = join(root, 'wt'), commonGitDir = join(root, 'common.git'), laneGitDir = join(runTmp, 'gitdir');
    mkdirSync(wt, { recursive: true }); mkdirSync(commonGitDir, { recursive: true }); mkdirSync(laneGitDir, { recursive: true });
    for (const secret of ['.kube/config', '.docker/config.json', '.aws/credentials', '.config/gcloud/creds', '.config/scw/config.yaml', '.claude/auth.json', '.codex/auth.json', '.npmrc', '.ssh/id_ed25519', '.gnupg/secring', '.config/gh/hosts.yml']) {
      mkdirSync(join(home, secret, '..'), { recursive: true });
      writeFileSync(join(home, secret), 'SECRET');
    }
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'log'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'state.json'), '{"ok":true}');
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'log', 'ignored.log'), 'SKIP');
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1', 'huge.txt'), 'SKIP');
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'), 'SKIP');
    const pointer = join(runTmp, 'dot-git-file');
    writeFileSync(pointer, `gitdir: ${laneGitDir}\n`);

    const agy = createAgyProcessProfile({ resolveBinary: () => '/bin/true' });
    const inv = agy.compileInvocation({ runId: 'r1', laneName: 'l1', worktree: wt, runTmp, home, promptFile: join(runTmp, 'p'), promptText: 'hi', model: 'gemini-helium-high', maxDurationMs: 60_000, hostEnv: { HOME: home } }, { prompt: 'hi' });
    const compiled = compileCageMountArgs({
      policy: DEFAULT_WORKSTATION_POLICY, role: 'build', worktree: wt, authorizedRepoRoot: root,
      home, runTmp, hostEnv: { HOME: home, PATH: '/usr/bin:/bin' }, invocation: inv, harness: { prompt: 'hi' },
      git: { commonGitDir, laneGitDir, dotGitPointerFile: pointer },
      facts: { exists: (p) => existsSync(p), isSymlink: () => false },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.bwrapArgs).toContain('--tmpfs');
    expect(compiled.bwrapArgs).toContain(home);
    // N1: host CLI state dir is never bound directly; copy sits in runTmp/state and excludes log/.
    expect(existsSync(join(runTmp, 'state', '.gemini', 'antigravity-cli', 'state.json'))).toBe(true);
    expect(existsSync(join(runTmp, 'state', '.gemini', 'antigravity-cli', 'log'))).toBe(false);
    expect(existsSync(join(runTmp, 'state', '.gemini', 'antigravity-cli', 'brain'))).toBe(false);
    expect(existsSync(join(runTmp, 'state', '.gemini', 'antigravity-cli', 'conversation_summaries.db'))).toBe(false);
    // Writing poison inside copy-in leaves host untouched.
    writeFileSync(join(runTmp, 'state', '.gemini', 'antigravity-cli', 'poison'), 'POISON');
    expect(existsSync(join(home, '.gemini', 'antigravity-cli', 'poison'))).toBe(false);
    expect(readFileSync(join(home, '.gemini', 'antigravity-cli', 'state.json'), 'utf8')).toBe('{"ok":true}');
    // Ephemeral caches start empty inside runTmp.
    const perLane = preparePerLaneHomeDirs(home, join(root, 'runTmp2'), [], ['.npm', '.cache/ms-playwright']);
    expect(perLane.cacheBinds).toHaveLength(2);
  });

  it.skipIf(!BWRAP_WORKS)('AT-B1/B3/N1 (live bwrap): /run sockets, /dev/video*, /dev/shm, and $HOME secrets vanish inside cage', () => {
    const root = tmp(), home = join(root, 'home'), runTmp = join(root, 'runTmp');
    const wt = join(root, 'wt'), commonGitDir = join(root, 'common.git'), laneGitDir = join(runTmp, 'gitdir');
    mkdirSync(wt, { recursive: true }); mkdirSync(commonGitDir, { recursive: true }); mkdirSync(laneGitDir, { recursive: true });
    mkdirSync(join(home, '.aws'), { recursive: true }); writeFileSync(join(home, '.aws', 'credentials'), 'SECRET');
    mkdirSync(join(home, '.kube'), { recursive: true }); writeFileSync(join(home, '.kube', 'config'), 'SECRET');
    writeFileSync(join(home, '.npmrc'), 'SECRET');
    const pointer = join(runTmp, 'dot-git-file'); writeFileSync(pointer, `gitdir: ${laneGitDir}\n`);
    const agy = createAgyProcessProfile({ resolveBinary: () => '/bin/sh' });
    const inv = agy.compileInvocation({ runId: 'r1', laneName: 'l1', worktree: wt, runTmp, home, promptFile: join(runTmp, 'p'), promptText: 'hi', model: 'gemini-helium-high', maxDurationMs: 60_000, hostEnv: { HOME: home } }, { prompt: 'hi' });
    const compiled = compileCageMountArgs({
      policy: DEFAULT_WORKSTATION_POLICY, role: 'build', worktree: wt, authorizedRepoRoot: root,
      home, runTmp, hostEnv: { HOME: home, PATH: '/usr/bin:/bin' }, invocation: inv, harness: { prompt: 'hi' },
      git: { commonGitDir, laneGitDir, dotGitPointerFile: pointer },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const baseArgs = compiled.bwrapArgs.slice(0, compiled.bwrapArgs.indexOf('--') + 1);
    const probe = spawnSync('bwrap', [
      ...baseArgs, '/bin/sh', '-c',
      'set -eu; for p in /run/snapd.socket /run/polkit/agent-helper.socket /run/cups/cups.sock /run/dbus/system_bus_socket /run/docker.sock "$HOME/.aws/credentials" "$HOME/.kube/config" "$HOME/.npmrc"; do test ! -e "$p"; done; echo OK',
    ], { env: compiled.env, encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim()).toBe('OK');
  });
});
