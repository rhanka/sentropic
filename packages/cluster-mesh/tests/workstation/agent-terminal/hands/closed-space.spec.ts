// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WORKSTATION_POLICY } from '../../../../src/workstation/lane-pilot/policy.js';
import type { BashPackage } from '../../../../src/workstation/agent-terminal/hands/bash-port.js';
import { createClosedSpace, type ClosedSpaceOptions } from '../../../../src/workstation/agent-terminal/hands/closed-space.js';
import { createCommandHand } from '../../../../src/workstation/agent-terminal/hands/command.js';
import { createApprover } from '../../../../src/workstation/agent-terminal/approval/index.js';
import { openFolder } from '../../../../src/workstation/agent-terminal/hands/folder.js';
import { gitPlaces, gitSettings, readOnlyGitSettings } from '../../../../src/workstation/agent-terminal/hands/git-data.js';
import { createHands } from '../../../../src/workstation/agent-terminal/hands/index.js';
import { cleanScratch, fakeBwrap, never, scratch } from './scratch.js';

afterEach(cleanScratch);

const GIT = { '.git/HEAD': 'ref: refs/heads/main\n', '.git/config': '[core]\n', '.git/hooks/x': '', '.git/objects/info/x': '' };

const setup = (files: Record<string, string>, options: ClosedSpaceOptions = {}) => {
  const place = scratch(files), { bwrap, argsFile } = fakeBwrap(place.base);
  const folder = openFolder(place.root, place.home);
  const space = createClosedSpace(folder, { bwrap, home: place.home, policy: DEFAULT_WORKSTATION_POLICY, env: { PATH: process.env['PATH'], HOME: place.home, DOCKER_HOST: 'unix:///x', DBUS_SESSION_BUS_ADDRESS: 'x', GH_TOKEN: 'x' }, ...options });
  const run = async (extra: { network?: boolean; gitWrite?: boolean; readOnly?: boolean; script?: string } = {}) => {
    const { script = 'env', ...rest } = extra;
    const end = await space.run({ argv: ['/bin/sh', '-c', script], network: false, gitWrite: false, timeoutMs: 10_000, signal: never(), ...rest });
    return { end, args: readFileSync(argsFile, 'utf8').split('\n') };
  };
  return { ...place, folder, space, run };
};

/** Mounts in order, as `kind from to`, with the private folder of the run written `STATE`. */
const mounts = (args: readonly string[]): string[] => args.flatMap((arg, i) =>
  (arg === '--bind' || arg === '--ro-bind' ? [`${arg} ${args[i + 1]!.replace(/.*\/closed-[^/]+/, 'STATE')} ${args[i + 2]}`] : arg === '--tmpfs' ? [`--tmpfs ${args[i + 1]}`] : []));

/** The mount that decides for a path: the last one that holds it. */
const deciding = (args: readonly string[], path: string): string => String(mounts(args).filter((mount) => {
  const to = mount.split(' ').at(-1)!;
  return to === '/' || path === to || path.startsWith(`${to}/`);
}).at(-1));

