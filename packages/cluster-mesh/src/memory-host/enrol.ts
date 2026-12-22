// The act that opens the memory: the owner enrols a workspace and its CLIs by a
// code typed at a terminal. Until that code is right, nothing is created on
// disk. Nothing here prints a token or a key.
import { createHash, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { generateConsentConfirmationCode, runConsentPrompt, type ConsentTtyPort } from '../workstation/consent/tty-prompt.js';
import { authorizeContent, authorizedReaders, defaultProviderOf, isProviderId, type AuthorizedReaderV1 } from './content-authorization.js';
import { CLIENT_RIGHTS, clientInstance, issueMandate, LIFECYCLE_RIGHTS, mintToken, OWNER_INSTANCE, ownerTrustBundle } from './credentials.js';
import { ensurePrivateFile, memoryStatePaths, readPrivateFile, writePrivateFile } from './paths.js';
import { isMemoryCliId, isRecording, readEnrolment, tokenDigest, worktreeRootOf, type EnrolledClientV1, type EnrolledWorkspaceV1 } from './registry.js';
import { newDecision, nowOf, updateWorkspace, type OwnerActDeps } from './revoke.js';
import type { MemoryCli } from './wire.js';

/** Not shorter than the retention: the access must not end before what it reads. */
export const DEFAULT_MANDATE_DAYS = 365;
export const DEFAULT_RETENTION_DAYS = 365;
const MAX_MANDATE_DAYS = 366;
const MAX_RETENTION_DAYS = 3_650;
const DAY_MS = 86_400_000;
export interface EnrolRequest {
  readonly workspace: string;
  /** The CLIs to enrol now. Those already enrolled and not named keep their access. */
  readonly clients: readonly { readonly cli: MemoryCli; readonly provider?: string }[];
  readonly mandateDays?: number;
  readonly retentionDays?: number;
  /** Let these CLIs receive the text of the others. Absent: references only. */
  readonly shareText?: boolean;
}
export interface EnrolDeps extends OwnerActDeps {
  /** Opens the controlling terminal; it throws when there is none. */
  readonly openTty: () => ConsentTtyPort;
  readonly timeoutMs?: number;
}
export type EnrolRefusal =
  | 'invalid-cli' | 'invalid-provider' | 'invalid-duration' | 'workspace-not-a-worktree' | 'no-terminal'
  | 'empty-or-enter' | 'code-mismatch' | 'eof' | 'timeout' | 'type-ahead-flush-failed';
export type EnrolOutcome =
  | { readonly ok: true; readonly workspaceId: string; readonly expiresAt: string; readonly clients: readonly MemoryCli[] }
  | { readonly ok: false; readonly reason: EnrolRefusal };
interface CheckedClient { readonly cli: MemoryCli; readonly provider?: string; readonly text: boolean }

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const days = (value: number | undefined, fallback: number, max: number): number | undefined => {
  const chosen = value ?? fallback;
  return Number.isSafeInteger(chosen) && chosen >= 1 && chosen <= max ? chosen : undefined;
};

/** Derived from the path, so that a later enrolment of the same folder finds its journal again. */
export const workspaceIdOf = (root: string): string => {
  const name = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
  return `${name}-${createHash('sha256').update(root, 'utf8').digest('hex').slice(0, 8)}`;
};

const screenText = (root: string, clients: readonly CheckedClient[], mandateDays: number, retentionDays: number, code: string): string => [
  '', `[memory] Record the sessions of this workspace: ${root}`,
  '  Recorded: your requests, your answers in dialogs, and the final answers of the CLIs below.',
  '  Known secret formats are masked. A password typed as an ordinary word is not recognised.',
  `  Kept ${retentionDays} days. Access of the CLIs: ${mandateDays} days.`, '',
  ...clients.map(({ cli, provider, text }) => `  - ${cli} (provider: ${provider ?? 'undeclared'}): ${text
    ? 'receives the TEXT recorded by the other CLIs' : 'receives references only, no text of the other CLIs'}`),
  '', '  Press Enter (or anything else) to REFUSE: nothing is written.', `  To ACCEPT, type the displayed code exactly: ${code}`, '> ',
].join('\n');

/** The consent engine writes the text of the remote control: this port shows ours in its place. */
const showing = (tty: ConsentTtyPort, text: string): ConsentTtyPort => ({
  flushTypeAhead: () => tty.flushTypeAhead(),
  write: () => tty.write(text),
  readLine: (timeoutMs) => tty.readLine(timeoutMs),
  close: () => tty.close?.(),
});

const checkClients = (request: EnrolRequest): readonly CheckedClient[] | EnrolRefusal => {
  const seen = new Set<string>();
  const checked: CheckedClient[] = [];
  for (const { cli, provider = defaultProviderOf(cli) } of request.clients) {
    if (!isMemoryCliId(cli) || seen.has(cli)) return 'invalid-cli';
    if (provider !== undefined && !isProviderId(provider)) return 'invalid-provider';
    seen.add(cli);
    checked.push({ cli, ...(provider === undefined ? {} : { provider }), text: request.shareText === true && provider !== undefined });
  }
  return checked.length === 0 ? 'invalid-cli' : checked;
};

/** Enrol, after the owner typed the displayed code at a terminal. */
export const enrolWorkspace = async (request: EnrolRequest, deps: EnrolDeps): Promise<EnrolOutcome> => {
  const refuse = (reason: EnrolRefusal): EnrolOutcome => ({ ok: false, reason });
  const clients = checkClients(request);
  if (typeof clients === 'string') return refuse(clients);
  const mandateDays = days(request.mandateDays, DEFAULT_MANDATE_DAYS, MAX_MANDATE_DAYS);
  const retentionDays = days(request.retentionDays, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS);
  if (mandateDays === undefined || retentionDays === undefined) return refuse('invalid-duration');
  const root = worktreeRootOf(request.workspace);
  // Exactly the root of a worktree: a sub-folder or a path that could rewrite the screen is not one.
  if (root === undefined || CONTROL.test(root) || !sameFolder(root, request.workspace)) return refuse('workspace-not-a-worktree');
  readEnrolment(deps.stateDir); // an unsafe or damaged state is refused before the question

  let tty: ConsentTtyPort;
  try { tty = deps.openTty(); } catch { return refuse('no-terminal'); }
  const confirmationCode = generateConsentConfirmationCode();
  const consent = await runConsentPrompt(showing(tty, screenText(root, clients, mandateDays, retentionDays, confirmationCode)),
    { sessionLabel: root, source: 'human-rc-line', confirmationCode, ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }) });
  if (!consent.approved) return refuse(consent.reason);
  return writeEnrolment({ root, clients, mandateDays, retentionDays }, deps);
};

