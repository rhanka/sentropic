// What `doctor` checks without the service: the engine, the privacy of the
// files, and the dates. It reads, repairs nothing and prints no path, token or text.
import { probeCurrentNodeSqliteLine } from '../storage/sqlite/engine.js';
import { readerFactsFor } from './content-authorization.js';
import { memoryStatePaths, MemoryStateUnsafeError, readPrivateFile } from './paths.js';
import { isRecording, readEnrolment, tokenDigest, worktreeRootOf, type EnrolledWorkspaceV1 } from './registry.js';

export interface DoctorLine {
  readonly level: 'ok' | 'warn' | 'fail';
  readonly check: string;
  readonly detail: string;
}
/** A mandate that ends within this time is announced, so that the recall does not stop without notice. */
export const EXPIRY_NOTICE_DAYS = 14;
const DAY_MS = 86_400_000;

const attempt = <T>(check: string, run: () => T): { readonly value: T } | { readonly line: DoctorLine } => {
  try {
    return { value: run() };
  } catch (error) {
    const detail = error instanceof MemoryStateUnsafeError ? `not private (${error.refusal})` : String((error as { code?: unknown }).code ?? 'unreadable');
    return { line: { level: 'fail', check, detail } };
  }
};

const checkWorkspace = (stateDir: string, workspace: EnrolledWorkspaceV1, now: Date): readonly DoctorLine[] => {
  const { workspaceId, root } = workspace;
  const paths = memoryStatePaths(stateDir);
  const lines: DoctorLine[] = [
    isRecording(workspace) ? { level: 'ok', check: `${workspaceId} recording`, detail: `on, kept ${workspace.retentionDays} days` }
      : { level: 'warn', check: `${workspaceId} recording`, detail: 'off' },
    worktreeRootOf(root) === root ? { level: 'ok', check: `${workspaceId} folder`, detail: 'found' }
      : { level: 'fail', check: `${workspaceId} folder`, detail: 'missing, moved, or no longer a git worktree' },
  ];
  const key = attempt(`${workspaceId} pseudonym key`, () => /^[0-9a-f]{64}$/.test(readPrivateFile(stateDir, paths.pseudonymKeyFile(workspaceId)) ?? ''));
  lines.push('line' in key ? key.line : { level: key.value ? 'ok' : 'fail', check: `${workspaceId} pseudonym key`, detail: key.value ? 'present' : 'missing' });
  for (const client of workspace.clients) {
    const check = `${workspaceId} ${client.cli}`;
    if (client.revokedAt !== undefined) {
      lines.push({ level: 'warn', check, detail: 'revoked' });
      continue;
    }
    const token = attempt(check, () => readPrivateFile(stateDir, paths.tokenFile(workspaceId, client.cli)));
    const left = Math.floor((Date.parse(client.expiresAt) - now.getTime()) / DAY_MS);
    const share = readerFactsFor(workspace.content, workspaceId, client.cli).readerContentAuthorized ? 'text' : 'references only';
    lines.push('line' in token ? token.line
      : token.value === null || tokenDigest(token.value) !== client.tokenSha256 ? { level: 'fail', check, detail: 'token missing or replaced: enrol this CLI again' }
      : Date.parse(client.expiresAt) <= now.getTime() ? { level: 'fail', check, detail: 'mandate expired: enrol this CLI again' }
      : { level: left < EXPIRY_NOTICE_DAYS ? 'warn' : 'ok', check, detail: `mandate ends in ${left} days, receives ${share}` });
  }
  return lines;
};

export const diagnoseMemoryState = (stateDir: string, now: Date): readonly DoctorLine[] => {
  const engine = attempt('sqlite', () => probeCurrentNodeSqliteLine().predicate);
  const lines: DoctorLine[] = ['line' in engine ? engine.line : { level: engine.value.qualified ? 'ok' : 'fail', check: 'sqlite',
    detail: engine.value.qualified ? engine.value.engineVersion : engine.value.reason ?? 'refused' }];
  const registry = attempt('enrolment', () => readEnrolment(stateDir));
  if ('line' in registry) return [...lines, registry.line];
  const { workspaces } = registry.value;
  lines.push({ level: workspaces.length === 0 ? 'warn' : 'ok', check: 'enrolment', detail: workspaces.length === 0 ? 'no workspace is enrolled' : `${workspaces.length} workspace` });
  return [...lines, ...workspaces.flatMap((workspace) => checkWorkspace(stateDir, workspace, now))];
};