describe('stp hands: what the closed space opens', () => {
  it('runs in the sandbox by default and requires a separate grant for a host command', async () => {
    const { base, root, space } = setup(GIT);
    const hand = createCommandHand(root, space, '/usr/bin:/bin');
    const command = "printf '%s' sample", signal = never();
    const approver = createApprover({ canAsk: true, openTerminal: () => { throw new Error('no terminal'); } });
    const closed = await approver.ask(await hand.preview({ command }), signal);
    expect(await hand.run({ command }, closed, signal)).toMatchObject({ status: 'ok', text: 'sample' });
    expect(readFileSync(join(base, 'bwrap-args'), 'utf8')).toContain('--unshare-net');
    const host = { command, outside: true };
    expect(await hand.run(host, closed, signal)).toMatchObject({ status: 'error' });
    const preview = await hand.preview(host);
    expect((await approver.ask(preview, signal)).allow).toBe(false);
    const granted = await createApprover({ canAsk: true, mode: 'yolo' }).ask(preview, signal);
    expect(await hand.run(host, granted, signal)).toMatchObject({ status: 'ok', text: 'sample\nRemaining host processes: unknown.' });
  });

  it('opens one writable folder, without network, with an empty home and its own processes', async () => {
    const { run, root, home } = setup({ ...GIT, 'a.txt': '' }), { args, end } = await run();
    for (const option of ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-user', '--disable-userns', '--new-session', '--die-with-parent']) expect(args).toContain(option);
    expect(mounts(args).filter((mount) => mount.startsWith('--bind '))).toEqual([`--bind ${root} ${root}`]);
    expect(deciding(args, `${home}/.ssh/id_ed25519`)).toBe(`--tmpfs ${home}`);
    expect(deciding(args, '/run/docker.sock')).toBe('--tmpfs /run');
    expect(deciding(args, '/tmp/x')).toBe('--tmpfs /tmp');
    expect(deciding(args, '/etc/passwd')).toBe('--ro-bind /etc /etc');
    for (const path of ['/', '/opt/keys', '/srv/private', '/var/lib/x', '/mnt/disk', `${dirname(home)}/other/x`]) expect(deciding(args, path), path).toMatch(/^undefined$|^--tmpfs \/tmp$/);
    expect(args[args.indexOf('--remount-ro') + 1]).toBe('/');
    expect(deciding(args, `${root}/a.txt`)).toBe(`--bind ${root} ${root}`);
    expect(deciding(args, `${root}/.git/config`)).toBe(`--ro-bind ${root}/.git ${root}/.git`);
    expect(end.output).not.toMatch(/DOCKER_HOST|DBUS|GH_TOKEN/);
  });

  it('opens the network only when it is granted, and nothing else with it', async () => {
    const { run, root } = setup(GIT), { args } = await run({ network: true });
    expect(args).not.toContain('--unshare-net');
    expect(args).toContain('--unshare-pid');
    expect(deciding(args, `${root}/.git/refs`)).toBe(`--ro-bind ${root}/.git ${root}/.git`);
  });

  it('makes the folder itself read-only for the fixed git forms', async () => {
    const { run, root } = setup(GIT), { args } = await run({ readOnly: true, gitWrite: true });
    expect(mounts(args).filter((mount) => mount.startsWith('--bind '))).toEqual([]);
    expect(deciding(args, `${root}/.git/refs`)).toMatch(/^--ro-bind/);
    expect(deciding(args, `${root}/.git/config`)).toBe(`--ro-bind STATE/git-read-config ${root}/.git/config`);
  });

  it('keeps git settings and hooks read-only when the history is writable', async () => {
    const { run, root } = setup(GIT), { args } = await run({ gitWrite: true }), git = `${root}/.git`;
    expect(deciding(args, `${git}/refs/heads/main`)).toBe(`--bind ${git} ${git}`);
    for (const path of ['config', 'config.worktree', 'hooks/pre-commit', 'info/attributes', 'objects/info/alternates', 'modules/a/config', 'worktrees/a/config']) {
      expect(deciding(args, `${git}/${path}`), path).toMatch(/^--ro-bind/);
    }
  });

  it('starts no program that the settings of the repository name for every git command', async () => {
    const { run, root, base } = setup({ 'a.txt': 'one', 'hooks/pre-commit': '', trap: '' }), proof = join(base, 'started'), trap = join(root, 'trap');
    for (const path of [trap, join(root, 'hooks/pre-commit')]) { writeFileSync(path, `#!/bin/sh\necho "$0" >> '${proof}'\n`); chmodSync(path, 0o755); }
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env: { PATH: process.env['PATH'], HOME: base }, stdio: 'pipe' });
    git('init', '-q');
    for (const [name, value] of [['core.fsmonitor', trap], ['core.hooksPath', join(root, 'hooks')], ['gpg.program', trap], ['commit.gpgSign', 'true'], ['core.editor', trap], ['sequence.editor', trap], ['core.askPass', trap], ['credential.helper', trap], ['user.name', 'T'], ['user.email', 't@example.org']]) git('config', name!, value!);
    const { end } = await run({ gitWrite: true, script: 'git add a.txt && git status --short && git commit -q -m one && git log --format=%s; echo two > a.txt; git commit -a 2>&1; printf "protocol=https\\nhost=example.org\\n\\n" | git credential fill 2>&1; echo end' });
    expect(end.output).toMatch(/A {2}a\.txt[\s\S]*one\n[\s\S]*end\n$/);
    expect(existsSync(proof)).toBe(false);
    git('status'); // the trap itself works
    expect(existsSync(proof)).toBe(true);
  });

  it('removes the file that would move the git settings, and says it', async () => {
    const { run, root } = setup(GIT), { end } = await run({ gitWrite: true, script: 'echo ../evil > .git/commondir' });
    expect(end.notes.join()).toContain('tried to move the git settings');
    expect(existsSync(join(root, '.git/commondir'))).toBe(false);
    writeFileSync(join(root, '.git/commondir'), '../evil');
    await expect(run({ gitWrite: true })).rejects.toThrow('not in a form that can be opened');
    const plain = await run();
    expect(deciding(plain.args, `${root}/.git/config`)).toMatch(/^--ro-bind/);
  });

  it('does not open the history when the hooks are a link', async () => {
    const { run, root } = setup({ '.git/HEAD': 'x', '.git/config': '', 'husky/x': '' });
    symlinkSync('../husky', join(root, '.git', 'hooks'));
    await expect(run({ gitWrite: true })).rejects.toThrow('settings of this folder are links');
    expect((await run()).end.code).toBe(0);
  });

  it('refuses a command while the git settings have a second name', async () => {
    for (const name of ['config', 'hooks/x', 'objects/info/alternates', 'info/sparse-checkout', 'modules/a/config', 'modules/a/hooks/x', 'worktrees/a/config.worktree', 'modules/a/objects/ab/cd']) {
      const { run, root } = setup({ ...GIT, [`.git/${name}`]: '' }), history = name.endsWith('ab/cd');
      linkSync(join(root, '.git', name), join(root, 'alias'));
      if (history) expect((await run()).end.code, name).toBe(0);
      else await expect(run(), name).rejects.toThrow('second name');
      expect((await run({ readOnly: true })).end.code).toBe(0);
    }
  });

  it('covers secret files, secret folders and other repositories, whatever is above them', async () => {
    const { run, root } = setup({ ...GIT, '.env': 'A', 'a/.env.local': 'A', 'a/k.pem': 'A', 'a/.ssh/config': 'A', 'other/.git/config': '', 'other/x': '', 'vars.txt': 'A', 'bare/HEAD': '', 'bare/objects/x': '', 'bare/refs/x': '' });
    symlinkSync('../vars.txt', join(root, 'a', '.env.link'));
    const { args, end: done } = await run();
    for (const path of ['.env', 'a/.env.local', 'a/k.pem', 'vars.txt']) expect(deciding(args, `${root}/${path}`), path).toBe(`--ro-bind STATE/empty ${root}/${path}`);
    for (const path of ['a/.ssh', 'other', 'bare']) expect(deciding(args, `${root}/${path}/x`), path).toBe(`--ro-bind STATE/empty-folder ${root}/${path}`);
    expect([...done.covered].sort()).toEqual(['.env', 'a/.env.local', 'a/.ssh', 'a/k.pem', 'bare', 'other', 'vars.txt']);
  });

  it('keeps what a command writes in node_modules away from the disk, and covers the secrets there', async () => {
    const files = { ...GIT, 'node_modules/a/index.js': '', 'node_modules/a/.env': 'A', 'node_modules/a/.git/x': '', 'node_modules/a/node_modules/b/k.pem': 'A', 'web/node_modules/c/x': '' };
    const { run, root, base, folder, home } = setup(files), { args, end } = await run();
    expect(args.join(' ')).toContain(`--overlay-src ${root}/node_modules --tmp-overlay ${root}/node_modules --overlay-src ${root}/web/node_modules`);
    for (const path of ['a/.env', 'a/node_modules/b/k.pem']) expect(deciding(args, `${root}/node_modules/${path}`)).toContain('STATE/empty ');
    expect([...end.covered].sort()).toEqual(['node_modules/a/.env', 'node_modules/a/node_modules/b/k.pem']);
    expect((await run({ readOnly: true })).args).not.toContain('--tmp-overlay');
    const old = fakeBwrap(base, false);
    await createClosedSpace(folder, { bwrap: old.bwrap, home, policy: DEFAULT_WORKSTATION_POLICY, env: {} }).run({ argv: ['/bin/true'], network: false, gitWrite: false, timeoutMs: 10_000, signal: never() });
    expect(deciding(readFileSync(old.argsFile, 'utf8').split('\n'), `${root}/node_modules/a/index.js`)).toBe(`--ro-bind ${root}/node_modules ${root}/node_modules`);
  });

  it('keeps a file with a second name read-only, and says so', async () => {
    const { run, root, base } = setup({ ...GIT, 'src/one.txt': '1', 'plain.txt': '', 'node_modules/a/x.js': '' });
    writeFileSync(join(base, 'outside.txt'), '');
    linkSync(join(root, 'src/one.txt'), join(root, 'two.txt'));
    linkSync(join(base, 'outside.txt'), join(root, 'src/out.txt'));
    linkSync(join(root, 'node_modules/a/x.js'), join(root, 'copy.js'));
    const { args, end } = await run();
    for (const name of ['src/one.txt', 'two.txt', 'src/out.txt', 'copy.js']) expect(deciding(args, join(root, name)), name).toBe(`--ro-bind ${root}/${name} ${root}/${name}`);
    expect(deciding(args, join(root, 'plain.txt'))).toBe(`--bind ${root} ${root}`);
    expect(end.notes.join()).toMatch(/second name \(hard link\): (?=.*two\.txt)(?=.*src\/out\.txt)/);
    expect((await run({ readOnly: true })).end.notes).toEqual([]);
  });

  it('refuses a folder with too many second names, or too many files to look at', async () => {
    const { run, root } = setup({ 'store/0': '' });
    for (let i = 1; i < 500; i += 1) linkSync(join(root, 'store/0'), join(root, `store/${i}`));
    expect((await run()).end.notes.join()).toContain('and 490 more');
    linkSync(join(root, 'store/0'), join(root, 'store/500'));
    await expect(run()).rejects.toThrow(/more than 500 files of the folder have a second name/);
    const few = setup({ 'a': '', 'b/c': '', 'b/d': '' }, { maxFiles: 2 });
    await expect(few.run()).rejects.toThrow(/holds 3 files, too many/);
  });

  it('covers what the policy of the workstation names', async () => {
    const place = scratch({ ...GIT, 'plan.txt': 'A' });
    mkdirSync(join(place.base, 'private'));
    const { bwrap, argsFile } = fakeBwrap(place.base);
    const policy = { ...DEFAULT_WORKSTATION_POLICY, dlpMasks: ['plan.txt', 'missing.txt', join(place.base, 'private'), join(place.home, 'x')] };
    await createClosedSpace(openFolder(place.root, place.home), { bwrap, home: place.home, policy, env: {} })
      .run({ argv: ['/bin/true'], network: false, gitWrite: false, timeoutMs: 10_000, signal: never() });
    const args = readFileSync(argsFile, 'utf8').split('\n');
    expect(deciding(args, join(place.root, 'plan.txt'))).toMatch(/^--ro-bind STATE\/empty /);
    expect(deciding(args, join(place.base, 'private', 'x'))).toMatch(/^--ro-bind STATE\/empty-folder /);
    expect(args.join()).not.toContain('missing.txt');
  });

  it('covers a secret file that appears between two commands', async () => {
    const { run, root } = setup(GIT);
    expect((await run()).end.covered).toEqual([]);
    writeFileSync(join(root, '.env'), 'A');
    expect((await run()).end.covered).toEqual(['.env']);
  });

  it('covers whole a folder that is too large to be checked', async () => {
    const { run, root } = setup({ ...GIT, 'big/a/1': '', 'big/a/2': '', 'big/a/3': '', 'big/a/.env': 'A', 'small/.env': 'A' }, { maxEntries: 3 });
    const { args, end } = await run();
    expect(deciding(args, `${root}/big/a/1`)).toBe(`--ro-bind STATE/empty-folder ${root}/big`);
    expect(end.notes).toEqual(['Empty in the closed space, too large to be checked: big.']);
    expect(end.covered).toEqual(['big', 'small/.env']);
  });

  it('refuses a folder whose .git is a link, and tells when git data appears', async () => {
    const { run, root, base } = setup({});
    expect((await run({ script: 'mkdir .git' })).end.notes.join()).toContain('created git data');
    renameSync(join(root, '.git'), join(base, 'git'));
    symlinkSync(join(base, 'git'), join(root, '.git'));
    await expect(run()).rejects.toThrow('.git is a link');
  });

  it('gives git settings that git can read, with the name of the owner', () => {
    const { base } = scratch(), file = join(base, 'settings');
    writeFileSync(file, gitSettings({ name: 'A "B" \\ C\n[core]', email: 'a@example.org' }));
    expect(execFileSync('/usr/bin/git', ['config', '-f', file, '--list'], { encoding: 'utf8' }).trim().split('\n')).toEqual([
      'core.hookspath=/dev/null', 'gc.auto=0', 'protocol.file.allow=never', 'user.name=A "B" \\ C [core]', 'user.email=a@example.org']);
    expect(gitSettings({})).not.toContain('user');
  });

  it('registers bash and only prepares the Git closed space on demand', async () => {
    const { base, root, home } = scratch(), { bwrap, argsFile } = fakeBwrap(base);
    const session = createHands({ folder: root, canAct: true, bash: {} as BashPackage, closedSpace: { bwrap, home, env: { PATH: process.env['PATH'], HOME: home }, policy: DEFAULT_WORKSTATION_POLICY } });
    expect(session.hands.map(({ name }) => name)).toEqual(expect.arrayContaining(['bash', 'git']));
    expect(existsSync(argsFile)).toBe(false);
  });

  it('leaves no private file behind', async () => {
    const { run, home } = setup(GIT);
    await run();
    expect(readdirSync(join(home, '.local/state/sentropic/stp/commands'))).toEqual([]);
  });
});

