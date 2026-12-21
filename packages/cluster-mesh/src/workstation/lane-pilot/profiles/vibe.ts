import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CompiledInvocation, HeadlessHarnessPatch, LockedInvocationContext, LockedProcessProfile, PipeInspectionResult } from '../types.js';

export const VIBE_CLEAN_CONFIG_TOML = 'enable_mcp = false\nmcp_servers = []\n';
const VIBE_MODEL_RE = /"model"\s*:\s*"([A-Za-z0-9._-]+)"/;
const MISTRAL_KEY_RE = /^(?:export\s+)?MISTRAL_API_KEY\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/m;

export function resolveVibeBinary(hostEnv: Readonly<Record<string, string | undefined>> = process.env, exists: (p: string) => boolean = existsSync): string {
  const candidates = [
    ...(hostEnv['HOME'] ? [join(hostEnv['HOME'], '.local', 'bin', 'vibe')] : []),
    '/usr/local/bin/vibe',
    '/usr/bin/vibe',
  ];
  return candidates.find((p) => exists(p)) ?? 'vibe';
}

/** Read ONLY `MISTRAL_API_KEY` from an owner-readable env file (never injects whole file). */
export function readMistralApiKeyFromEnvFile(envFile: string | undefined): string | undefined {
  if (!envFile || !existsSync(envFile)) return undefined;
  try {
    const match = MISTRAL_KEY_RE.exec(readFileSync(envFile, 'utf8'));
    const val = match?.[1] ?? match?.[2] ?? match?.[3];
    return val && val.length > 0 ? val : undefined;
  } catch { return undefined; }
}

/**
 * Verify `/proc/<pid>/cmdline` carries `--model <expected>` when vibe 3.2.7 streaming output
 * omits a model banner (Carbon v2 D3 / Opus v2 MINOR).
 */
export function verifyVibeCmdlineModel(
  pid: number,
  expectedModel: string,
  readCmdline: (p: number) => string = (p) => readFileSync(`/proc/${p}/cmdline`, 'utf8'),
): boolean {
  try {
    const tokens = readCmdline(pid).split('\0').filter(Boolean);
    const idx = tokens.indexOf('--model');
    return idx >= 0 && tokens[idx + 1] === expectedModel;
  } catch { return false; }
}

/**
 * Locked `vibe` process profile (Python front-end 3.2.7):
 * uses only verified flags from vibe-headless.ts (omits unverified `--trust` and `--max-turns`).
 */
export function createVibeProcessProfile(opts: {
  readonly resolveBinary?: (env: Readonly<Record<string, string | undefined>>) => string;
} = {}): LockedProcessProfile {
  return {
    profile: 'vibe',
    defaultIdleTimeoutMs: 120_000,
    compileInvocation(ctx: LockedInvocationContext, patch: HeadlessHarnessPatch): CompiledInvocation {
      const binary = (opts.resolveBinary ?? resolveVibeBinary)(ctx.hostEnv);
      const timeLimitSec = Math.max(1, Math.floor(ctx.maxDurationMs / 1_000));
      const args = [
        '--prompt-file', ctx.promptFile,
        '--model', ctx.model,
        ...(ctx.effort ? ['--thinking', ctx.effort] : []),
        '--workdir', ctx.worktree,
        '--auto-approve',
        '--output', 'streaming',
        '--time-limit', String(timeLimitSec),
      ];
      const apiKey = ctx.hostEnv['MISTRAL_API_KEY'] || readMistralApiKeyFromEnvFile(patch.envFile);
      return {
        binary,
        fixedSafetyArgs: args,
        envAdditions: {
          VIBE_ACTIVE_MODEL: ctx.model,
          VIBE_ENABLE_MCP: 'false',
          ...(apiKey ? { MISTRAL_API_KEY: apiKey } : {}),
        },
        copyInStateHomeRel: [],
        ephemeralCacheHomeRel: ['.npm', '.cache/sentropic-probe'],
        roHomeFiles: [{ homeRelDst: '.vibe/config.toml', mode: 0o400, content: VIBE_CLEAN_CONFIG_TOML }],
        tmpfsHomeRel: ['.vibe/managed_config_cache.json'],
      };
    },
    inspectPipeChunk(stream: 'stdout' | 'stderr', chunk: string): PipeInspectionResult {
      if (stream !== 'stdout') return {};
      const m = VIBE_MODEL_RE.exec(chunk);
      return m?.[1] ? { observedModel: m[1] } : {};
    },
  };
}
