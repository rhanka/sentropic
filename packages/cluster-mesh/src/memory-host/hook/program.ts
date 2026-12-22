// The process around the hook: standard input, the hard time limit, standard output.
import { answerHook, HOOK_LIMIT_MS, type HookEnv, type HookHost } from './index.js';

export interface HookProgram extends HookHost {
  readonly env: HookEnv;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly write: (text: string) => void;
  /** Time already spent. By default, since the process started. */
  readonly elapsedMs?: number;
}

/** The CLI writes the event as soon as it starts the hook: this is enough to read it on a late start. */
const INPUT_LEAST_MS = 150;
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
export const runHookProgram = async (args: readonly string[], { stdin, write, env, elapsedMs, ...host }: HookProgram): Promise<0> => {
  const cli = args.length === 2 && args[0] === '--cli' ? args[1]! : '';
  const limitAt = performance.now() + HOOK_LIMIT_MS - (elapsedMs ?? performance.now());
  let timer: NodeJS.Timeout | undefined;
  // Only the input is cut here: once it is read, the hook keeps the limit itself, sends the text and says why there is no block.
  const never = new Promise<string>((done) => { timer = setTimeout(() => done(''), Math.max(INPUT_LEAST_MS, limitAt - performance.now())); });
  const input = await Promise.race([readAll(stdin).catch(() => ''), never]);
  clearTimeout(timer);
  const text = await answerHook({ cli, input, env }, { ...host, limitAt });
  try { write(text); } catch { /* the CLI closed the pipe */ }
  return 0;
};
