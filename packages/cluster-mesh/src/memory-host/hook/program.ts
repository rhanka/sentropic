// The process around the hook: standard input, the hard time limit, standard output.
import { answerHook, findHookAdapter, type HookEnv, type HookHost } from './index.js';

export interface HookProgram extends HookHost {
  readonly env: HookEnv;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly write: (text: string) => void;
  /** Time already spent. By default, since the process started. */
  readonly elapsedMs?: number;
}

const HARD_LIMIT_MS = 1_800;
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
export const runHookProgram = async (args: readonly string[], program: HookProgram): Promise<0> => {
  const cli = args.length === 2 && args[0] === '--cli' ? args[1]! : '';
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((done) => {
    timer = setTimeout(() => done(findHookAdapter(cli)?.render({}) ?? '{}'), Math.max(0, HARD_LIMIT_MS - (program.elapsedMs ?? performance.now())));
  });
  const answer = readAll(program.stdin).catch(() => '').then((input) => answerHook({ cli, input, env: program.env }, program));
  try { program.write(await Promise.race([answer, late])); } catch { /* the CLI closed the pipe */ } finally { clearTimeout(timer); }
  return 0;
};
