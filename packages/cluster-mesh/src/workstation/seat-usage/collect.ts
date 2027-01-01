import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ensurePrivateDirectory } from '../local/paths.js';
import { collectCodex } from './codex.js';
import { parseUsage } from './reports.js';
import { toolCommand, type Binding, type Report, type Tool, type UnavailableReason } from './model.js';

type NativeTool = Exclude<Tool, 'codex' | 'vibe'>;
type Result = { text: string } | { failure: 'timeout' | 'failed' };
type Run = (args: readonly string[], timeout: number) => Promise<Result>;
const noSession = '--no-session-persistence';
const fail = (tool: NativeTool, reason: UnavailableReason, command: string | undefined = toolCommand(tool)): Report => ({ issue: 'unavailable',
  unavailable: { reason, command } });

export async function collectNative(tool: NativeTool, run: Run, now: () => number): Promise<Report> {
  const args = tool === 'claude' ? ['-p', '/usage', '--strict-mcp-config'] : ['usage'];
  const timeout = tool === 'claude' ? 90_000 : 15_000;
  if (tool === 'claude') {
    const help = await run(['--help'], 15_000);
    if (!('text' in help)) return fail(tool, help.failure, 'claude --help');
    if (/(?:^|\s)--no-session-persistence(?=\s|,|$)/m.test(help.text)) args.push(noSession);
  }
  let report = await run(args, timeout);
  if (tool === 'claude' && 'failure' in report && report.failure === 'timeout') report = await run(args, timeout);
  if (!('text' in report)) return fail(tool, report.failure);
  const cells = parseUsage(tool, report.text, now());
  return cells.length ? { cells } : fail(tool, 'not-understood');
}

function executable(tool: NativeTool, pathValue: string, uid: number): string | null {
  for (const folder of pathValue.split(':').filter(isAbsolute)) {
    const candidate = join(folder, tool);
    try {
      lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const path = realpathSync(candidate);
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o6002) !== 0) throw new Error('Unsafe executable');
    accessSync(path, constants.X_OK);
    return path;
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

function runInFreshDirectory(file: string, prefix: string, env: NodeJS.ProcessEnv): Run {
  return async (args, timeout) => {
    const cwd = mkdtempSync(prefix);
    try {
      return await runNative(file, cwd, env)(args, timeout);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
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
  try {
    const file = executable(tool, childEnv.PATH!, uid);
    if (!file) return fail(tool, 'not-installed');
    if (tool === 'claude') {
      const parent = join(stateDir, 'seat-usage-claude');
      ensurePrivateDirectory(parent, uid);
      // Refresh holds the per-tool lock while collecting, including cleanup.
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && /^attempt-[a-zA-Z0-9]{6}$/.test(entry.name)) {
          rmSync(join(parent, entry.name), { recursive: true, force: true });
        }
      }
      return await collectNative(tool, runInFreshDirectory(file, join(parent, 'attempt-'), childEnv), now);
    }
    return await collectNative(tool, runInFreshDirectory(file, join(tmpdir(), 'mesh-usage-'), childEnv), now);
  } catch {
    return fail(tool, 'failed');
  }
}
