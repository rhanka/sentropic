// The hook client. For each event of a CLI, in this order: who speaks, is the
// folder enrolled, what may leave, then one call to the local service. Before
// the enrolment is known it opens no connection and reads no transcript. It
// always ends in time with what the CLI expects, whatever happens.
import { isMemoryCliId, resolveHookAccess } from '../registry.js';
import type { HookMessageV1, HookReplyV1 } from '../wire.js';
import { isJson, type HookAdapter, type HookEnv, type HookOutput, type HookReading } from './adapter.js';
import { agyAdapter } from './agy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { genericAdapter } from './generic.js';
import { museAdapter } from './muse.js';
import { ownerTextOf, promptDigest } from './owner-text.js';
import { createScreen, holdsPrivateKey, type Screen } from './screen.js';
import { createSessionStore, type SessionState } from './session-state.js';
import { vibeAdapter } from './vibe.js';

export type { HookAdapter, HookEnv, HookOutput, HookReading, HookStep } from './adapter.js';

/** The CLIs with a contract of their own. Any other one uses the generic adapter. */
export const HOOK_ADAPTERS: ReadonlyMap<string, HookAdapter> = new Map(Object.entries({
  claude: claudeAdapter, codex: codexAdapter, muse: museAdapter, vibe: vibeAdapter, agy: agyAdapter,
}));
export const findHookAdapter = (cli: string): HookAdapter | undefined => HOOK_ADAPTERS.get(cli) ?? (isMemoryCliId(cli) ? genericAdapter : undefined);

export interface MemoryCall { readonly operation: 'hook' | 'status'; readonly token?: string; readonly message?: HookMessageV1 }
export interface HookHost {
  /** The private folder of the memory. */
  readonly stateDir: string;
  /** `callLocal` of the local service. The token goes beside the message, never inside it. */
  readonly call: (socket: 'memory' | 'control', call: MemoryCall, options: { readonly timeoutMs: number }) => Promise<unknown>;
  readonly clock?: () => Date;
  /** When the hook must have answered, on the clock of `performance.now()`. By default, a full time from now. */
  readonly limitAt?: number;
}
export interface HookRequest { readonly cli: string; readonly input: string; readonly env: HookEnv }

/** The waits of the hook end here, start of the process included. `program.ts` ends the hook itself at 1.8 s. */
export const HOOK_LIMIT_MS = 1_700;
const TEXT_MS = 500;
/** A text leaves even when the time is used up: this is enough to hand it to the service. */
const TEXT_LEAST_MS = 150;
const RECALL_MS = 1_200;
const STATUS_MS = 200;
const RETRY_MS = 500;
const RETRY_EVERY_MS = 50;
/** Nothing was taken: the socket is not there, or the service refuses because it opens or has too many calls. */
const NOT_THERE_YET: readonly unknown[] = ['local-socket-missing', 'local-socket-refused', 'memory-opening', 'local-busy'];
/** The states of the memory module in `cluster-mesh status`. Any other one is off. A module that serves after failures still serves. */
const [OPENING, ON]: readonly (readonly unknown[])[] = [['starting', 'restarting'], ['serving', 'running']];
/** Reasons that pass by themselves. The others, an expired access for instance, need the owner even when the service works. */
const PASSING: readonly unknown[] = ['local-call-timeout', 'local-busy', 'memory-recall-unavailable', 'memory-nothing-to-record', 'memory-store-busy'];
const WITHHELD = 'Not recorded in the memory: this text holds a private key.';
const LATER = 'The recall comes with your next message.';
const NOT_EMPTY = 'The memory of earlier sessions could not be read now. Do not conclude that it is empty.';
const MAX_BLOCK_BYTES = 7_500;
const MAX_SCHEDULED = 64;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;
const isReason = (value: unknown): value is string => typeof value === 'string' && REASON.test(value);

const wait = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });
const codeOf = (error: unknown): string => {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return isReason(code) ? code : 'memory-service-unavailable';
};
class HookFault extends Error { constructor(readonly code: string) { super(code); } }

/** Work given to an agent by another agent: its prompts were not typed by the owner. */
const isDelegated = (cli: string, env: HookEnv): boolean => Boolean(env.REMOTE_JOB_ID) || env.H2A_SESSION_CLASS === 'background'
  || (cli !== 'claude' && Boolean(env.CLAUDECODE)) // started from the shell of a Claude Code session
  || (cli !== 'codex' && cli !== 'muse' && Boolean(env.CODEX_THREAD_ID)); // or of a codex one; Muse shares its code

