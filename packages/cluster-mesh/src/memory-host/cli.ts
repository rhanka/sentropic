// The commands of the memory, for the program of the one local service. This
// module reads no environment, opens no socket and starts nothing: the caller
// gives the state folder, the terminal, the output and the way to reach the service.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openPosixControllingTty } from '../workstation/consent/tty-posix.js';
import type { ConsentTtyPort } from '../workstation/consent/tty-prompt.js';
import { diagnoseMemoryState, type DoctorLine } from './doctor.js';
import { enrolWorkspace } from './enrol.js';
import type { MemoryHostRequest, MemoryHostStatus } from './host-contract.js';
import { isRecording, readEnrolment, resolveHookAccess } from './registry.js';
import { disableWorkspace, revokeClient } from './revoke.js';
import type { HookMessageV1, HookReplyV1 } from './wire.js';

export interface MemoryCliDeps {
  readonly stateDir: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly clock?: () => Date;
  readonly openTty?: () => ConsentTtyPort;
  /** Ask the running service. It rejects when the service does not answer. */
  readonly callService?: (request: MemoryHostRequest) => Promise<unknown>;
  /** What the service says of its memory module, from another process: the memory cannot answer while it loads.
   * The `state` of its status, or `degraded` when that flag is set on a module that is not serving. */
  readonly moduleState?: () => Promise<string | undefined>;
}
export type MemoryCommand = (args: readonly string[], deps: MemoryCliDeps) => Promise<number>;

const [DONE, REFUSED, USAGE] = [0, 1, 2];
class UsageError extends Error {}

const read = (args: readonly string[], names: readonly string[], flags: readonly string[] = []): Readonly<Record<string, string | boolean | undefined>> => {
  try {
    return parseArgs({ args: [...args], strict: true, allowPositionals: false, options: Object.fromEntries([
      ...names.map((name) => [name, { type: 'string' as const }]), ...flags.map((name) => [name, { type: 'boolean' as const }])]) }).values as Record<string, string | boolean | undefined>;
  } catch {
    throw new UsageError(); // the parser quotes the arguments: its message is not repeated
  }
};
const text = (value: string | boolean | undefined): string => {
  if (typeof value !== 'string' || value.length === 0) throw new UsageError();
  return value;
};
const wholeNumber = (value: string | boolean | undefined): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value)) throw new UsageError();
  return Number(value);
};
const now = (deps: MemoryCliDeps): Date => (deps.clock ?? (() => new Date()))();
const refuse = (deps: MemoryCliDeps, reason: string): number => { deps.err(`Refused: ${reason}. Nothing was written.`); return REFUSED; };

const enrol: MemoryCommand = async (args, deps) => {
  const values = read(args, ['workspace', 'cli', 'days', 'retention-days'], ['share-text']);
  const [mandateDays, retentionDays] = [wholeNumber(values.days), wholeNumber(values['retention-days'])];
  const clients = text(values.cli).split(',').map((entry) => {
    const [cli = '', provider, ...rest] = entry.split('=');
    if (rest.length > 0) throw new UsageError();
    return { cli, ...(provider === undefined ? {} : { provider }) };
  });
  const outcome = await enrolWorkspace({ workspace: resolve(text(values.workspace)), clients, shareText: values['share-text'] === true,
    ...(mandateDays === undefined ? {} : { mandateDays }), ...(retentionDays === undefined ? {} : { retentionDays }) },
  { stateDir: deps.stateDir, openTty: deps.openTty ?? openPosixControllingTty, ...(deps.clock === undefined ? {} : { clock: deps.clock }) });
  if (!outcome.ok) return refuse(deps, outcome.reason);
  deps.out(`Enrolled ${outcome.workspaceId}: ${outcome.clients.join(', ')}. Access ends on ${outcome.expiresAt}.`);
  return DONE;
};

const revoke: MemoryCommand = async (args, deps) => {
  const { cli, workspace } = read(args, ['cli', 'workspace']);
  const outcome = revokeClient({ cli: text(cli), ...(workspace === undefined ? {} : { workspace: text(workspace) }) }, deps);
  if (!outcome.ok) return refuse(deps, outcome.reason);
  deps.out(`Revoked ${text(cli)} in ${outcome.workspaceId}. The other CLIs keep their access.`);
  return DONE;
};

const disable: MemoryCommand = async (args, deps) => {
  const { workspace } = read(args, ['workspace']);
  const outcome = disableWorkspace(workspace === undefined ? {} : { workspace: text(workspace) }, deps);
  if (!outcome.ok) return refuse(deps, outcome.reason);
  deps.out(`Recording is off in ${outcome.workspaceId}. What was recorded stays on disk.`);
  return DONE;
};