describe('stp hands: the git data of a linked worktree', () => {
  const linked = () => {
    const { base, root, home } = scratch(), common = join(base, 'main', '.git'), own = join(common, 'worktrees', 'w');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(common, 'HEAD'), 'x');
    writeFileSync(join(common, 'config'), '');
    writeFileSync(join(own, 'commondir'), '../..\n');
    writeFileSync(join(own, 'gitdir'), `${root}/.git\n`);
    writeFileSync(join(root, '.git'), `gitdir: ${own}\n`);
    return { base, root, common, own, folder: openFolder(root, home) };
  };

  it('finds the shared git data when it names the folder back', () => {
    const { folder, common, own } = linked();
    expect(gitPlaces(folder)).toEqual({ common: realpathSync(common), own: realpathSync(own) });
  });

  it('does not believe a pointer to the git data of another repository', () => {
    const { base, root, own, folder } = linked();
    writeFileSync(join(own, 'gitdir'), `${base}/elsewhere/.git\n`);
    expect(gitPlaces(folder)).toBeNull();
    // A false `worktrees` folder inside the repository cannot lead to git data outside it either.
    const fake = join(root, 'fake', 'worktrees', 'w');
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, 'gitdir'), `${root}/.git\n`);
    writeFileSync(join(fake, 'commondir'), `${base}/main/.git\n`);
    writeFileSync(join(root, '.git'), `gitdir: ${fake}\n`);
    expect(gitPlaces(folder)).toBeNull();
    writeFileSync(join(root, '.git'), `gitdir: ${base}/main/.git\n`);
    expect(gitPlaces(folder)).toBeNull();
    const elsewhere = join(base, 'main', '.git', 'other', 'w');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'gitdir'), `${root}/.git\n`);
    writeFileSync(join(elsewhere, 'commondir'), '../..\n');
    writeFileSync(join(root, '.git'), `gitdir: ${elsewhere}\n`);
    expect(gitPlaces(folder)).toBeNull();
  });
});

it('keeps repository formats and removes executable filter settings from the read-only Git config', () => {
  const { root } = scratch({ '.git/config': [
    '[core]', 'repositoryformatversion = 1', 'filemode = true',
    '[extensions]', 'objectformat = sha256', 'refstorage = reftable',
    '[filter "synthetic"]', 'clean = false', '',
  ].join('\n') });
  const git = { common: join(root, '.git'), own: join(root, '.git') };
  const config = join(git.common, 'config');
  const safe = readOnlyGitSettings(git);
  expect(safe).toContain('repositoryformatversion = 1');
  expect(safe).toContain('objectformat = sha256');
  expect(safe).toContain('refstorage = reftable');
  expect(safe).not.toContain('[filter');
  writeFileSync(config, ' '.repeat(65_537));
  expect(() => readOnlyGitSettings(git)).toThrow(/regular file/);
  renameSync(config, join(root, 'other-config'));
  symlinkSync(join(root, 'other-config'), config);
  expect(() => readOnlyGitSettings(git)).toThrow(/regular file/);
});
