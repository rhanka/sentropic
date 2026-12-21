/**
 * Declarative CLI qualification manifests and live-session drift verifiers for
 * Claude (V11), Muse (V12), and generic CLI fallback (Codex / Gemini / agy).
 */

export type QualifiedCliId = 'claude' | 'muse' | 'codex' | 'gemini' | 'agy';

export interface CliQualificationManifest {
  readonly cliId: QualifiedCliId;
  readonly version: string;
  readonly qualified: boolean;
  readonly pinFlag?: string;
  readonly bannedFlags: readonly RegExp[];
  readonly driftRule: 'reconsent-on-session-change' | 'reconsent-always';
  readonly supportsSessionContinuity: boolean;
  readonly notes: string;
}

export const CLAUDE_QUALIFICATION_MANIFEST: CliQualificationManifest = {
  cliId: 'claude',
  version: 'v11',
  qualified: true,
  pinFlag: '--session-id',
  bannedFlags: [
    /^-[^-]*[rc]/,
    /^--(?:resume|continue|fork-session|session-id|from-pr)(?:=|$)/,
  ],
  driftRule: 'reconsent-on-session-change',
  supportsSessionContinuity: true,
  notes: 'V11: --session-id <uuid> pinned at args[0..1]; /clear or /resume session change triggers re-consent.',
};

export const MUSE_QUALIFICATION_MANIFEST: CliQualificationManifest = {
  cliId: 'muse',
  version: 'v12',
  qualified: true,
  pinFlag: 'resume',
  bannedFlags: [/^--last$/, /^--all$/, /^(?:resume|fork|exec|e)$/],
  driftRule: 'reconsent-on-session-change',
  supportsSessionContinuity: true,
  notes: 'V12: resume <uuid> pinned as subcommand and first positional; conversation change triggers re-consent.',
};

export const GENERIC_FALLBACK_MANIFESTS: Readonly<Record<'codex' | 'gemini' | 'agy', CliQualificationManifest>> = {
  codex: {
    cliId: 'codex',
    version: 'generic-v1',
    qualified: false,
    pinFlag: 'resume',
    bannedFlags: [/^--last$/, /^--all$/, /^(?:resume|fork|exec|e)$/],
    driftRule: 'reconsent-always',
    supportsSessionContinuity: false,
    notes: 'Generic fallback: unpinned sessions require fresh consent on every drift.',
  },
  gemini: {
    cliId: 'gemini',
    version: 'generic-v1',
    qualified: false,
    bannedFlags: [/^--(?:resume|continue)(?:=|$)/],
    driftRule: 'reconsent-always',
    supportsSessionContinuity: false,
    notes: 'Generic fallback: unpinned sessions require fresh consent on every drift.',
  },
  agy: {
    cliId: 'agy',
    version: 'generic-v1',
    qualified: false,
    bannedFlags: [/^--(?:resume|continue)(?:=|$)/],
    driftRule: 'reconsent-always',
    supportsSessionContinuity: false,
    notes: 'Generic fallback: unpinned sessions require fresh consent on every drift.',
  },
};

export const CLI_QUALIFICATION_MANIFESTS: Readonly<Record<QualifiedCliId, CliQualificationManifest>> = {
  claude: CLAUDE_QUALIFICATION_MANIFEST,
  muse: MUSE_QUALIFICATION_MANIFEST,
  ...GENERIC_FALLBACK_MANIFESTS,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getCliQualificationManifest(cliId: string): CliQualificationManifest | null {
  return (CLI_QUALIFICATION_MANIFESTS as Record<string, CliQualificationManifest>)[cliId] ?? null;
}

/**
 * Extracts a pinned session/conversation UUID from CLI argv only when the pin
 * sits at args[0..1] and no banned override flag appears before `--`.
 */
export function extractPinnedSessionId(cliId: string, args: readonly string[]): string | undefined {
  const manifest = getCliQualificationManifest(cliId);
  if (!manifest?.pinFlag) return undefined;
  const end = args.indexOf('--');
  const rest = args.slice(2, end < 0 ? undefined : end);
  if (args[0] !== manifest.pinFlag || !UUID_RE.test(args[1] ?? '')) return undefined;
  if (rest.some((arg) => manifest.bannedFlags.some((re) => re.test(arg)))) return undefined;
  return args[1];
}

export interface LiveSessionDriftInput {
  readonly cliId: string;
  readonly consentedSessionId: string;
  readonly consentedThreadId: string;
  readonly observedSessionId: string;
  readonly observedThreadId: string;
  readonly event?: 'steady' | 'clear' | 'resume' | 'restart';
}

export type LiveSessionDriftVerdict =
  | { readonly ok: true; readonly action: 'continue' }
  | { readonly ok: false; readonly action: 'reconsent'; readonly reason: string };

export function verifyLiveSessionDrift(input: LiveSessionDriftInput): LiveSessionDriftVerdict {
  const manifest = getCliQualificationManifest(input.cliId);
  if (!manifest) {
    return { ok: false, action: 'reconsent', reason: 'unknown-cli' };
  }
  const sameSession =
    input.consentedSessionId === input.observedSessionId &&
    input.consentedThreadId === input.observedThreadId;

  if (!sameSession) {
    return {
      ok: false,
      action: 'reconsent',
      reason: input.event === 'clear' || input.event === 'resume' ? `drift-${input.event}` : 'session-changed',
    };
  }
  if (!manifest.supportsSessionContinuity && input.event && input.event !== 'steady') {
    return { ok: false, action: 'reconsent', reason: `unqualified-${input.event}` };
  }
  return { ok: true, action: 'continue' };
}
