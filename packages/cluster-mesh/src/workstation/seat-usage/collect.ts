import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectCodex } from './codex.js';
import { parseUsage } from './reports.js';
import type { Binding, Report, Tool } from './model.js';

type NativeTool = Exclude<Tool, 'codex' | 'vibe'>;
type Result = { text: string } | { failure: 'timeout' | 'failed' };
type Run = (args: readonly string[], timeout: number) => Promise<Result>;
const commands = {
  agy: { version: '1.6.7', args: ['usage'], timeout: 15_000 },
  muse: { version: '1.5.5', args: ['usage'], timeout: 15_000 },
  claude: { version: '2.1.358', args: ['-p', '/usage', '--strict-mcp-config'], timeout: 90_000 },
};

export async function collectNative(tool: NativeTool, run: Run, now: () => number): Promise<Report> {
  const { args, version, timeout } = commands[tool];
  const output = await run(['--version'], 15_000);
  if (!('text' in output) || !new RegExp(`^(?:${tool}\\s+)?${version.replaceAll('.', '\\.')}(?: \\([a-z ]+\\))?$`, 'i')
    .test(output.text.trim())) return { issue: 'unavailable' };
  let report = await run(args, timeout);
  if (tool === 'claude' && 'failure' in report && report.failure === 'timeout') report = await run(args, timeout);
  if (!('text' in report)) return { issue: 'unavailable' };
  const cells = parseUsage(tool, report.text, now());
  return cells.length ? { cells } : { issue: 'unavailable' };
}

const systemPath = '/usr/local/bin:/usr/bin:/bin';
function executable(tool: NativeTool, home: string, uid: number): string | null {
  for (const folder of [join(home, '.local', 'bin'), ...systemPath.split(':')]) {
    try {
      const path = realpathSync(join(folder, tool));
      const stat = lstatSync(path);
      if (!stat.isFile() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o6022) !== 0) return null;
      accessSync(path, constants.X_OK);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  return null;
}

function runNative(file: string, home: string): Run {
  return async (args, timeout) => {
    const cwd = mkdtempSync(join(tmpdir(), 'mesh-usage-'));
    try {
      return await new Promise<Result>((resolve) => {
        const child = execFile(file, [...args], {
          cwd, timeout, maxBuffer: 64 * 1024, killSignal: 'SIGKILL',
          env: { HOME: home, PATH: systemPath, LANG: 'C.UTF-8', NO_COLOR: '1',
            MUSE_NO_AUTO_UPDATE: '1', DISABLE_AUTOUPDATER: '1' },
          encoding: 'utf8',
        }, (error, stdout) => {
          if (error) resolve({ failure: error.killed && error.signal === 'SIGKILL' && !error.code ? 'timeout' : 'failed' });
          else resolve({ text: stdout });
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end();
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

export async function collect(tool: Exclude<Tool, 'vibe'>, binding: Binding, cursor: number,
  home: string, uid: number, now: () => number): Promise<Report> {
  if (tool === 'codex') return collectCodex(home, uid, now(), binding.since, cursor);
  const file = executable(tool, home, uid);
  if (!file) return { issue: 'unavailable' };
  try {
    return await collectNative(tool, runNative(file, home), now);
  } catch {
    return { issue: 'unavailable' };
  }
}
