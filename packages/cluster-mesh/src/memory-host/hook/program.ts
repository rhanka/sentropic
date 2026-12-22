// The process around the hook: standard input, the hard time limit, standard output.
import { answerHook, findHookAdapter, HOOK_LIMIT_MS, type HookEnv, type HookHost } from './index.js';

export interface HookProgram extends HookHost {
  readonly env: HookEnv;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly write: (text: string) => void;
  /** Time already spent. By default, since the process started. */
  readonly elapsedMs?: number;
  readonly answer?: typeof answerHook;
}

/** The CLI writes the event as soon as it starts the hook: this is enough to read it on a late start. */
const INPUT_LEAST_MS = 150;
/** The hook ends here whatever happens: 1.8 s after the start of the process, or this long after a late start. */
const HARD_AFTER_MS = 100;
const HARD_LEAST_MS = 400;
const MAX_INPUT_BYTES = 8 * 1_048_576;

const readAll = async (stdin: HookProgram['stdin']): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk as string);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) return '';
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
};

/**
 * `memory hook --cli <name>`. It always answers and never fails: a hook must not
 * stop a CLI. The caller must end the process as soon as it returns, because a
 * call that came too late may still be open.
 */
export const runHookProgram = async (args: readonly string[], { stdin, write, env, elapsedMs, answer = answerHook, ...host }: HookProgram): Promise<0> => {
  const cli = args.length === 2 && args[0] === '--cli' ? args[1]! : '';
  const limitAt = performance.now() + HOOK_LIMIT_MS - (elapsedMs ?? performance.now());
  const quiet = findHookAdapter(cli)?.render({}) ?? '{}';
  const hard = Math.max(HARD_LEAST_MS, limitAt + HARD_AFTER_MS - performance.now());
  const timers: NodeJS.Timeout[] = [];
  const after = (ms: number, value: string): Promise<string> => new Promise((done) => { timers.push(setTimeout(() => done(value), ms)); });
  // The hook keeps its own limit, sends the text and says why there is no block. The last timer is for a fault in it.
  const input = after(Math.max(INPUT_LEAST_MS, limitAt - performance.now()), '');
  const answered = Promise.race([readAll(stdin).catch(() => ''), input]).then((read) => answer({ cli, input: read, env }, { ...host, limitAt }));
  const text = await Promise.race([answered.catch(() => quiet), after(hard, quiet)]);
  timers.forEach(clearTimeout);
  try { write(text); } catch { /* the CLI closed the pipe */ }
  return 0;
};
