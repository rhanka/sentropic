import { uptime } from 'node:os';
import { lstat } from 'node:fs/promises';
import { openFolder } from './live-files.js';
import { join, isAbsolute } from 'node:path';
import { identifyFile, readRange, withFile } from './transcript-file.js';
import { fields } from './claude-record.js';

function folder(env: NodeJS.ProcessEnv) {
  const root = env.XDG_CONFIG_HOME || (env.HOME && env.HOME + '/.config');
  if (root && isAbsolute(root) && !root.split('/').includes('..')) return join(root, 'sentropic', 'pane');
}

let warned = false;
function warnFolder(): undefined {
  if (warned) return;
  warned = true;
  console.warn('Cannot use sentropic/pane. Check directory ownership and mode 0700.');
}

export async function preparePane(env: NodeJS.ProcessEnv) {
  const path = folder(env);
  if (!path) return;
  try { await (await openFolder(path)).close(); }
  catch {
    if (await lstat(path).catch(() => undefined)) warnFolder();
  }
}

export interface PluginFacts {
  mtimeMs: number;
  stop?: number;
  failure?: number;
  interrupt?: number;
  piece?: number;
  tasks?: number;
  crons?: number;
  context?: number;
  quota?: unknown;
}

export async function readPane(env: NodeJS.ProcessEnv, id: string, pid: number, procStart: string): Promise<PluginFacts | undefined> {
  const root = folder(env);
  if (!root || !/^[a-z0-9][a-z0-9-]{7,63}$/i.test(id)) return;
  try {
    const dir = await lstat(root);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o7777) !== 0o700) return warnFolder();
    const file = await identifyFile(join(root, id + '.json'));
    if (!file) return;
    return await withFile(file, async (handle, size, mtimeMs) => {
      if (size >= 500 || ((await handle.stat()).mode & 0o7777) !== 0o600) return;
      const data = fields(JSON.parse((await readRange(handle, 0, size)).toString('utf8')));
      if (data.id !== id || data.pid !== pid) return;
      if (data.procStart !== undefined) {
        if (data.procStart !== procStart) return;
      } else {
        // Linux procfs exposes start time in USER_HZ (100 ticks/s).
        if (!/^\d{1,20}$/.test(procStart) || mtimeMs < Date.now() - uptime() * 1000 + Number(procStart) * 10) return;
      }
      const facts: PluginFacts = { mtimeMs, quota: data.quota };
      for (const key of ['stop', 'failure', 'interrupt', 'piece', 'tasks', 'crons', 'context'] as const) {
        const value = data[key];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) facts[key] = value;
      }
      return facts;
    }) ?? undefined;
  } catch { return; }
}
