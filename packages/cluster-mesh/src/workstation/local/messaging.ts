import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { ExitDecision, ModuleSpec } from './module-process.js';
import { LocalRefusal } from './server.js';

/** The first `h2a` on the PATH: the same install as the CLIs, whose folders the unit puts there. */
export function findProgram(name: string, path: string | undefined): string | undefined {
  for (const folder of (path ?? '').split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/** The closed exit codes of `h2a mcp-central-serve`: 0 paused, 2 wrong setup, 3 unusable disk, else a crash. */
export function messagingExit(code: number | null): ExitDecision {
  if (code === 0) return { action: 'paused', reason: 'messaging-paused' };
  if (code === 2) return { action: 'stopped', reason: 'messaging-configuration' };
  if (code === 3) return { action: 'stopped', reason: 'messaging-disk-or-permissions' };
  return { action: 'restart' };
}

/** The existing h2a central, unchanged, with the environment of its own unit file. Off by default. */
export function messagingModule(env: Readonly<Record<string, string | undefined>>): ModuleSpec {
  return {
    name: 'messaging',
    signalsReady: false,
    stopGraceMs: 15_000,
    onExit: messagingExit,
    launch: () => {
      const command = findProgram('h2a', env.PATH);
      if (!command) throw new LocalRefusal('messaging-not-installed');
      return {
        command,
        args: ['mcp-central-serve', '--supervised'],
        env: { NODE_OPTIONS: '--max-old-space-size=1024', ...env, H2A_MCP_CENTRAL: '1' },
      };
    },
  };
}