const askStatus = async (deps: MemoryCliDeps): Promise<MemoryHostStatus | undefined> => {
  try {
    const answer = await deps.callService?.({ operation: 'status' }) as MemoryHostStatus | undefined;
    return typeof answer?.pid === 'number' && Array.isArray(answer.workspaces) ? answer : undefined;
  } catch {
    return undefined;
  }
};

/** The states of the service in which the memory comes back by itself. */
const COMING_BACK = new Map([
  ['starting', 'opening. Messages sent now are kept and written once it is open.'],
  ['restarting', 'restarting by itself. A message sent before it is open again may not be kept.'],
  ['degraded', 'failing, and tried again by itself. A message sent now may not be kept.'],
]);
const comingBack = async (deps: MemoryCliDeps): Promise<string | undefined> => {
  try { return COMING_BACK.get(await deps.moduleState?.() ?? ''); } catch { return undefined; }
};

const status: MemoryCommand = async (args, deps) => {
  read(args, []);
  const live = await askStatus(deps);
  if (live === undefined) {
    const state = await comingBack(deps);
    deps.out(state === undefined ? 'Service: not reached.' : `Memory: ${state}`);
    deps.out('Enrolment on disk:');
    for (const workspace of readEnrolment(deps.stateDir).workspaces) {
      deps.out(`${workspace.workspaceId}: recording ${isRecording(workspace) ? 'on' : 'off'}, position unknown`);
    }
    return REFUSED;
  }
  deps.out(`Service: process ${live.pid}, started ${live.startedAt}`);
  for (const workspace of live.workspaces) {
    deps.out(`${workspace.workspaceId}: recording ${workspace.recording ? 'on' : 'off'}, position ${workspace.position ?? 'unknown'}, kept ${workspace.retentionDays} days`);
    for (const client of workspace.clients) {
      deps.out(`  ${client.cli}: ${client.access}, ${client.recordedSinceStart} recorded since the start, receives ${client.receivesText ? 'text' : 'references only'}`);
    }
  }
  return DONE;
};

const doctor: MemoryCommand = async (args, deps) => {
  read(args, []);
  const answers = await askStatus(deps) !== undefined;
  const state = answers ? undefined : await comingBack(deps);
  const service: DoctorLine = answers ? { level: 'ok', check: 'service', detail: 'answers' }
    : state !== undefined ? { level: 'fail', check: 'Memory', detail: state } : { level: 'fail', check: 'service', detail: 'not reached' };
  const lines = [...diagnoseMemoryState(deps.stateDir, now(deps)), service];
  for (const { level, check, detail } of lines) deps.out(`${level.padEnd(4)}  ${check}: ${detail}`);
  return lines.some(({ level }) => level === 'fail') ? REFUSED : DONE;
};

/** The block a CLI would receive at a session start, for the owner to read. It records nothing. */
export const recall: MemoryCommand = async (args, deps) => {
  const { cli: name, workspace } = read(args, ['cli', 'workspace']);
  const [cli, startFolder] = [text(name), resolve(workspace === undefined ? '.' : text(workspace))];
  const none = (reason: string): number => { deps.err(`No recall: ${reason}.`); return REFUSED; };
  const access = resolveHookAccess(deps.stateDir, cli, startFolder);
  if (!access.ok) return none(access.reason);
  const message: HookMessageV1 = { schemaVersion: 'sentropic.memory-hook/v1', cli, moment: 'start', sessionId: 'cluster-mesh-memory-recall', startFolder, masked: 0 };
  let reply: HookReplyV1 | undefined;
  try {
    reply = await deps.callService?.({ operation: 'hook', token: access.token, message }) as HookReplyV1 | undefined;
  } catch { /* the service does not answer */ }
  if (reply?.block === undefined) return none(reply?.reason ?? 'memory-service-unavailable');
  deps.out(reply.block);
  return DONE;
};

/** The commands of this lot. A later lot adds its own beside them. */
export const MEMORY_COMMANDS: Readonly<Record<string, MemoryCommand>> = Object.freeze({ enrol, status, doctor, disable, revoke });

export const runMemoryCommand = async (argv: readonly string[], deps: MemoryCliDeps, commands: Readonly<Record<string, MemoryCommand>> = MEMORY_COMMANDS): Promise<number> => {
  const [name = '', ...args] = argv;
  const usage = (): number => { deps.err(`Usage: ${Object.keys(commands).join(' | ')}`); return USAGE; };
  if (!Object.hasOwn(commands, name)) return usage();
  try {
    return await commands[name]!(args, deps);
  } catch (error) {
    if (error instanceof UsageError) return usage();
    // The code of a known refusal, never its message: a message may quote a path or a file.
    deps.err(`Failed: ${String((error as { readonly code?: unknown } | null)?.code ?? 'unexpected-error')}`);
    return REFUSED;
  }
};
