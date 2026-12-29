import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { placeSessions } from '../../src/workstation/portfolio/placement.js';
import type { PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import * as register from '../../src/workstation/portfolio/register.js';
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
  const seated: PortfolioRecord = { ...record, workspaces: [{ id: 'garden', portfolioId: 'tools', label: 'garden', order: 0, active: true,
    folder: '/other', seats: [{ role: 'CONDUCTOR', conversationId: 'talk-2' }] }] };
  const place = (conversationId?: string) =>
    placeSessions(seated, reader.collect(seated, [{ ...rows[1]!, conversationId }])).get('n-2');
  const repo = { repoId: 'garden', repoOrder: 0, workspaceLabel: 'garden' };
  await vi.waitFor(() => expect(place('talk-2')).toEqual({ ...repo, role: 'conductor' }));
  expect(place()).toEqual(repo);
  expect(place('talk-3')).toEqual(repo);
});

it('reads nothing before the yes or above 200 rows', () => {
  const { reader, rows, read } = setup();
  const bare = rows.map(({ sid }) => ({ sid }));
  expect(reader.collect(null, rows)).toEqual(bare);
  expect(reader.collect({ ...record, namesAllowedAt: null }, rows)).toEqual(bare);
  expect(reader.collect(record, Array.from({ length: 201 }, () => rows[0]!))).toHaveLength(201);
  expect(read).not.toHaveBeenCalled();
});
