// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { rename, rm, writeFile } from 'node:fs/promises';
import { bootId, checkServiceDirectory, processStart } from './gateway.js';
import { startStpModelService } from './service.js';

const folder = process.argv[2];
if (!folder) throw new Error('The stp service directory is required');
const configuredIdle = Number(process.argv[3] ?? 300_000);
const idleMs = Number.isSafeInteger(configuredIdle) && configuredIdle >= 0 ? Math.max(100, configuredIdle) : 300_000;
const boot = bootId();
const endpointFile = join(folder, 'endpoint');
const temporary = join(folder, `endpoint.${randomUUID()}`);
let terminating = false;
let stop: (() => Promise<void>) | undefined;
process.on('SIGINT', () => {});
process.on('SIGTERM', () => {
  terminating = true;
  void stop?.().catch(() => { process.exitCode = 1; });
});

function hasClients(): boolean {
  let names: string[];
  try {
    checkServiceDirectory(folder);
    names = readdirSync(folder);
  } catch { return false; }
  let live = false;
  for (const name of names) {
    const match = /^\.client\.([0-9a-f-]+)\.(\d+)\.(\d+)\.[0-9a-f-]+$/.exec(name);
    if (!match) continue;
    const path = join(folder, name);
    try {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) continue;
      if (match[1] === boot && processStart(Number(match[2])) === Number(match[3])) live = true;
      else unlinkSync(path);
    } catch { /* An unreadable lease cannot establish a live client. */ }
  }
  return live;
}

try {
  checkServiceDirectory(folder);
  const service = await startStpModelService(folder);
  let published = false;
  let stopping: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const close = () => stopping ??= (async () => {
    clearInterval(timer);
    const drained = service.drain();
    try { if (published) await rm(endpointFile, { force: true }); }
    finally {
      try { await drained; }
      finally { await service.stop(); }
    }
  })();
  try {
    if (!terminating) {
      await writeFile(temporary, service.endpoint, { mode: 0o600, flag: 'wx' });
      await rename(temporary, endpointFile);
      published = true;
    }
  } catch (error) {
    await close();
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  stop = close;
  if (terminating) await close();
  else {
    let idleSince = Date.now();
    timer = setInterval(() => {
      const now = Date.now();
      if (hasClients()) { idleSince = now; return; }
      if (now - idleSince < idleMs || !service.isIdleSince(now - idleMs)) return;
      if (hasClients()) { idleSince = now; return; }
      void close().catch(() => { process.exitCode = 1; });
    }, Math.min(idleMs, 250)).unref();
  }
} catch {
  process.exitCode = 1;
}
