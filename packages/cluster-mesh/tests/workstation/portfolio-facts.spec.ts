import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { resolveLocalRepoPlacement } from '../../src/workstation/local/h2a/runtime/onboarding-core.js';
import { cachedGitBindings } from '../../src/workstation/portfolio/seats-git.js';
import { placeSessions } from '../../src/workstation/portfolio/placement.js';
import type { PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import * as register from '../../src/workstation/portfolio/register.js';
import { SeatReader, type SeatReading, type SeatRow } from '../../src/workstation/portfolio/seats.js';
import { SessionFactsReader } from '../../src/workstation/portfolio/session-facts.js';
import { fakeClaude, SESSION } from './conversation/fixtures.js';

afterEach(() => { vi.restoreAllMocks(); });
const record: PortfolioRecord = { version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z', portfolios: [], workspaces: [] };

function setup() {
  const claude = fakeClaude([]);
  mkdirSync(join(claude.proc, '50'));
  symlinkSync('/other', join(claude.proc, '50', 'cwd'));
  const read = vi.spyOn(register, 'readParents').mockResolvedValue(new Map([['tool', 'main']]));
  let time = 0;
  const reader = new SessionFactsReader('/root', claude.env, claude.proc, () => time);
  const rows = [{ sid: 'n-1', nativeId: 'main', pid: claude.pid, tool: 'claude' },
    { sid: 'n-2', nativeId: 'tool', pid: 50, tool: 'codex', conversationId: 'talk-2' }, { sid: 'p-3' }];
  return { claude, read, reader, rows, later: () => { time += 30_000; } };
}

it('gives the folder, the conversation and the parent of each session, without waiting', async () => {
  const { reader, rows, read, claude, later } = setup();
  expect(reader.collect(record, rows)).toEqual([{ sid: 'n-1' }, { sid: 'n-2' }, { sid: 'p-3' }]);
  const facts = [{ sid: 'n-1', folder: '/work', conversationId: SESSION },
    { sid: 'n-2', folder: '/other', conversationId: 'talk-2', parentSid: 'n-1' }, { sid: 'p-3' }];
  await vi.waitFor(() => expect(reader.collect(record, rows)).toEqual(facts));
  claude.setSession({ sessionId: 'another-conversation' });
  expect(reader.collect(record, rows)).toEqual(facts);
  expect(read).toHaveBeenCalledTimes(1);
  later();
  await vi.waitFor(() => expect(reader.collect(record, rows)[0]).toMatchObject({ conversationId: 'another-conversation' }));
  expect(read).toHaveBeenCalledTimes(2);
  expect(reader.collect(record, [{ ...rows[0]!, pid: 77 }])).toEqual([{ sid: 'n-1' }]);
});

it('keeps the sessions when the register or a process cannot be read', async () => {
  const { reader, rows, read } = setup();
  read.mockRejectedValue(new Error('not registered'));
  const sessions = [rows[1]!, { sid: 'n-4', nativeId: 'gone', pid: 51, tool: 'claude' }];
  await vi.waitFor(() => expect(reader.collect(record, sessions)).toEqual([{ sid: 'n-2', folder: '/other', conversationId: 'talk-2' }, { sid: 'n-4' }]));
});

it('takes the role away after /new, when the proof of the chat is gone', async () => {
  const { reader, rows } = setup();
  const repository = { root: '/other', id: '01JGDDDDDDDDDDDDDDDDDDDDDD', linked: false };
  const seated: PortfolioRecord = { ...record, workspaces: [{ id: 'garden', portfolioId: 'tools', label: 'garden', order: 0, active: true,
    folder: '/other', seats: [{ role: 'CONTROL', conversationId: 'talk-2' }] }] };
  const place = (conversationId?: string) =>
    placeSessions(seated, reader.collect(seated, [{ ...rows[1]!, conversationId }])
      .map(item => item.folder ? { ...item, repository } : item)).get('n-2');
  const repo = { repoId: 'garden', repoOrder: 0, workspaceLabel: 'garden' };
  await vi.waitFor(() => expect(place('talk-2')).toEqual({ ...repo, role: 'control' }));
  expect(place()).toEqual(repo);
  expect(place('talk-3')).toEqual(repo);
});

function seatSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cm-seats-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const journal = join(root, 'governance', 'conductor-claims.jsonl');
  mkdirSync(join(root, 'governance'));
  writeFileSync(journal, 'fixture');
  const row = { sid: 'n-1', nativeId: 'h2a-main', pid: 111, identity: 'fixture', folder: '/fixture/atlas', labelled: true };
  const rows = [row, { ...row, sid: 'n-2', nativeId: 'h2a-other' }, { ...row, sid: 'n-3', folder: '/fixture/maps' }];
  const read = vi.fn(async (rows: readonly SeatRow[]) => new Map(rows.map(row =>
    [row.sid, { repository: row.folder, conducts: row.sid === 'n-1', live: true }])));
  let time = 0;
  const alive = vi.fn(() => true);
  return { root, journal, row, rows, read, alive, later: (ms = 30_000) => { time += ms; },
    reader: () => new SeatReader(root, {}, () => time, read, alive) };
}

it('assigns a shared private repository identifier for the lifetime of the reader', async () => {
  const { read, reader, rows } = seatSandbox();
  const first = reader();
  expect(first.collect([]).size).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect(first.collect(rows).get('n-1')).toEqual({ conducts: false, unread: true });
  const repoId = (source: SeatReader, sid: string) => source.collect(rows).get(sid)?.repoId;
  await vi.waitFor(() => expect(repoId(first, 'n-1')).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/));
  expect(repoId(first, 'n-2')).toBe(repoId(first, 'n-1'));
  expect(repoId(first, 'n-3')).not.toBe(repoId(first, 'n-1'));
  const second = reader();
  await vi.waitFor(() => expect(repoId(second, 'n-1')).toBeDefined());
  expect(repoId(second, 'n-1')).not.toBe(repoId(first, 'n-1'));
});

