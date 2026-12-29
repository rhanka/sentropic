import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { runScheduledTaskByIdInternal } from '../../dist/runner.js';

const allowedScript = process.argv[2];
const taskId = process.argv[3];
if (!allowedScript || !taskId) {
  process.stderr.write('usage: ci-runner.mjs <allowedScript> <taskId>\n');
  process.exit(2);
}
// A stop that arrives after the lock and before the child: systemd has sent SIGTERM once the unit is deactivating.
const unit = `sentropic-task-${taskId}.service`;
const systemctl = (...args) => execFileSync('systemctl', ['--user', ...args, '--', unit], { encoding: 'utf8' }).trim();
const stopEarly = () => {
  systemctl('stop', '--no-block');
  while (systemctl('show', '--property=ActiveState', '--value') !== 'deactivating');
};
const res = await runScheduledTaskByIdInternal(
  taskId,
  {
    allowedBins: [realpathSync(process.execPath)],
    allowedScripts: [realpathSync(allowedScript)],
  },
  { hostPidGuard: () => {}, ...(taskId === 'ci-stop-early' && { hooks: { beforePreSpawnRewrite: stopEarly } }) },
);
if (res.error) process.stderr.write(`[local-scheduler] ${res.error.code}: ${res.error.message}\n`);
process.exitCode = res.exitCode;