const sameFolder = (root: string, folder: string): boolean => {
  const [a, b] = [statSync(root), statSync(folder)];
  return a.dev === b.dev && a.ino === b.ino;
};

const writeEnrolment = (accepted: { readonly root: string; readonly clients: readonly CheckedClient[]; readonly mandateDays: number;
  readonly retentionDays: number }, deps: EnrolDeps): EnrolOutcome => {
  const { root, clients, mandateDays, retentionDays } = accepted;
  const now = nowOf(deps).getTime();
  const [issuedAt, expiresAt] = [now, now + mandateDays * DAY_MS].map((at) => new Date(at).toISOString()) as [string, string];
  const workspaceId = workspaceIdOf(root);
  const paths = memoryStatePaths(deps.stateDir);
  // The state folder and the key of the pseudonyms: a later enrolment keeps the key, and so the sessions already recorded.
  ensurePrivateFile(deps.stateDir, paths.pseudonymKeyFile(workspaceId));
  return updateWorkspace(deps, root, (current) => {
    const keyFile = paths.pseudonymKeyFile(workspaceId);
    if (readPrivateFile(deps.stateDir, keyFile) === '') writePrivateFile(deps.stateDir, keyFile, randomBytes(32).toString('hex'));
    const named = new Set<string>(clients.map(({ cli }) => cli));
    const kept = (current?.clients ?? []).filter(({ cli }) => !named.has(cli));
    const isKept = (kid: string): boolean => kept.some((client) => client.kid === kid);
    const lifecycle = issueMandate({ instance: OWNER_INSTANCE, role: 'PRINCIPAL', workspaceId, rights: LIFECYCLE_RIGHTS, issuedAt, expiresAt });
    // A key that leaves the trust bundle verifies nothing any more: a replaced mandate dies here.
    const keys = [...(current?.trust.bundle.keys ?? []).filter(({ kid }) => isKept(kid)), lifecycle.key];
    const issued = clients.map(({ cli }): EnrolledClientV1 => {
      const mandate = issueMandate({ instance: clientInstance(cli), role: 'CONDUCTOR', workspaceId, rights: CLIENT_RIGHTS, issuedAt, expiresAt });
      const token = mintToken();
      keys.push(mandate.key);
      writePrivateFile(deps.stateDir, paths.tokenFile(workspaceId, cli), token);
      return { cli, tokenSha256: tokenDigest(token), kid: mandate.key.kid, mandate: mandate.carrier, issuedAt, expiresAt };
    });
    const readers: AuthorizedReaderV1[] = [
      ...authorizedReaders(current?.content, workspaceId).filter(({ cli }) => !named.has(cli)),
      ...clients.flatMap(({ cli, provider, text }) => (text && provider !== undefined ? [{ cli, provider, acceptedAt: issuedAt }] : [])),
    ];
    const next: EnrolledWorkspaceV1 = {
      workspaceId, root, retentionDays, lifecycleMandate: lifecycle.carrier, clients: [...kept, ...issued],
      decisions: current !== undefined && isRecording(current) ? current.decisions
        : [...(current?.decisions ?? []), newDecision(true, issuedAt, 'owner-terminal:enrol')],
      trust: { bundle: ownerTrustBundle(keys), revocations: (current?.trust.revocations ?? []).filter(({ kid }) => isKept(kid)) },
      ...(readers.length === 0 ? {} : { content: authorizeContent(workspaceId, readers) }),
    };
    return { next, result: { ok: true, workspaceId, expiresAt, clients: issued.map(({ cli }) => cli) } as const };
  });
};