it('keeps an unchanged proven seat through timeouts and reports a failure once', async () => {
  const { row, read, reader, later, alive } = seatSandbox();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seats = reader();
  const result = () => seats.collect([row]).get(row.sid)?.conducts;
  await vi.waitFor(() => expect(result()).toBe(true));
  later();
  read.mockRejectedValue(new Error('fixture worker timed out'));
  expect(result()).toBe(true);
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  later();
  await vi.waitFor(() => { expect(result()).toBe(true); expect(read).toHaveBeenCalledTimes(3); });
  expect(warn).toHaveBeenCalledOnce();
  expect(seats.collect([{ ...row, pid: 222 }]).get(row.sid)?.conducts).toBe(false);
  alive.mockReturnValue(false);
  expect(result()).toBe(false);
  alive.mockReturnValue(true);
  later(239_999);
  expect(result()).toBe(true);
  later(1);
  expect(result()).toBe(false);
});

it('keeps the visible placement on an unrelated journal append', async () => {
  const { journal, rows, read, reader } = seatSandbox();
  const seats = reader();
  const result = () => seats.collect(rows);
  await vi.waitFor(() => expect(result().get('n-1')?.conducts).toBe(true));
  const before = result();
  let reply!: (batch: Map<string, SeatReading>) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  appendFileSync(journal, '\n{"workspaceId":"another-repository"}\n');
  expect(result()).toEqual(before);
  reply(new Map(rows.map(row => [row.sid, { repository: row.folder, conducts: row.sid === 'n-1' }])));
  await vi.waitFor(() => expect(result()).toEqual(before));
});

it('moves the role in one update while keeping the repository in place', async () => {
  const { journal, rows, read, reader } = seatSandbox();
  const seats = reader();
  const visible = () => [...seats.collect(rows.slice(0, 2)).values()];
  await vi.waitFor(() => expect(visible().map(row => row.conducts)).toEqual([true, false]));
  const repoIds = visible().map(row => row.repoId);
  let reply!: (batch: Map<string, SeatReading>) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  appendFileSync(journal, '\n{"workspaceId":"atlas","instance":"second-holder"}\n');
  expect(visible().map(row => row.conducts)).toEqual([true, false]);
  reply(new Map(rows.slice(0, 2).map(row => [row.sid, { repository: row.folder, conducts: row.sid === 'n-2' }])));
  await vi.waitFor(() => expect(visible().map(row => row.conducts)).toEqual([false, true]));
  expect(visible().map(row => row.repoId)).toEqual(repoIds);
});

it('keeps a pending role only while the tool runs and for less than ten seconds', async () => {
  const { journal, row, read, reader, later, alive } = seatSandbox();
  const seats = reader();
  const result = () => seats.collect([row]).get(row.sid);
  await vi.waitFor(() => expect(result()?.conducts).toBe(true));
  const repoId = result()?.repoId;
  read.mockImplementationOnce(() => new Promise(() => {}));
  appendFileSync(journal, '\nchanged');
  expect(result()).toEqual({ conducts: true, repoId });
  alive.mockReturnValue(false);
  expect(result()).toEqual({ conducts: false, repoId });
  alive.mockReturnValue(true);
  later(4_000);
  appendFileSync(journal, '\nchanged again');
  expect(result()).toEqual({ conducts: true, repoId });
  later(6_000);
  expect(result()).toEqual({ conducts: false, repoId });
  seats.clear();
});

