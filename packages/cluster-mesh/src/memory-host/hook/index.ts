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
import { createScreen, type Screen } from './screen.js';
import { createSessionStore } from './session-state.js';
import { vibeAdapter } from './vibe.js';

export type { HookAdapter, HookEnv, HookOutput, HookReading, HookStep } from './adapter.js';

/** The CLIs with a contract of their own. Any other one uses the generic adapter. */
export const HOOK_ADAPTERS: ReadonlyMap<string, HookAdapter> = new Map(Object.entries({
  claude: claudeAdapter, codex: codexAdapter, muse: museAdapter, vibe: vibeAdapter, agy: agyAdapter,
}));
export const findHookAdapter = (cli: string): HookAdapter | undefined => HOOK_ADAPTERS.get(cli) ?? (isMemoryCliId(cli) ? genericAdapter : undefined);

export interface MemoryCall { readonly operation: 'hook'; readonly token: string; readonly message: HookMessageV1 }
export interface HookHost {
  /** The private folder of the memory. */
  readonly stateDir: string;
  /** `callLocal` of the local service. The token goes beside the message, never inside it. */
  readonly call: (socket: 'memory', call: MemoryCall, options: { readonly timeoutMs: number }) => Promise<unknown>;
  readonly clock?: () => Date;
}
export interface HookRequest { readonly cli: string; readonly input: string; readonly env: HookEnv }

/** Claude Code gives 1.5 s to its end hooks, codex 1 s; every other hook must end within 2 s, start of the process included. */
export const HOOK_BUDGET_MS = 1_400;
export const END_BUDGET_MS = 600;
const RETRY_MS = 500;
const RETRY_EVERY_MS = 50;
const NOT_THERE_YET: readonly unknown[] = ['local-socket-missing', 'local-socket-refused'];
const MAX_BLOCK_BYTES = 7_500;
const MAX_SCHEDULED = 64;
const REASON = /^[a-z][a-z0-9-]{0,63}$/;

const wait = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });
const codeOf = (error: unknown): string => {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' && REASON.test(code) ? code : 'memory-service-unavailable';
};
class HookFault extends Error { constructor(readonly code: string) { super(code); } }

/** Work given to an agent by another agent: its prompts were not typed by the owner. */
const isDelegated = (cli: string, env: HookEnv): boolean => Boolean(env.REMOTE_JOB_ID) || env.H2A_SESSION_CLASS === 'background'
  || (cli !== 'claude' && Boolean(env.CLAUDECODE)) // started from the shell of a Claude Code session
  || (cli !== 'codex' && cli !== 'muse' && Boolean(env.CODEX_THREAD_ID)); // or of a codex one; Muse shares its code

const readReply = (value: unknown): HookReplyV1 => {
  const reply = isJson(value) ? value : {};
  const known = reply.schemaVersion === 'sentropic.memory-hook-reply/v1' && ['recorded', 'duplicate', 'off', 'degraded'].includes(reply.state as string)
    && (reply.reason === undefined || (typeof reply.reason === 'string' && REASON.test(reply.reason)))
    && (reply.block === undefined || (typeof reply.block === 'string' && Buffer.byteLength(reply.block) <= MAX_BLOCK_BYTES));
  if (!known) throw new HookFault('memory-reply-invalid');
  return reply as unknown as HookReplyV1;
};

/** One call. Only a socket that is not there is tried again: a message that may have left is never sent twice. */
const send = async (host: HookHost, call: MemoryCall, deadline: number): Promise<HookReplyV1> => {
  const retryUntil = performance.now() + RETRY_MS;
  for (;;) {
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) throw new HookFault('local-call-timeout');
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(new HookFault('local-call-timeout')), timeoutMs); });
      return readReply(await Promise.race([host.call('memory', call, { timeoutMs }), late]));
    } catch (error) {
      if (!NOT_THERE_YET.includes(codeOf(error)) || performance.now() + RETRY_EVERY_MS > Math.min(retryUntil, deadline)) throw error;
    } finally {
      clearTimeout(timer);
    }
    await wait(RETRY_EVERY_MS);
  }
};

