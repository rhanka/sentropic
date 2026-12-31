import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ensurePrivateDirectory } from '../local/paths.js';
import { collectCodex } from './codex.js';
import { parseUsage } from './reports.js';
import type { Binding, Report, Tool } from './model.js';

type NativeTool = Exclude<Tool, 'codex' | 'vibe'>;
type Result = { text: string } | { failure: 'timeout' | 'failed' };
type Run = (args: readonly string[], timeout: number) => Promise<Result>;
const noSession = '--no-session-persistence';

export async function collectNative(tool: NativeTool, run: Run, now: () => number): Promise<Report> {
  const args = tool === 'claude' ? ['-p', '/usage', '--strict-mcp-config'] : ['usage'];
  const timeout = tool === 'claude' ? 90_000 : 15_000;
  if (tool === 'claude') {
    const help = await run(['--help'], 15_000);
    if (!('text' in help)) return { issue: 'unavailable' };
    if (/(?:^|\s)--no-session-persistence(?=\s|,|$)/m.test(help.text)) args.push(noSession);
  }
  let report = await run(args, timeout);
  if (tool === 'claude' && 'failure' in report && report.failure === 'timeout') report = await run(args, timeout);
  if (!('text' in report)) return { issue: 'unavailable' };
  const cells = parseUsage(tool, report.text, now());
  return cells.length ? { cells } : { issue: 'unavailable' };
}

function executable(tool: NativeTool, pathValue: string, uid: number): string | null {
  for (const folder of pathValue.split(':').filter(isAbsolute)) {
    try {
      const path = realpathSync(join(folder, tool));
      const stat = lstatSync(path);
      if (!stat.isFile() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o6002) !== 0) return null;
      accessSync(path, constants.X_OK);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return null;
}

function runNative(file: string, cwd: string, env: NodeJS.ProcessEnv): Run {
  return (args, timeout) => new Promise<Result>((resolve) => {
    const child = execFile(file, [...args], {
      cwd, env, timeout, maxBuffer: 64 * 1024, killSignal: 'SIGKILL', encoding: 'utf8',
    }, (error, stdout) => {
      if (error) resolve({ failure: error.killed && error.signal === 'SIGKILL' && !error.code ? 'timeout' : 'failed' });
      else resolve({ text: stdout });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

export async function collect(tool: Exclude<Tool, 'vibe'>, binding: Binding, cursor: number,
  home: string, uid: number, now: () => number, env: NodeJS.ProcessEnv, stateDir: string): Promise<Report> {
  if (tool === 'codex') return collectCodex(home, uid, now(), binding.since, cursor);
  const childEnv: NodeJS.ProcessEnv = { HOME: home, PATH: env.PATH ?? `${join(home, '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    NO_COLOR: '1', MUSE_NO_AUTO_UPDATE: '1', DISABLE_AUTOUPDATER: '1' };
  for (const [name, value] of Object.entries(env)) {
    if (/^(?:XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|LANG|LANGUAGE|LC_[A-Z_]+)$/.test(name) &&
        !/key|token|secret|password/i.test(name)) childEnv[name] = value;
  }
  const file = executable(tool, childEnv.PATH!, uid);
  if (!file) return { issue: 'unavailable' };
  try {
    if (tool === 'claude') {
      const cwd = join(stateDir, 'seat-usage-claude');
      ensurePrivateDirectory(cwd, uid);
      if (readdirSync(cwd).length) return { issue: 'unavailable' };
      return await collectNative(tool, runNative(file, cwd, childEnv), now);
    }
    const cwd = mkdtempSync(join(tmpdir(), 'mesh-usage-'));
    try {
      return await collectNative(tool, runNative(file, cwd, childEnv), now);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  } catch {
    return { issue: 'unavailable' };
  }
}
