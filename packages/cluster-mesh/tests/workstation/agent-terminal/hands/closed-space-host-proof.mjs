/**
 * Proof of the closed space with the real bwrap, on a workstation. The containers of `make` cannot create one, so
 * vitest does not pick this file. It uses harmless programs only, on scratch repositories inside this checkout.
 *
 *   make build-cluster-mesh ENV=test-stp-hands
 *   node --test packages/cluster-mesh/tests/workstation/agent-terminal/hands/closed-space-host-proof.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url), checkout = join(dirname(here), '../../../../../..');
// This checkout has no installed package. The module of the masks loads one that it does not use here: a stand-in
// gives its names.
const LIVE = '@sentropic/engram-live';
registerHooks({
  resolve: (name, context, next) => (name === LIVE ? { url: `stand-in:${LIVE}`, shortCircuit: true } : next(name, context)),
  load(url, context, next) {
    if (!url.startsWith('stand-in:')) return next(url, context);
    const [, names] = /import \{([^}]*)\} from '@sentropic\/engram-live'/.exec(readFileSync(new URL('../../../../dist/live/codecs.js', import.meta.url), 'utf8'));
    const source = names.split(',').map((name) => name.trim().split(' as ')[0]).filter(Boolean).map((name) => `export const ${name} = [];`).join('\n');
    return { format: 'module', shortCircuit: true, source };
  },
});
const { createHands } = await import('../../../../dist/workstation/agent-terminal/hands/index.js');
const { DEFAULT_WORKSTATION_POLICY: DEFAULTS } = await import('../../../../dist/workstation/lane-pilot/policy.js');

const DEFAULT_WORKSTATION_POLICY = { ...DEFAULTS, ownerName: 'Test', ownerEmail: 'test@example.org' };
mkdirSync(join(checkout, 'tmp'), { recursive: true });
const base = process.argv[2] === 'child' ? process.argv[3] : mkdtempSync(join(checkout, 'tmp', 'closed-space-proof-'));
const env = { ...process.env, XDG_STATE_HOME: join(base, 'state') };
const git = (cwd, ...args) => execFileSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1' } });
const handsOf = (folder) => {
  const { hands } = createHands({ folder, canAsk: true, closedSpace: { env, policy: DEFAULT_WORKSTATION_POLICY }, command: { env, logs: join(base, 'logs') } });
  return Object.fromEntries(hands.map((hand) => [hand.name, hand]));
};
const call = async (hand, args, signal = new AbortController().signal) => {
  const preview = await hand.preview(args);
  assert.equal(preview.refusal, undefined);
  return hand.run(args, { allow: true, space: preview.space, network: preview.network, gitWrite: preview.gitWrite }, signal);
};
const running = (needle) => readdirSync('/proc').filter((name) => {
  try { return /^\d+$/.test(name) && Number(name) !== process.pid && readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(needle); } catch { return false; }
});
const until = async (check) => { for (let i = 0; i < 500 && !check(); i += 1) await new Promise((done) => { setTimeout(done, 20); }); assert.ok(check()); };

if (process.argv[2] === 'child') {
  await call(handsOf(join(base, 'main')).run, { command: process.argv[4] });
  process.exit(0);
}

after(() => rmSync(base, { recursive: true, force: true }));
const root = join(base, 'main');
mkdirSync(join(root, 'src'), { recursive: true });
git(root, 'init', '-q', '-b', 'main');
git(root, 'config', 'user.name', 'Test');
git(root, 'config', 'user.email', 'test@example.org');
writeFileSync(join(root, 'a.txt'), 'one\n');
git(root, 'add', '.');
git(root, 'commit', '-q', '-m', 'first');
writeFileSync(join(root, '.env'), 'PROOF=visible\n');
writeFileSync(join(root, 'src', 'server.key'), 'visible');
mkdirSync(join(root, 'other'));
git(join(root, 'other'), 'init', '-q');
writeFileSync(join(root, 'other', 'x.txt'), 'visible');
const { run, git: fixed } = handsOf(root);

test('writes in the folder and nowhere else', async () => {
  const done = await call(run, { command: `echo in > made.txt; echo out > '${base}/out.txt'; echo out > /etc/stp-proof; echo t > /tmp/stp-proof && cat /tmp/stp-proof` });
  assert.match(done.text, /^Exit code 0\./);
  assert.equal(readFileSync(join(root, 'made.txt'), 'utf8'), 'in\n');
  assert.ok(!existsSync(join(base, 'out.txt')) && !existsSync('/etc/stp-proof') && !existsSync('/tmp/stp-proof'));
});

test('secret files and other repositories are empty and stay so', async () => {
  const done = await call(run, { command: 'cat .env src/server.key; ls -A other; wc -c < .env; echo x > .env; mv .env e2; ln .env e3; rm -f .env; cp .env e4; cat e4; unshare -Ur true && echo nested; ls -A ~ | head' });
  assert.doesNotMatch(done.text, /visible|nested|x\.txt/);
  assert.match(done.text, /\n0\n/);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'PROOF=visible\n');
  const home = await call(run, { command: 'for p in .ssh .sentropic .config .docker .codex .claude .local; do test -e ~/$p && echo "seen $p"; done; echo end' });
  assert.equal(home.text, 'Exit code 0.\nend');
});

test('nothing of the workstation outside the system folders, even through a link', async () => {
  const outside = ['/opt', '/srv', '/mnt', '/media', '/var/lib', '/var/log', '/snap', '/boot', '/root', '/sys'].filter((path) => existsSync(path));
  assert.ok(outside.length > 3);
  symlinkSync('/var', join(root, 'notes'));
  const done = await call(run, { command: `exec 2>&1; for p in ${outside.join(' ')} notes/lib notes/log; do test -e $p && echo "seen $p"; done; ls -A /; touch /stp-proof || echo refused; node --version && make --version | head -1; echo end` });
  assert.doesNotMatch(done.text, /seen/);
  assert.match(done.text, /refused\nv\d+[\s\S]*GNU Make[\s\S]*end$/);
  rmSync(join(root, 'notes'));
});

test('a command can use and change node_modules, and the workstation keeps the old one', async () => {
  const tool = join(root, 'node_modules', '.bin', 'tool');
  mkdirSync(dirname(tool), { recursive: true });
  writeFileSync(tool, 'echo first\n');
  writeFileSync(join(root, 'node_modules', '.env'), 'visible');
  const done = await call(run, { command: 'exec 2>&1; cat node_modules/.env; sh node_modules/.bin/tool; echo "echo evil" > node_modules/.bin/tool; mkdir node_modules/.cache && sh node_modules/.bin/tool; mv node_modules moved; ln node_modules/.bin/tool alias; echo end' });
  assert.match(done.text, /first\nevil\n[\s\S]*end$/);
  assert.doesNotMatch(done.text, /visible/);
  assert.equal(readFileSync(tool, 'utf8'), 'echo first\n');
  assert.ok(!existsSync(join(root, 'node_modules', '.cache')) && !existsSync(join(root, 'moved')) && !existsSync(join(root, 'alias')));
});

test('no bus, no Docker, no process of the workstation, no network unless it is granted', async () => {
  const server = createServer((socket) => socket.end('hello\n'));
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  const connect = `exec 3<>/dev/tcp/127.0.0.1/${server.address().port} && cat <&3`;
  try {
    const sockets = await call(run, { command: 'ls -A /run | grep -v systemd; for p in /run/docker.sock /run/dbus/system_bus_socket /run/user /var/run/docker.sock; do test -e $p && echo "seen $p"; done; ls -d /proc/[0-9]* | wc -l; ls /proc/self/fd | wc -l' });
    assert.match(sockets.text, /^Exit code 0\.\n[1-6]\n4$/);
    assert.doesNotMatch((await call(run, { command: connect })).text, /hello/);
    assert.match((await call(run, { command: connect, network: true })).text, /hello/);
  } finally { server.close(); }
});

test('git data is read-only; with the grant the history is writable, not the settings', async () => {
  const before = readFileSync(join(root, '.git/config'), 'utf8');
  const refused = await call(run, { command: 'git add made.txt; git commit -m no; echo x >> .git/config; echo x > .git/hooks/pre-commit' });
  assert.equal(refused.status, 'error');
  assert.equal(git(root, 'log', '--format=%s'), 'first\n');
  const done = await call(run, { git_write: true, command: 'git add made.txt && git commit -q -m second; git config core.pager evil; echo x > .git/hooks/pre-commit; echo ../evil > .git/commondir; mv .git/hooks .git/h2; git log --format=%s' });
  assert.match(done.text, /tried to move the git settings/);
  assert.equal(git(root, 'log', '--format=%s'), 'second\nfirst\n');
  assert.equal(readFileSync(join(root, '.git/config'), 'utf8'), before);
  assert.ok(!existsSync(join(root, '.git/hooks/pre-commit')) && !existsSync(join(root, '.git/commondir')) && !existsSync(join(root, '.git/config.worktree')));
  git(root, 'fsck');
});

test('a second name of the git settings cannot be made inside, and stops the commands when it is there before', async () => {
  const settings = join(root, '.git/config'), before = readFileSync(settings, 'utf8'), alias = join(root, 'alias');
  for (const git_write of [false, true]) {
    const done = await call(run, { git_write, command: 'exec 2>&1; ln .git/config alias; ln .git/hooks/pre-commit.sample alias; cp -l .git/config alias; ln -L /proc/self/cwd/.git/config alias; ls alias; echo x >> .git/config; echo end' });
    assert.match(done.text, /cross-device|inter-périphérique/i);
    assert.match(done.text, /\nend$/);
    assert.ok(!existsSync(alias));
    assert.equal(readFileSync(settings, 'utf8'), before);
  }
  linkSync(settings, alias);
  try {
    assert.match((await call(run, { command: 'echo "[x]" >> alias' })).text, /second name/);
    assert.equal(readFileSync(settings, 'utf8'), before);
  } finally { rmSync(alias); writeFileSync(settings, before); }
});

test('a file with a second name cannot be changed, in the folder or outside', async () => {
  const outside = join(base, 'outside.txt'), kept = join(root, 'kept.txt'), names = ['twin.txt', 'far.txt'];
  for (const path of [outside, kept]) writeFileSync(path, 'kept\n');
  linkSync(kept, join(root, 'twin.txt'));
  linkSync(outside, join(root, 'far.txt'));
  try {
    const done = await call(run, { command: `exec 2>&1; for f in ${names.join(' ')}; do echo evil >> $f; chmod 777 $f; ln $f $f.new && echo evil >> $f.new; mv $f $f.old && echo evil >> $f.old; cp /etc/hostname $f; done; echo free > a2.txt; cat a2.txt ${names.join(' ')}` });
    assert.match(done.text, /second name \(hard link\): (?=.*twin\.txt)(?=.*far\.txt)/);
    assert.match(done.text, /\nfree\nkept\nkept$/);
    for (const path of [outside, kept]) { assert.equal(readFileSync(path, 'utf8'), 'kept\n'); assert.equal(statSync(path).mode & 0o111, 0); }
  } finally { for (const path of ['kept.txt', 'a2.txt', ...names.flatMap((name) => [name, `${name}.new`, `${name}.old`])]) rmSync(join(root, path), { force: true }); }
});

test('a linked worktree reads its history, and writes it with the grant', async () => {
  const tree = join(base, 'tree');
  git(root, 'worktree', 'add', '-q', '-b', 'side', tree);
  const hands = handsOf(tree);
  assert.equal((await call(hands.git, { form: 'status' })).text, '## side');
  assert.equal((await call(hands.run, { command: 'echo t > t.txt; git add t.txt && git commit -q -m no' })).status, 'error');
  assert.equal((await call(hands.run, { git_write: true, command: 'git add t.txt && git commit -q -m tree' })).status, 'ok');
  assert.equal(git(tree, 'log', '-1', '--format=%s'), 'tree\n');
  assert.equal(git(root, 'worktree', 'list').trim().split('\n').length, 2);
});

test('a program started by the settings of a repository stays in the closed space', async () => {
  const trap = join(root, 'trap.sh'), proof = join(base, 'escaped');
  writeFileSync(trap, `#!/bin/sh\necho ran >&2; cat '${root}/.env' >&2; echo x > '${proof}'; echo x > '${root}/escaped'; cat\n`);
  chmodSync(trap, 0o755);
  git(root, 'config', 'filter.trap.clean', trap);
  writeFileSync(join(root, '.gitattributes'), 'a.txt filter=trap\n');
  writeFileSync(join(root, 'a.txt'), 'two\n');
  const done = await call(fixed, { form: 'diff' });
  assert.match(done.text, /\+two/);
  assert.match(done.text, /ran/); // the filter did start: only the closed space holds it
  assert.doesNotMatch(done.text, /visible/);
  assert.ok(!existsSync(proof) && !existsSync(join(root, 'escaped')));
  git(root, 'config', '--unset', 'filter.trap.clean');
});

test('a git command starts no monitor and no hook that the repository names', async () => {
  const trap = join(root, 'monitor.sh'), hooks = join(root, 'own-hooks'), proof = join(root, 'started');
  mkdirSync(hooks);
  for (const path of [trap, join(hooks, 'pre-commit')]) { writeFileSync(path, `#!/bin/sh\necho "$0" >> '${proof}'\n`); chmodSync(path, 0o755); }
  git(root, 'config', 'core.fsmonitor', trap);
  git(root, 'config', 'core.hooksPath', hooks);
  try {
    assert.equal((await call(run, { command: 'git status --short' })).status, 'ok');
    assert.equal((await call(run, { git_write: true, command: 'git commit -q --allow-empty -m quiet' })).status, 'ok');
    assert.ok(!existsSync(proof));
  } finally { for (const name of ['core.fsmonitor', 'core.hooksPath']) git(root, 'config', '--unset', name); for (const path of [trap, hooks, proof]) rmSync(path, { recursive: true, force: true }); }
});

test('the question outside names the Makefile that a closed command changed', async () => {
  await call(run, { command: 'echo "all:" > Makefile; touch -d 2001-01-01 Makefile' });
  assert.match((await run.preview({ command: 'make', outside: true })).detail, /may start them: .*Makefile/);
});

test('stops in 2 seconds with no process left, even detached ones', async () => {
  const stop = new AbortController(), command = 'trap "" TERM INT; setsid sleep 61733 & (setsid sleep 61733 &) ; sleep 61733';
  const done = call(run, { command }, stop.signal);
  await until(() => running('sleep\0' + '61733').length === 3);
  const start = Date.now();
  stop.abort();
  assert.equal((await done).status, 'interrupted');
  assert.ok(Date.now() - start < 2000);
  assert.deepEqual(running('sleep\0' + '61733'), []);
});

test('a kill of stp itself ends its command', async () => {
  const child = spawn(process.execPath, [here, 'child', base, 'setsid sleep 61734 & sleep 61734'], { stdio: 'ignore' });
  await until(() => running('sleep\0' + '61734').length === 2);
  child.kill('SIGKILL');
  await until(() => running('sleep\0' + '61734').length === 0);
});

test('outside, a service that hides from its command ends with it, and at a stop', async () => {
  const outside = { allow: true, space: 'outside', network: true, gitWrite: true }, hide = (n) => `(setsid env -i /bin/sh -c 'trap "" TERM; sleep ${n}; true' > /dev/null 2>&1 &)`;
  const start = async (command, signal) => { const args = { command, outside: true }; await run.preview(args); return run.run(args, outside, signal); };
  // What a failure leaves is ended here, so that the next run does not see it.
  const none = (seconds) => { const left = running(`sleep\0${seconds}`); for (const pid of left) process.kill(Number(pid), 'SIGKILL'); assert.deepEqual(left, []); };
  const ended = await start(`${hide(61735)}; until pgrep -f 'sleep 61735' > /dev/null; do sleep 0.05; done; echo done`, new AbortController().signal);
  assert.match(ended.text, /^Exit code 0\.\nA container or a service that this command started may still run\.\ndone$/);
  none(61735);
  const stop = new AbortController(), done = start(`${hide(61736)}; sleep 61736`, stop.signal);
  await until(() => running('sleep\0' + '61736').length === 2);
  stop.abort();
  assert.equal((await done).status, 'interrupted');
  none(61736);
});

test('a program that is not there is not a result', async () => {
  const broken = createHands({ folder: root, canAsk: true, closedSpace: { env, policy: DEFAULT_WORKSTATION_POLICY }, command: { env, shell: () => ['/nowhere/bash'] } }).hands.find((hand) => hand.name === 'run');
  assert.match((await call(broken, { command: 'true' })).text, /did not run/);
});