const serve = async (cli: string, reading: HookReading, host: HookHost): Promise<HookOutput> => {
  const { sessionId, steps, opensIn } = reading;
  if (sessionId.length === 0 || sessionId.length > 512) return {};
  const ends = steps.some(({ moment }) => moment === 'end');
  const deadline = performance.now() + (ends ? END_BUDGET_MS : HOOK_BUDGET_MS);
  const sessions = createSessionStore(host.stateDir, (host.clock ?? (() => new Date()))());
  const known = opensIn === undefined ? sessions.read(cli, sessionId) : undefined;
  const startFolder = reading.startFolder ?? opensIn ?? known?.folder;
  if (startFolder === undefined) return {}; // the start was not seen: nothing proves where this session began
  const access = resolveHookAccess(host.stateDir, cli, startFolder);
  if (ends || opensIn !== undefined) sessions.remove(cli, sessionId);
  if (!access.ok && access.reason === 'memory-enrollment-absent') return {};

  const scheduled = [...new Set([...(known?.scheduled ?? []), ...(reading.scheduled ?? []).map(promptDigest)])].slice(-MAX_SCHEDULED);
  const due = steps.filter(({ once }) => once !== true || known?.served !== true);
  const served = known?.served === true || steps.some(({ once }) => once === true);
  const learned = scheduled.join() !== (known?.scheduled ?? []).join() || served !== (known?.served ?? false);
  if (!ends && (opensIn !== undefined || learned)) sessions.write(cli, sessionId, { folder: startFolder, ...(served ? { served } : {}), ...(scheduled.length > 0 ? { scheduled } : {}) });

  const off = (reason: string): HookOutput => (due.some(({ moment }) => moment === 'start' || moment === 'compacted') ? { notice: `Memory off: ${reason}` } : {});
  if (!access.ok) return off(access.reason);
  let screen: Screen;
  try { screen = createScreen(host.stateDir); } catch { return off('memory-masked-names-unsafe'); }

  let output: HookOutput = {};
  for (const { moment, text: source } of due) {
    let screened: ReturnType<Screen>;
    if (moment.includes('-')) { // the three moments that carry a text
      const said = typeof source === 'function' ? source() : source;
      const words = said !== undefined && moment === 'owner-text' ? ownerTextOf(said, (digest) => scheduled.includes(digest)) : said;
      screened = words === undefined ? undefined : screen(words);
      if (screened === undefined || screened.text.trim().length === 0) continue;
    }
    const message: HookMessageV1 = { schemaVersion: 'sentropic.memory-hook/v1', cli, moment, sessionId, startFolder, masked: 0, ...screened };
    try {
      const reply = await send(host, { operation: 'hook', token: access.token, message }, deadline);
      if (moment !== 'start' && moment !== 'compacted') continue;
      output = { ...(reply.block ? { block: reply.block } : {}), ...(reply.state === 'off' || reply.state === 'degraded' ? off(reply.reason ?? reply.state) : {}) };
    } catch (error) {
      return { ...output, ...off(codeOf(error)) };
    }
  }
  return output;
};

/** The whole hook but the process: what the CLI sent, in; what it must read, out. It never throws. */
export const answerHook = async ({ cli, input, env }: HookRequest, host: HookHost): Promise<string> => {
  const adapter = findHookAdapter(cli);
  if (adapter === undefined) return '{}';
  try {
    const payload: unknown = JSON.parse(input);
    const reading = isJson(payload) && !isDelegated(cli, env) ? adapter.read({ payload, env }) : undefined;
    return adapter.render(reading === undefined ? {} : await serve(cli, reading, host));
  } catch {
    return adapter.render({});
  }
};