const readReply = (value: unknown): HookReplyV1 => {
  const reply = isJson(value) ? value : {};
  const known = reply.schemaVersion === 'sentropic.memory-hook-reply/v1' && ['recorded', 'duplicate', 'off', 'degraded'].includes(reply.state as string)
    && (reply.reason === undefined || isReason(reply.reason))
    && (reply.block === undefined || (typeof reply.block === 'string' && Buffer.byteLength(reply.block) <= MAX_BLOCK_BYTES));
  if (!known) throw new HookFault('memory-reply-invalid');
  return reply as unknown as HookReplyV1;
};

/** One call. Only one that nobody took is tried again, before the hook ends: a message that may have left is never sent twice. */
const send = async (host: HookHost, socket: 'memory' | 'control', call: MemoryCall, waitMs: number): Promise<unknown> => {
  const deadline = performance.now() + waitMs;
  const retryUntil = Math.min(deadline, performance.now() + RETRY_MS);
  for (;;) {
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) throw new HookFault('local-call-timeout');
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(new HookFault('local-call-timeout')), timeoutMs); });
      return await Promise.race([host.call(socket, call, { timeoutMs }), late]);
    } catch (error) {
      if (!NOT_THERE_YET.includes(codeOf(error)) || performance.now() + RETRY_EVERY_MS > retryUntil) throw error;
    } finally {
      clearTimeout(timer);
    }
    await wait(RETRY_EVERY_MS);
  }
};

/** What these refusals say of the service, without asking `control.sock`. */
const SAID: Readonly<Record<string, ModuleStatus>> = { 'memory-opening': { state: 'starting' }, 'local-busy': { state: 'serving' } };
interface ModuleStatus { readonly state?: unknown; readonly reason?: unknown }
/** What `control.sock` says of the memory module. Empty when nobody answers. */
const moduleStatus = async (host: HookHost, waitMs: number): Promise<ModuleStatus> => {
  try {
    const { modules } = await send(host, 'control', { operation: 'status' }, waitMs) as { readonly modules?: { readonly memory?: ModuleStatus } };
    return modules?.memory ?? {};
  } catch {
    return {};
  }
};

/** What the owner and the model read when no block came. */
const withoutBlock = (notice: string): HookOutput => ({ notice, block: NOT_EMPTY });

type Tell = (moment: HookMessageV1['moment'], waitMs: number, screened?: ReturnType<Screen>) => Promise<HookReplyV1>;

/** Ask for the block. `announced` is false when it is asked again at a message of the owner: a failure then stays silent. */
const recall = async (host: HookHost, tell: Tell, moment: 'start' | 'compacted', announced: boolean, limitAt: number): Promise<HookOutput & { readonly served?: boolean }> => {
  let reason: string;
  try {
    const reply = await tell(moment, Math.min(RECALL_MS, limitAt - performance.now() - (announced ? STATUS_MS : 0)));
    reason = reply.reason ?? reply.state;
    if (reply.block) return { served: true, block: reply.block, ...(announced && (reply.state === 'off' || reply.state === 'degraded') ? { notice: `Memory off: ${reason}` } : {}) };
  } catch (error) {
    reason = codeOf(error);
  }
  if (!announced) return { served: false };
  const { state, reason: cause } = SAID[reason] ?? await moduleStatus(host, Math.min(STATUS_MS, limitAt - performance.now()));
  if (OPENING.includes(state)) return { served: false, ...withoutBlock(`Memory is opening. ${LATER}`) };
  if (ON.includes(state) && PASSING.includes(reason)) return { served: false, ...withoutBlock(`Memory is slow. ${LATER}`) };
  return { served: false, ...withoutBlock(`Memory off: ${ON.includes(state) ? reason : [cause, state, reason].find(isReason) ?? reason}`) };
};