it('withholds only the conductor role when the journal is absent or invalid', async () => {
  const { journal, row, reader } = seatSandbox();
  const seats = reader();
  const result = () => seats.collect([row]).get(row.sid);
  await vi.waitFor(() => expect(result()?.conducts).toBe(true));
  rmSync(journal);
  expect(result()).toEqual({ conducts: false, unread: true });
  const seated: PortfolioRecord = { ...record, workspaces: [{ id: 'garden', portfolioId: 'tools', label: 'garden', order: 0,
    active: true, folder: row.folder, seats: [{ role: 'CONTROL', conversationId: 'fixture-chat' }] }] };
  expect(placeSessions(seated, [{ sid: row.sid, folder: row.folder, conversationId: 'fixture-chat',
    repository: { root: row.folder, id: '01JGDDDDDDDDDDDDDDDDDDDDDD', linked: false } }], seats.collect([row]))
    .get(row.sid)).toEqual({ workspaceLabel: 'garden', repoId: 'garden', repoOrder: 0, role: 'control' });
  mkdirSync(journal);
  expect(result()).toEqual({ conducts: false, unread: true });
});

it('retains a last proof only for the repository with no fresh presence', async () => {
  const { rows, read, reader, later } = seatSandbox();
  const seats = reader();
  const first = rows[0]!;
  const holder = () => seats.collect(rows).get(first.sid)?.conducts;
  await vi.waitFor(() => expect(holder()).toBe(true));
  read.mockResolvedValueOnce(new Map([[first.sid, {
    repository: first.folder, conducts: false, live: false, unread: true, noFreshPresence: true,
  }]]));
  later();
  await vi.waitFor(() => { expect(holder()).toBe(true); expect(read).toHaveBeenCalledTimes(2); });
  expect(holder()).toBe(true);
  read.mockResolvedValueOnce(new Map([[first.sid, { repository: first.folder, conducts: false, live: true }]]));
  later();
  await vi.waitFor(() => expect(holder()).toBe(false));
});

it('withholds identifiers for all rows when a replacement journal cannot be read', async () => {
  const { journal, rows, read, reader } = seatSandbox();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seats = reader();
  const all = () => seats.collect(rows, [...rows.map(row => row.sid), 'finished']);
  await vi.waitFor(() => expect(all().get('n-1')?.repoId).toBeDefined());
  read.mockRejectedValueOnce(new Error('fixture journal unreadable'));
  writeFileSync(journal, '{');
  await vi.waitFor(() => {
    all();
    expect(warn).toHaveBeenCalledOnce();
  });
  expect(all().get('n-1')).toEqual({ conducts: false, unread: true });
  expect(all().get('finished')).toEqual({ conducts: false, unread: true });
});

it('reports clearly when direct source execution lacks the built worker', async () => {
  const { root, row } = seatSandbox();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const reader = new SeatReader(root, {});
  expect(reader.collect([row]).get(row.sid)).toEqual({ conducts: false, unread: true });
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('Conductor seat reading failed:',
    'Conductor seats require the built cluster-mesh package (dist)'));
  reader.clear();
});

it('reads nothing before the yes or above 200 rows', () => {
  const { reader, rows, read } = setup();
  const bare = rows.map(({ sid }) => ({ sid }));
  expect(reader.collect(null, rows)).toEqual(bare);
  expect(reader.collect({ ...record, namesAllowedAt: null }, rows)).toEqual(bare);
  expect(reader.collect(record, Array.from({ length: 201 }, () => rows[0]!))).toHaveLength(201);
  expect(read).not.toHaveBeenCalled();
});

it('reuses a real linked worktree binding until Git moves the worktree', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cm-placement-git-')));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const main = join(root, 'main');
  const linked = join(root, 'linked');
  const moved = join(root, 'moved');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'Initial');
  git('-C', main, 'worktree', 'add', '--quiet', '--detach', linked);
  const resolve = vi.fn(resolveLocalRepoPlacement);
  const bind = cachedGitBindings(resolve);
  const lookup = (folder: string) => bind(folder, AbortSignal.timeout(2000));
  const expected = { gitCommonDir: join(main, '.git'), repoMainRoot: main, isLinkedWorktree: true };
  expect(await lookup(linked)).toEqual(expected);
  expect(await lookup(linked)).toEqual(expected);
  expect(resolve).toHaveBeenCalledTimes(1);
  git('-C', main, 'worktree', 'move', linked, moved);
  expect(await lookup(linked)).toBeUndefined();
  expect(await lookup(moved)).toEqual(expected);
  expect(resolve).toHaveBeenCalledTimes(2);
});
