/** The process of the tool inside a terminal: the terminal host only gives the first one, often a launcher. */
import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

const TOOL = /(^|\/)(claude|codex|muse|vibe|agy)($|[-.])/;
const MAX_PROCESSES = 64;

/** The folder of the nearest process that runs a known tool; without one, of the first process. */
export async function readToolFolder(first: number, proc = '/proc'): Promise<string | undefined> {
  const folderOf = (pid: number) => readlink(join(proc, String(pid), 'cwd')).catch(() => undefined);
  const queue = [first];
  for (let i = 0; i < queue.length && i < MAX_PROCESSES; i += 1) {
    const dir = join(proc, String(queue[i]));
    const argv = (await readFile(join(dir, 'cmdline'), 'utf8').catch(() => '')).split('\0');
    if (argv.slice(0, 2).some(word => TOOL.test(word))) return folderOf(queue[i]!);
    const children = await readFile(join(dir, 'task', String(queue[i]), 'children'), 'utf8').catch(() => '');
    queue.push(...children.split(' ').map(Number).filter(pid => Number.isSafeInteger(pid) && pid > 1));
  }
  return folderOf(first);
}
