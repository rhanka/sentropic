/**
 * Keeps the private gateway alive as long as one stp uses it, then stops it. A program of its own, so that the gateway
 * ends even when stp is killed. It imports nothing of the package.
 * Arguments: folder, then the command of the gateway.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const [folder, command, ...args] = process.argv.slice(2) as [string, string, ...string[]];
const EVERY_MS = 500, UNUSED_ROUNDS = 4, KILL_AFTER_MS = 2000;

/** A user file is named `<pid>-<start time>`: a process number used again does not count. */
function alive(name: string): boolean {
  const [pid, start] = name.split('-');
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === start;
  } catch { return false; }
}

function used(): boolean {
  let some = false;
  for (const name of readdirSync(join(folder, 'users'))) {
    if (alive(name)) some = true;
    else rmSync(join(folder, 'users', name), { force: true });
  }
  return some;
}

const log = openSync(join(folder, 'gateway.log'), 'a', 0o600);
const gateway = spawn(command, args, { stdio: ['ignore', log, log] });
closeSync(log);

let unused = 0;
const stop = (): void => {
  clearInterval(timer);
  gateway.kill('SIGTERM');
  setTimeout(() => gateway.kill('SIGKILL'), KILL_AFTER_MS).unref();
};
const timer = setInterval(() => {
  try { unused = used() ? 0 : unused + 1; } catch { unused = UNUSED_ROUNDS; }
  if (unused >= UNUSED_ROUNDS) stop();
}, EVERY_MS);
process.on('SIGTERM', stop);
process.on('SIGINT', () => {});
process.on('SIGHUP', () => {});
const end = (): void => {
  // The tokens of the sessions served by this gateway die with it.
  rmSync(join(folder, 'gateway.json'), { force: true });
  rmSync(join(folder, 'home'), { recursive: true, force: true });
  process.exit(0);
};
gateway.once('error', end);
gateway.once('exit', end);
