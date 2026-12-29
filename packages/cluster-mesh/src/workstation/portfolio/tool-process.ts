/** The process of the tool inside a terminal: the terminal host only gives the first one, often a launcher. */
import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

const TOOL = /(^|\/)(claude|codex|muse|vibe|agy)($|[-.])/;
const CONVERSATION = /^(?:(?:--resume|--conversation)=)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const MAX_PROCESSES = 64;

export interface ToolProcess {
  readonly folder?: string;
  /** The conversation that the command line opens again. */
  readonly conversationId?: string;
}

function resumed(argv: readonly string[]): string | undefined {
  for (const [index, word] of argv.entries()) {
    const id = CONVERSATION.exec(word)?.[1];
    if (id && (word !== id || /^(--resume|-r|resume|--conversation)$/.test(argv[index - 1] ?? ''))) return id;
  }
  return undefined;
}

/** The nearest process that runs a known tool; without one, the folder of the first process. */
export async function readToolProcess(first: number, proc = '/proc'): Promise<ToolProcess> {
  const folderOf = (pid: number) => readlink(join(proc, String(pid), 'cwd')).catch(() => undefined);
  const queue = [first];
  for (let i = 0; i < queue.length && i < MAX_PROCESSES; i += 1) {
    const dir = join(proc, String(queue[i]));
    const argv = (await readFile(join(dir, 'cmdline'), 'utf8').catch(() => '')).split('\0');
    if (argv.slice(0, 2).some(word => TOOL.test(word))) {
      const folder = await folderOf(queue[i]!);
      const conversationId = resumed(argv);
      return { ...(folder ? { folder } : {}), ...(conversationId ? { conversationId } : {}) };
    }
    const children = await readFile(join(dir, 'task', String(queue[i]), 'children'), 'utf8').catch(() => '');
    queue.push(...children.split(' ').map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 1));
  }
  const folder = await folderOf(first);
  return folder ? { folder } : {};
}
