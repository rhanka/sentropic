import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeQuotaBlock } from '../profile-gate.js';
import type { CompiledInvocation, HeadlessHarnessPatch, LockedInvocationContext, LockedProcessProfile, PipeInspectionResult } from '../types.js';

/** Ported from h2a-runtime/src/agy-auth.ts (M3: matched strictly on supervisor stderr pipe). */
const AGY_AUTH_RE = /(?:^|\n)(?:Authentication required\. Please visit the URL to log in:|Error: authentication required\. Run 'agy' to log in, then retry\.)(?:\r?\n|$)/i;
const AGY_BANNED_RE = /\b(?:HTTP\s*403|403\s+Forbidden|PERMISSION_DENIED|account\s+(?:has been\s+)?(?:suspended|banned|disabled)|terms\s+of\s+service\s+violation)\b/i;
const AGY_DENIAL_RE = /"type"\s*:\s*"permission_denied"|\btool\s+(?:call\s+|permission\s+)?denied\b|\bwrite\s+denied\b/gi;
const AGY_MODEL_RE = /"model"\s*:\s*"([A-Za-z0-9._-]+)"/;

export function resolveAgyBinary(hostEnv: Readonly<Record<string, string | undefined>> = process.env, exists: (p: string) => boolean = existsSync): string {
  const candidates = [
    ...(hostEnv['HOME'] ? [join(hostEnv['HOME'], '.local', 'bin', 'agy')] : []),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
  return candidates.find((p) => exists(p)) ?? 'agy';
}

export function createAgyProcessProfile(opts: {
  readonly resolveBinary?: (env: Readonly<Record<string, string | undefined>>) => string;
} = {}): LockedProcessProfile {
  return {
    profile: 'agy',
    defaultIdleTimeoutMs: 180_000,
    compileInvocation(ctx: LockedInvocationContext, patch: HeadlessHarnessPatch): CompiledInvocation {
      const binary = (opts.resolveBinary ?? resolveAgyBinary)(ctx.hostEnv);
      const args = [
        '--model', ctx.model,
        '--dangerously-skip-permissions',
        '--print-timeout', '0',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
      ];
      if (patch.agyTrustedWorkspace) {
        const canonicalWt = existsSync(ctx.worktree) ? realpathSync(ctx.worktree) : ctx.worktree;
        const canonicalTrusted = existsSync(patch.agyTrustedWorkspace) ? realpathSync(patch.agyTrustedWorkspace) : patch.agyTrustedWorkspace;
        if (canonicalTrusted !== canonicalWt) {
          throw new Error('agyTrustedWorkspace must equal the canonical worktree path');
        }
        args.push('--settings', JSON.stringify({ trustedWorkspaces: [canonicalTrusted] }));
      }
      return {
        binary,
        fixedSafetyArgs: args,
        stdinPayload: ctx.promptText,
        envAdditions: {},
        // N1: copied into runTmp per lane and discarded on exit; host CLI state is never mounted RW.
        copyInStateHomeRel: ['.config/antigravity', '.gemini/antigravity-cli'],
        ephemeralCacheHomeRel: ['.npm', '.cache/ms-playwright', '.cache/sentropic-probe'],
        roHomeFiles: [],
        tmpfsHomeRel: [],
      };
    },
    inspectPipeChunk(stream: 'stdout' | 'stderr', chunk: string): PipeInspectionResult {
      const denials = chunk.match(AGY_DENIAL_RE)?.length ?? 0;
      const modelMatch = stream === 'stdout' ? AGY_MODEL_RE.exec(chunk) : null;
      if (stream === 'stderr' && AGY_BANNED_RE.test(chunk)) {
        return { fatalCode: 'agy-account-banned', quotaBlockReason: 'agy-account-banned', denialsDelta: denials };
      }
      if (stream === 'stderr' && AGY_AUTH_RE.test(chunk)) {
        return { fatalCode: 'agy-auth-required', quotaBlockReason: 'agy-auth-required', denialsDelta: denials };
      }
      return {
        ...(modelMatch?.[1] ? { observedModel: modelMatch[1] } : {}),
        ...(denials > 0 ? { denialsDelta: denials } : {}),
      };
    },
  };
}

/** M3: write `quota-block` and emit a single deduped notice under `<stateDir>/notices/`. */
export function triggerAgyQuotaBlockOnce(input: {
  readonly stateDir: string;
  readonly gateDir: string;
  readonly code: 'agy-auth-required' | 'agy-account-banned';
  readonly runId: string;
}): boolean {
  writeQuotaBlock(input.gateDir, input.code);
  const noticesDir = join(input.stateDir, 'notices');
  mkdirSync(noticesDir, { recursive: true, mode: 0o700 });
  const marker = join(noticesDir, `agy-${input.code}.json`);
  if (existsSync(marker)) {
    try {
      const existing = JSON.parse(readFileSync(marker, 'utf8')) as { active?: boolean };
      if (existing.active) return false;
    } catch { /* overwrite malformed marker */ }
  }
  const tmp = `${marker}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ active: true, profile: 'agy', code: input.code, runId: input.runId, createdAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  renameSync(tmp, marker);
  return true;
}