const serve = async (cli: string, reading: HookReading, host: HookHost): Promise<HookOutput> => {
  const { sessionId, steps, opensIn } = reading;
  if (sessionId.length === 0 || sessionId.length > 512) return {};
  const limitAt = host.limitAt ?? performance.now() + HOOK_LIMIT_MS;
  const ends = steps.some(({ moment }) => moment === 'end');
  const sessions = createSessionStore(host.stateDir, (host.clock ?? (() => new Date()))());
  const attempt = (work: () => void): boolean => { try { work(); return true; } catch { return false; } }; // a note must not cost a text
  const read = (): SessionState | 'lost' | undefined => { try { return sessions.read(cli, sessionId); } catch { return 'lost'; } };
  const note = opensIn === undefined ? read() : undefined;
  const noteLost = note === 'lost';
  let known = note === 'lost' ? undefined : note;
  // Only an enrolled session has a note, so one that cannot be read lets the folder of now count, if it is enrolled too.
  const startFolder = reading.startFolder ?? opensIn ?? (noteLost ? reading.currentFolder : known?.folder);
  if (startFolder === undefined) return {}; // the start was not seen: nothing proves where this session began
  const access = resolveHookAccess(host.stateDir, cli, startFolder);
  const removed = !(ends || opensIn !== undefined || noteLost) || attempt(() => sessions.remove(cli, sessionId));
  if (!access.ok && access.reason === 'memory-enrollment-absent') return {};
  // A note that cannot be replaced either: without this, each message would bring the block again.
  if (noteLost && !removed) known = { folder: startFolder, served: true, announced: true };

  const opening = steps.find(({ moment, once }) => (moment === 'start' || moment === 'compacted') && !(once === true && known?.announced === true));
  const scheduled = [...new Set([...(known?.scheduled ?? []), ...(reading.scheduled ?? []).map(promptDigest)])].slice(-MAX_SCHEDULED);
  const state: SessionState = { folder: startFolder, ...(scheduled.length > 0 ? { scheduled } : {}),
    ...(known?.announced === true || opening?.once === true ? { announced: true } : {}), ...(known?.served === true && opening === undefined ? { served: true } : {}) };
  const remember = (): void => {
    if (!ends && JSON.stringify(state) !== JSON.stringify(known)) attempt(() => sessions.write(cli, sessionId, state));
    if (opening !== undefined) attempt(() => sessions.sweep());
  };
  const off = (reason: string, tells: boolean): HookOutput => {
    remember();
    return opening !== undefined ? withoutBlock(`Memory off: ${reason}`) : tells ? { notice: `Memory off: ${reason}` } : {};
  };
  if (!access.ok) return off(access.reason, false);
  let screen: Screen;
  try { screen = createScreen(host.stateDir); } catch { return off('memory-masked-names-unsafe', steps.some(({ moment }) => moment === 'owner-text')); }

  const tell: Tell = async (moment, waitMs, screened) => readReply(await send(host, 'memory', { operation: 'hook', token: access.token,
    message: { schemaVersion: 'sentropic.memory-hook/v1', cli, moment, sessionId, startFolder, masked: 0, ...screened } }, waitMs));
  // What was said goes first, and the recall is asked without waiting for its reply: neither can cost the other.
  const sent: Promise<unknown>[] = [];
  let [ownerSpoke, withheld] = [false, false];
  for (const { moment, text: source } of steps) {
    if (moment === 'start' || moment === 'compacted') continue;
    let screened: ReturnType<Screen>;
    if (moment !== 'end') {
      const said = typeof source === 'function' ? source() : source;
      const words = said !== undefined && moment === 'owner-text' ? ownerTextOf(said, (digest) => scheduled.includes(digest)) : said;
      if (words === undefined) continue;
      ownerSpoke ||= moment === 'owner-text';
      screened = holdsPrivateKey(said!) ? undefined : screen(words); // the key may be after the part that `words` keeps
      withheld ||= screened === undefined;
      if (screened === undefined) continue;
    }
    sent.push(tell(moment, Math.min(TEXT_MS, Math.max(TEXT_LEAST_MS, limitAt - performance.now())), screened).catch(() => undefined));
  }
  const asks = opening !== undefined || (ownerSpoke && known?.served !== true);
  const asked = asks ? recall(host, tell, opening?.moment === 'compacted' ? 'compacted' : 'start', opening !== undefined, limitAt) : undefined;
  await Promise.all(sent);
  remember(); // after the text has left: a slow disk must not hold it
  const { served = false, ...output }: HookOutput & { readonly served?: boolean } = await asked ?? {};
  if (served) attempt(() => sessions.write(cli, sessionId, { ...state, served }));
  return withheld ? { ...output, notice: [output.notice, WITHHELD].filter(Boolean).join(' ') } : output;
};

/** The whole hook but the process: what the CLI sent, in; what it must read, out. It never throws. */
export const answerHook = async ({ cli, input, env }: HookRequest, host: HookHost): Promise<string> => {
  const adapter = findHookAdapter(cli);
  if (adapter === undefined) return '{}';
  try {
    const payload: unknown = JSON.parse(input);
    const reading = isJson(payload) && !isDelegated(cli, env) ? adapter.read({ payload, env }) : undefined;
    return adapter.render(reading === undefined ? {} : await serve(cli, reading, host), reading?.event);
  } catch {
    return adapter.render({});
  }
};
