// Manual Linux check only. The stp launcher runs an inventory without signing in or starting a turn.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { box, bwrap, executable, home, privateHome, server } from '../../../../src/workstation/agent-terminal/engines/codex-box.ts';
import { authStatus, client, inventory, threadStart, verifyThread } from '../../../../src/workstation/agent-terminal/engines/codex-policy.ts';
import { exchange, lifetime } from '../../../../src/workstation/agent-terminal/engines/program.ts';
import { statOf } from '../../../../src/workstation/agent-terminal/hands/process.ts';

const model = 'gpt-6.2-sol';
async function inventoryOnly(file, state) {
  const life = lifetime({ signal: new AbortController().signal, timeoutMs: 30000 });
  let input, pid, id = 0, threadId;
  const send = frame => input.write(JSON.stringify(frame) + '\n');
  const ask = (method, params) => send({ id: ++id, method, params });
  try {
    await exchange(life, {
      file: bwrap, args: [...box(file, state), ...server], cwd: '/', env: {},
      start(stdin, leader) { input = stdin; pid = leader; ask('initialize', client); },
      read(frame) {
        if (frame.method) {
          if (frame.id != null) send({ id: frame.id, error: { code: -32601, message: 'Method not found' } });
          return;
        }
        assert.equal(frame.id, id);
        assert(!frame.error);
        const { result } = frame;
        if (id === 1) {
          assert.equal(result.codexHome, home);
          send({ method: 'initialized' });
          return ask('getAuthStatus', authStatus);
        }
        if (id === 2) {
          assert.equal(result.authMethod, null);
          return ask('thread/start', threadStart(model, 'Synthetic only.', [
            { name: 'read', description: 'Synthetic', inputSchema: { type: 'object', properties: {} } },
          ]));
        }
        if (id === 3) threadId = verifyThread({ model: { id: model }, receipt: {} }, result);
        else if (id === 4 + inventory.length) {
          assert(result.data.some(entry => entry.id === model));
          process.once('message', () => input.end());
          return process.send(pid);
        } else {
          const entry = inventory[id - 4];
          assert(entry.check(result), entry.method);
        }
        const next = inventory[id - 3];
        if (!next) return ask('model/list', { limit: 100 });
        ask(next.method, next.method === 'plugin/installed' ? {} : { threadId, ...(id === 3 && { limit: 500 }) });
      },
      revoke() {}, finish() { return ''; },
    });
  } finally { life.close(); process.disconnect(); }
}

function tree(pid, entries) {
  const stat = statOf(pid);
  if (!stat || stat.dead || entries.has(pid)) return;
  entries.set(pid, stat.start);
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    let list;
    try { list = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8'); } catch { continue; }
    for (const child of list.trim().split(/\s+/).map(Number)) if (child > 1) tree(child, entries);
  }
}

async function checkExit(file, state, kill) {
  const driver = fork(process.argv[1], [file, state], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(driver, 'exit'), entries = new Map();
  const live = () => [...entries].filter(([pid, start]) => {
    const stat = statOf(pid);
    return stat && !stat.dead && stat.start === start;
  });
  try {
    const [pid] = await Promise.race([once(driver, 'message'), exit.then(() => { throw Error('Inventory did not finish'); })]);
    tree(pid, entries);
    assert(entries.size >= 2, 'expected bubblewrap and the server');
    if (kill) driver.kill('SIGKILL');
    else driver.send('end');
    assert.deepEqual(await exit, kill ? [null, 'SIGKILL'] : [0, null]);
    for (let i = 0; i < 100 && live().length; i++) await pause(20);
    assert.deepEqual(live(), []);
    console.log('PASS inventory and', kill ? 'SIGKILL' : 'EOF', entries.size, 'processes ended');
  } finally {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill('SIGKILL');
    await exit;
    for (const [pid] of live()) try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
  }
}

async function prove(owner) {
  const file = executable(process.env, process.cwd());
  assert(file);
  const root = mkdtempSync('/tmp/stp-codex-proof-'), markers = [];
  try {
    const state = privateHome({ XDG_STATE_HOME: root }, process.cwd());
    const launch = (args) => {
      const result = spawnSync(bwrap, args, { cwd: '/', env: {}, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    };
    launch([...box(file, state), '--version']);
    for (const dir of [owner, process.cwd()]) {
      const path = join(dir, '.stp-marker-' + randomUUID());
      writeFileSync(path, 'hidden', { flag: 'wx', mode: 0o600 });
      markers.push(path);
    }
    // Only this visibility check substitutes dash and supplies its two read-only system libraries.
    const libs = ['/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/libc.so.6'];
    launch([...libs.flatMap(path => ['--ro-bind', path, path]), ...box('/bin/dash', state), '-ec', `
      [ ! -e "$1" ] && [ ! -e "$2" ] || exit 2
      [ "$PWD" = /work ] && [ "$HOME" = /home/stp ] && [ "$CODEX_HOME" = "$HOME" ] || exit 3
      [ ! -e /run/user ] && [ ! -e /bin/sh ] && [ ! -e /usr/bin ] || exit 4
      for dir in /work /tmp /home /etc /; do if (echo x > "$dir/leak") 2>/dev/null; then exit 5; fi; done
      echo ok > "$CODEX_HOME/proof"
    `, 'check', ...markers]);
    assert.equal(readFileSync(join(state, 'proof'), 'utf8'), 'ok\n');
    unlinkSync(join(state, 'proof'));
    console.log('PASS hidden markers and private write');
    for (const kill of [false, true]) await checkExit(file, state, kill);
    assert(!existsSync(join(state, 'auth.json')));
    console.log('Private writes', readdirSync(state));
  } finally {
    for (const path of markers) unlinkSync(path);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.send) await inventoryOnly(...process.argv.slice(2));
else {
  assert.equal(process.argv[2], '--proof');
  await prove(process.argv[3]);
}
