// kill-agent.mjs <exchange folder> <tool>
// Kills the agent of h2a of this sandbox as soon as the fake tool has the next text, before its Return: the phone then never learns
// what became of its text. For `lost` of the walk; to be run by desk.sh, once h2a serves and the tool is shared.
// The workstation has a real agent too. The one of the sandbox is known by the configuration folder on its command line, the folder of the
// HOME (or XDG_CONFIG_HOME) that this script is started with: without exactly one such program, or with the real home, nothing is killed.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [exchange, tool] = process.argv.slice(2);
if (!exchange || !['codex', 'muse', 'vibe', 'claude'].includes(tool)) throw new Error('kill-agent.mjs <exchange folder> codex|muse|vibe|claude');
const folder = join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'), 'sentropic', 'h2a');
if (folder.startsWith(join(userInfo().homedir, '.config') + '/')) throw new Error('this is the real configuration of the account, not the one of a sandbox: nothing was killed');
const ours = (pid) => {
  let words;
  try { words = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return false; }
  return words.includes('__runner-worker') && words[words.indexOf('--config-dir') + 1] === folder;
};
const agents = readdirSync('/proc').filter((name) => /^\d+$/u.test(name) && ours(name)).map(Number);
if (agents.length !== 1) throw new Error(`${agents.length} agents of this sandbox were found, one is wanted: nothing was killed`);

const events = join(exchange, `events-${tool}.jsonl`);
const ready = join(exchange, 'kill-ready');
let read = statSync(events).size;
writeFileSync(ready, '');
try {
  for (const end = Date.now() + 120_000; ; await sleep(2)) {
    if (!existsSync(events) || Date.now() > end) throw new Error('no text came in two minutes: nothing was killed');
    const bytes = readFileSync(events);
    if (bytes.subarray(read).includes('"what":"text"')) break;
    read = Math.max(read, bytes.lastIndexOf('\n') + 1);
  }
  if (!ours(agents[0])) throw new Error('the agent ended by itself: nothing was killed');
  process.kill(agents[0], 'SIGKILL');
  console.log(`the agent of the sandbox was killed at ${new Date().toISOString()}`);
} finally { rmSync(ready, { force: true }); }
