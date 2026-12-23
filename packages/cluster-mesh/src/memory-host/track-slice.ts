// Open objectives and pending decisions, read live with Track's own command.
// Track is never written and never guessed: whatever is not a clear answer in
// time is "unknown". In particular Track serves an empty view, with exit code
// 0, from a folder that has no journal: that is not "nothing open".
import { spawn } from 'node:child_process';
import { unknownSource, type RecallSource, type TrackSlice } from '../memory/recall-view.js';

export interface TrackSliceOptions {
  /** The folder Track resolves its journal from. */
  readonly cwd: string;
  readonly workspace: string;
  readonly command?: string;
  /** At most 800. */
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const TIMEOUT_MS = 800;
const MAX_OUTPUT_BYTES = 16 * 1_048_576;
/** What the command needs to start. A store override or a writer token never passes. */
const ENV_NAMES = ['PATH', 'HOME', 'LANG'] as const;
const CLOSED: ReadonlySet<unknown> = new Set(['done', 'cancelled']);

type Row = Readonly<Record<string, unknown>>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && typeof (value as Row).id === 'string';
const textOf = (value: unknown): string => (typeof value === 'string' && value.length > 0 ? value : 'unknown');

const readRows = (options: TrackSliceOptions, args: readonly string[]): Promise<RecallSource<readonly Row[]>> => new Promise((resolve) => {
  const source = options.env ?? process.env;
  const child = spawn(options.command ?? 'track', [...args, '--format', 'json'], { cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    env: Object.fromEntries(ENV_NAMES.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]]))) });
  const out: Buffer[] = [];
  let size = 0;
  let notice = '';
  let exited = false;
  /** End the command and what it started. After its exit the number of the group may be given to another one. */
  const endGroup = (): void => {
    if (exited || child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch { /* the group is gone */ }
  };
  // At once, on a success too: a helper may outlive the command.
  child.on('exit', () => {
    endGroup();
    exited = true;
  });
  const end = (answer: RecallSource<readonly Row[]>): void => {
    clearTimeout(timer);
    // A grandchild may hold the pipes open: the answer does not wait for it.
    endGroup();
    child.stdout.destroy();
    child.stderr.destroy();
    resolve(answer);
  };
  const timer = setTimeout(() => end(unknownSource('timeout')), Math.min(options.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS));
  child.on('error', (error: NodeJS.ErrnoException) => end(unknownSource(error.code === 'ENOENT' ? 'command_missing' : 'failed')));
  child.stderr.on('data', (chunk: Buffer) => { if (notice.length < 4_096) notice += chunk.toString('utf8'); });
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_OUTPUT_BYTES) end(unknownSource('output_too_large'));
    else out.push(chunk);
  });
  child.on('close', (code) => {
    if (code !== 0) return end(unknownSource('failed'));
    if (/no \.track resolved/.test(notice)) return end(unknownSource('not_found'));
    try {
      const rows: unknown = JSON.parse(Buffer.concat(out).toString('utf8'));
      return end(Array.isArray(rows) ? { state: 'read', value: rows.filter(isRow).filter(({ workspace }) => workspace === undefined || workspace === options.workspace) } : unknownSource('invalid_output'));
    } catch {
      return end(unknownSource('invalid_output'));
    }
  });
});

export const readTrackSlice = async (options: TrackSliceOptions): Promise<TrackSlice> => {
  const [items, pending] = await Promise.all([
    readRows(options, ['query', '--workspace', options.workspace]),
    readRows(options, ['decision', 'ls', '--workspace', options.workspace, '--outcome', 'pending']),
  ]);
  // A workspace without a single item is a wrong folder or a wrong name.
  const empty = items.state === 'read' && items.value.length === 0 ? unknownSource('empty_view') : undefined;
  const rank = (row: Row): number => (row.bucket === 'AWAITED' ? 0 : row.realization === 'in-progress' ? 1 : 2);
  return {
    objectives: empty ?? (items.state === 'unknown' ? items : { state: 'read', value: items.value
      .filter((row) => typeof row.title === 'string' && row.title.startsWith('OBJ-') && !CLOSED.has(row.realization))
      .sort((a, b) => rank(a) - rank(b))
      .map((row) => ({ id: row.id as string, title: row.title as string, state: textOf(row.realization), awaited: row.bucket === 'AWAITED' })) }),
    decisions: empty ?? (pending.state === 'unknown' ? pending : { state: 'read', value: pending.value
      .filter((row) => row.outcome === 'pending')
      .sort((a, b) => ((a.id as string) < (b.id as string) ? 1 : -1))
      .map((row) => ({ id: row.id as string, title: textOf(row.title), state: 'pending' })) }),
  };
};
