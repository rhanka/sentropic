import { writeFileSync } from 'node:fs';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import type { SessionFacts } from '../../src/workstation/portfolio/placement.js';
import type { PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import type { LiveSession } from '../../src/workstation/portfolio/session-facts.js';
import type { SeatRow } from '../../src/workstation/portfolio/seats.js';
import { portfolioRecordPath, writePortfolioRecord } from '../../src/workstation/portfolio/store.js';
import { createCatalogueProjector, type RemoteNativeInventory } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { clearShareOptIn, setShareOptIn, setShareOptIns, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid as sidOf } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const host = vi.hoisted(() => ({ collect: vi.fn(), seats: vi.fn() }));
vi.mock('../../src/workstation/portfolio/session-facts.js', () => ({ SessionFactsReader: class { collect = host.collect; } }));
vi.mock('../../src/workstation/portfolio/seats.js', () => ({ SeatReader: class { collect = host.seats; clear() {} } }));

const repository = { root: '/work/garden', id: '01JGDDDDDDDDDDDDDDDDDDDDDD', linked: false };
const facts: Record<string, Partial<SessionFacts>> = {
  one: { folder: '/work/garden', repository, conversationId: 'talk-1' }, two: { folder: '/work/garden', repository, parentSid: sidOf('one') },
};
beforeEach(() => {
  host.collect.mockReset().mockImplementation((_record: PortfolioRecord, sessions: LiveSession[]): SessionFacts[] =>
    sessions.map(({ sid, nativeId }) => ({ ...facts[nativeId ?? ''], sid })));
  host.seats.mockReset().mockImplementation((rows: readonly SeatRow[]) => new Map(rows
    .filter(row => row.nativeId === 'one').map(row => [row.sid, { conducts: true }])));
});

const place = { portfolioId: '01JGAAAAAAAAAAAAAAAAAAAAAA', portfolioName: 'Tools', portfolioOrder: 2,
  repoId: '01JGBBBBBBBBBBBBBBBBBBBBBB', repoOrder: 5, workspaceLabel: 'garden' };
const draft: PortfolioRecord = { version: 1, revision: 0, namesAllowedAt: '2026-01-01T00:00:00.000Z',
  portfolios: [{ id: place.portfolioId, name: 'Tools', order: 2 }],
  workspaces: [{ id: place.repoId, portfolioId: place.portfolioId, label: 'garden', order: 5, active: true, folder: '/work/garden',
    seats: [{ role: 'CONDUCTOR', conversationId: 'talk-1' }] }] };
const terminal = (id: string, status: 'running' | 'stopping' = 'running', tool?: RemoteNativeInventory['sessions'][number]['cliHost']) =>
  ({ id, generation: 'g1', incarnation: 'i1', pid: process.pid, status, socketPath: '/fixture.sock',
    cliHost: tool ?? (id === 'one' ? 'claude' : 'codex') });
const triple = (id: string) => ({ sid: sidOf(id), hostGeneration: 'g1', incarnation: 'i1' });

/** One: Claude with its conversation. Two: a terminal alone. Three: not shared. */
async function watching(summaries = false) {
  const box = createRemoteAgentSandbox();
  let sessions = ['one', 'two', 'three'].map(id => terminal(id));
  const read = vi.fn(async (): Promise<RemoteNativeInventory> => ({ complete: true, sessions }));
  const watch = createCatalogueProjector({ ...box, readPresences: () => [], readNativeInventory: read, pollIntervalMs: 10,
    findConversation: async () => null });
  onTestFinished(() => { watch.stopWatch(); box.dispose(); });
  expect(setShareOptIn({ ...box, ...triple('one'), liveChat: true, historyConsent: HISTORY_CONSENT }).ok).toBe(true);
  expect(setShareOptIn({ ...box, ...triple('two') }).ok).toBe(true);
  let record = draft;
  const row = (id: string) => watch.getProjection()?.rows.find(item => item.sessionId === sidOf(id));
  if (summaries) watch.startWatch(() => {}, () => true, async () => true);
  else watch.startWatch(() => {});
  await expect.poll(() => watch.getProjection()?.rows.length).toBe(2);
  return { box, watch, row, plain: { one: row('one')!, two: row('two')! },
    show: (ids: string[], status?: 'stopping', tool?: RemoteNativeInventory['sessions'][number]['cliHost']) => {
      sessions = ids.map(id => terminal(id, status, id === 'one' ? tool : undefined));
    },
    save: (change: Partial<PortfolioRecord>) => { record = writePortfolioRecord({ ...record, ...change }, box); },
    polls: async () => {
      const before = read.mock.calls.length;
      await expect.poll(() => read.mock.calls.length).toBeGreaterThan(before + 2);
    } };
}

it('places shared rows after the yes of the owner, and names nothing without a yes or a readable record', async () => {
  const { box, watch, row, plain, save, polls } = await watching();
  save({ namesAllowedAt: null });
  await polls();
  expect([row('one'), row('two')]).toEqual([plain.one, plain.two]);
  expect(host.collect).not.toHaveBeenCalled();
  expect(host.seats.mock.calls.every(([rows]) => rows.length === 0)).toBe(true);
  expect(row('one')).not.toHaveProperty('portfolioId');
  save({ namesAllowedAt: draft.namesAllowedAt });
  // No proof was made yet for the conversation of the first one.
  await expect.poll(() => row('one')).toEqual({ ...plain.one, ...place, role: 'conductor', canSend: true });
  expect(row('two')).toEqual({ ...plain.two, ...place, parentSid: sidOf('one'), canSend: false, canAnswer: false, canRead: false });
  expect(row('three')).toBeUndefined();
  expect(host.seats.mock.lastCall?.[0].map(({ nativeId }: SeatRow) => nativeId).sort()).toEqual(['one', 'two']);
  expect(JSON.stringify(watch.getProjection())).not.toMatch(/talk-1|\/work/);
  writeFileSync(portfolioRecordPath(box), '{');
  await expect.poll(() => [row('one'), row('two')]).toEqual([plain.one, plain.two]);
});

it('keeps the role across conversation changes for every supported tool and transfers it in one projection', async () => {
  const { row, save, show, polls } = await watching();
  save({});
  for (const tool of ['claude', 'codex', 'muse', 'vibe', 'agy'] as const) {
    show(['one', 'two', 'three'], undefined, tool);
    await expect.poll(() => row('one')).toMatchObject({ host: tool, role: 'conductor' });
  }
  for (const conversationId of [undefined, 'talk-new']) {
    host.collect.mockImplementation((_record: PortfolioRecord, sessions: LiveSession[]) => sessions.map(({ sid, nativeId }) =>
      ({ sid, folder: '/work/garden', repository, conversationId: nativeId === 'one' ? conversationId : 'talk-1' })));
    await polls();
    await expect.poll(() => row('one')).toMatchObject({ role: 'conductor' });
    expect(row('two')).not.toHaveProperty('role');
  }
  host.seats.mockImplementation((rows: readonly SeatRow[]) => new Map(rows
    .filter(row => row.nativeId === 'two').map(row => [row.sid, { conducts: true }])));
  await expect.poll(() => [row('one')?.role, row('two')?.role]).toEqual([undefined, 'conductor']);
  host.seats.mockReturnValue(new Map());
  await expect.poll(() => [row('one')?.role, row('two')?.role]).toEqual([undefined, undefined]);
});

it('keeps one repo for cold, disputed, stopping and finished rows, and follows consent and renames', async () => {
  const { row, plain, show, save } = await watching();
  host.seats.mockImplementation((rows: readonly SeatRow[]) =>
    new Map(rows.map(row => [row.sid, { conducts: false, unread: true }])));
  save({});
  await expect.poll(() => [row('one')?.repoId, row('two')?.repoId]).toEqual([place.repoId, place.repoId]);
  expect(row('one')?.role).toBeUndefined();
  show(['one', 'two', 'three'], 'stopping');
  await expect.poll(() => row('two')?.operable).toBe(false);
  expect(row('two')?.repoId).toBe(place.repoId);
  show(['one', 'three']);
  const finished = { ...plain.two, state: 'stopping', operable: false,
    operabilityReason: 'open-with-h2a-to-operate', workStatus: 'done' };
  await expect.poll(() => row('two')).toEqual({ ...finished, ...place, parentSid: sidOf('one'),
    canSend: false, canAnswer: false, canRead: false });
  expect(row('one')?.repoId).toBe(place.repoId);
  expect(row('one')?.role).toBeUndefined();
  save({ portfolios: [{ ...draft.portfolios[0]!, name: 'Orchard' }] });
  await expect.poll(() => row('two')?.portfolioName).toBe('Orchard');
  save({ namesAllowedAt: null });
  await expect.poll(() => row('two')).toEqual(finished);
});

it('says without the yes for names that a conversation can be read once its agreement is proven', async () => {
  const { row } = await watching(true);
  await expect.poll(() => row('one')).toMatchObject({ canSend: true, canAnswer: false, canRead: true });
  expect(row('two')).toMatchObject({ canSend: false, canAnswer: false, canRead: false });
});

it('never says that Claude cannot be written to because of a state that passes', async () => {
  const { row, show } = await watching(true);
  await expect.poll(() => row('one')?.canRead).toBe(true);
  show(['one', 'two'], 'stopping');
  await expect.poll(() => row('one')?.operable).toBe(false);
  expect(row('one')).not.toHaveProperty('canSend');
  show(['one', 'two']);
  await expect.poll(() => row('one')?.canSend).toBe(true);
});

it('adds no field above 200 rows, and keeps every row', async () => {
  const { box, watch, show, save } = await watching();
  const ids = ['one', 'two', ...Array.from({ length: 199 }, (_, index) => `extra-${index}`)];
  expect(setShareOptIns({ ...box, requests: ids.slice(2).map(triple), expectedStoreStamp: shareStoreStamp(box), current: () => true }).ok).toBe(true);
  show(ids);
  save({});
  const rows = () => watch.getProjection()?.rows ?? [];
  await expect.poll(() => rows().length).toBe(201);
  expect(rows().some(item => 'canSend' in item || 'portfolioId' in item)).toBe(false);
  expect(clearShareOptIn(sidOf('extra-0'), box).ok).toBe(true);
  await expect.poll(() => rows().filter(item => item.canSend !== undefined).length).toBe(200);
});
