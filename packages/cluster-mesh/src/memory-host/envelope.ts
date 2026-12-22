// From one hook message to one engram session event. Native session ids and
// folders never leave this module: they become keyed pseudonyms, which nobody
// can recompute without the key of the workspace.
import { createHash, createHmac } from 'node:crypto';
import type { deriveSessionFrontIdempotencyKey, RawSessionEventEnvelope } from '@sentropic/engram/session-front-contracts';
import type { SessionCallerRefV1 } from '../memory/session-binding.js';
import type { VerifiedH2AMandateV1 } from '../runtime/h2a-mandate-verifier.js';
import { isMemoryCliId, WORKSTATION_TENANT, type EnrolledWorkspaceV1 } from './registry.js';
import type { HookMessageV1 } from './wire.js';

export const HOOK_MESSAGE_SCHEMA = 'sentropic.memory-hook/v1';
export const MAX_TEXT_BYTES = 65_536;
/** Time given to one commit, from the moment the host reads the message. */
const COMMIT_BUDGET_MS = 30_000;
const DAY_MS = 86_400_000;

/** The moments that carry a text to record; the others open, resume or end a session. */
export type RecordedMoment = 'owner-text' | 'owner-answer' | 'final-answer';
const RECORDED: ReadonlySet<string> = new Set<RecordedMoment>(['owner-text', 'owner-answer', 'final-answer']);
const SILENT: ReadonlySet<string> = new Set(['start', 'compacted', 'end']);
export const isRecordedMoment = (moment: HookMessageV1['moment']): moment is RecordedMoment => RECORDED.has(moment);

const MESSAGE_KEYS: ReadonlySet<string> = new Set(['schemaVersion', 'cli', 'moment', 'sessionId', 'startFolder', 'text', 'masked']);
const isShortText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');

/** Check a message as it arrived. Undefined: it does not follow the format. */
export const readHookMessage = (value: unknown): HookMessageV1 | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  const { moment, text } = message;
  if (Object.keys(message).some((key) => !MESSAGE_KEYS.has(key)) || message.schemaVersion !== HOOK_MESSAGE_SCHEMA || !isMemoryCliId(message.cli)
    || typeof moment !== 'string' || !isShortText(message.sessionId, 512) || !isShortText(message.startFolder, 4_096)
    || !Number.isSafeInteger(message.masked) || (message.masked as number) < 0) return undefined;
  const recorded = RECORDED.has(moment);
  if (!recorded && !SILENT.has(moment)) return undefined;
  if (recorded ? typeof text !== 'string' || text.trim().length === 0 || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES : text !== undefined) return undefined;
  return message as unknown as HookMessageV1;
};

/** The text as engram stores it: NFC, with a replacement for a broken surrogate pair. Its digest is taken on this form. */
export const storedText = (text: string): string =>
  text.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd').normalize('NFC');
export const textDigest = (text: string): `sha256:${string}` => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;

export interface Pseudonyms {
  session(cli: string, sessionId: string): string;
  worktree(root: string): string;
  actor(name: string): string;
  clone(root: string): string;
}
export const createPseudonyms = (key: string): Pseudonyms => {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('the pseudonym key of the workspace is not usable');
  const secret = Buffer.from(key, 'hex');
  const of = (...parts: readonly string[]): string => createHmac('sha256', secret).update(JSON.stringify(parts), 'utf8').digest('hex');
  return Object.freeze({
    session: (cli: string, sessionId: string) => `sess_pseudo:${of('session', cli, sessionId)}`,
    worktree: (root: string) => `wt:${of('worktree', root)}`,
    actor: (name: string) => `actor_pseudo:${of('actor', name)}`,
    clone: (root: string) => `clone:${of('clone', root)}`,
  });
};

/** One turn of a session as an engram event, under the verified mandate of its CLI. */
export const sessionEventOf = (input: {
  readonly workspace: EnrolledWorkspaceV1; readonly session: SessionCallerRefV1; readonly pseudonyms: Pseudonyms;
  readonly mandate: VerifiedH2AMandateV1; readonly cli: string; readonly moment: RecordedMoment;
  readonly text: string; readonly entryId: string; readonly ordinal: number; readonly now: Date;
  readonly deriveKey: typeof deriveSessionFrontIdempotencyKey;
}): RawSessionEventEnvelope => {
  const { workspace, session, pseudonyms, mandate, cli, moment, text, entryId, ordinal, now } = input;
  const fromOwner = moment !== 'final-answer';
  const after = (ms: number): string => new Date(now.getTime() + ms).toISOString();
  return {
    schemaVersion: 'engram.session-event/v1',
    idempotencyKey: input.deriveKey({ sourceKind: 'session-entry', sourceId: `${session.sessionPseudoId}/${entryId}` }),
    tenantId: WORKSTATION_TENANT, workspaceId: workspace.workspaceId, ...session,
    cloneId: pseudonyms.clone(workspace.root), actorPseudoId: pseudonyms.actor(fromOwner ? 'owner' : cli), mandateRef: mandate,
    purposeRef: 'memory.capture.session/v1',
    // What the owner admitted from a turn outlives the turn: only the turn itself expires.
    retention: { derivative_rule: 'retain', expires_at: after(workspace.retentionDays * DAY_MS) },
    occurredAt: now.toISOString(), deadlineAt: after(COMMIT_BUDGET_MS),
    payload: { kind: 'speech_turn', speakerRole: fromOwner ? 'owner' : 'assistant', hostId: cli, deliveryPath: 'push-hook',
      sessionCitation: { sessionId: session.sessionPseudoId, entryId, ordinal, contentDigest: textDigest(text) },
      boundedTurnText: text, triggerTurnSweep: false },
    // Never the token: engram asks for a reference, and the host has already verified the caller.
    authorization: { credential: `memory-host:${cli}` },
  } as unknown as RawSessionEventEnvelope;
};
