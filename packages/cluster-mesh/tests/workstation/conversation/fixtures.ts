/** Synthetic transcripts only. The record shapes follow Claude Code 2.1.357. */
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';

export const SESSION = '11111111-2222-4333-8444-555555555555';
export const aiTitle = (aiTitle: string, sessionId = SESSION) =>
  JSON.stringify({ type: 'ai-title', aiTitle, sessionId }) + '\n';
export const fixtureGrant = createHash('sha256').update('fixture').digest('hex');
export function agreementWritten(want: string) {
  const size = lstatSync(want, { throwIfNoEntry: false })?.size;
  return (size === 64 || size === 65) &&
    lstatSync(want.slice(0, -'.want'.length) + '.lease', { throwIfNoEntry: false })?.size === 0;
}

export const fixtureSource = { pid: 4242, procStart: '777', cwd: '/work', sessionId: SESSION,
  transcript: { path: '/synthetic/' + SESSION + '.jsonl', dev: 1, ino: 2, birthtimeNs: '1700000000123456789' } };
export function liveProof(claude?: FakeClaude) {
  const transcriptPath = claude?.path ?? fixtureSource.transcript.path;
  const { dev, ino, birthtimeNs } = claude ? lstatSync(transcriptPath, { bigint: true }) : fixtureSource.transcript;
  const grant = claude ? readFileSync(join(claude.env.HOME, '.config', 'sentropic', 'live-text', SESSION + '.want'),
    'utf8').slice(0, 64) : fixtureGrant;
  return { pid: 4242, procStart: '777', transcriptPath, fileKey: [dev, ino, birthtimeNs].join(':'), grant };
}
export const sample = (text: string, more = {}, claude?: FakeClaude) => ({
  v: 1, source: 'claude-code', session: SESSION, ...liveProof(claude), prompt: 'prompt-1', step: 0, attempt: 0, block: 0, text, ...more,
} as const);
const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

export function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'conversation-'));
  folders.push(folder);
  return folder;
}

type Fields = Record<string, unknown>;
const row = (type: string, uuid: string, more: Fields): string =>
  JSON.stringify({ parentUuid: null, isSidechain: false, type, uuid, sessionId: SESSION, cwd: '/work', ...more }) + '\n';

export const user = (uuid: string, text: string, more: Fields = {}): string =>
  row('user', uuid, { message: { role: 'user', content: text }, ...more });
export const answer = (uuid: string, text: string, stop: string | null = 'end_turn', more: Fields = {}): string =>
  row('assistant', uuid, { message: { role: 'assistant', id: 'msg_1', content: [{ type: 'text', text }], stop_reason: stop }, ...more });
export const thinking = (uuid: string, text: string): string =>
  row('assistant', uuid, { message: { role: 'assistant', content: [{ type: 'thinking', thinking: text }], stop_reason: null } });
export const toolUse = (uuid: string, id: string, input: unknown, name = 'Bash'): string =>
  row('assistant', uuid, { message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } });
export const toolResult = (uuid: string, id: string, content: unknown, isError = false): string =>
  row('user', uuid, { message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, is_error: isError }] } });
export const turnEnd = (uuid: string): string => row('system', uuid, { subtype: 'turn_duration', durationMs: 1 });

export interface FakeClaude {
  readonly env: { HOME: string };
  readonly proc: string;
  readonly pid: number;
  readonly path: string;
  append(...lines: string[]): void;
  setSession(more: Fields): void;
}

/** A process table and a Claude folder for one invented session. */
export function fakeClaude(lines: readonly string[] | null): FakeClaude {
  const home = temporaryFolder();
  const proc = join(home, 'proc');
  const pid = 4242;
  const folder = join(home, '.claude', 'projects', '-work');
  const path = join(folder, `${SESSION}.jsonl`);
  mkdirSync(join(proc, String(pid), 'task', String(pid)), { recursive: true });
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  const stat = ['S', ...Array.from({ length: 18 }, () => '0'), '777', '0'].join(' ');
  writeFileSync(join(proc, String(pid), 'stat'), `${pid} (a (claude) b) ${stat}\n`);
  symlinkSync('/work', join(proc, String(pid), 'cwd'));
  writeFileSync(join(proc, String(pid), 'environ'), 'PATH=/bin\0');
  const setSession = (more: Fields): void => writeFileSync(join(home, '.claude', 'sessions', `${pid}.json`),
    JSON.stringify({ pid, sessionId: SESSION, cwd: '/work', procStart: '777', status: 'idle', name: 'demo', ...more }));
  setSession({});
  if (lines) writeFileSync(path, lines.join(''));
  return { env: { HOME: home }, proc, pid, path, setSession, append: (...more) => appendFileSync(path, more.join('')) };
}
