import { writeFileSync } from 'node:fs';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import type { SessionFacts } from '../../src/workstation/portfolio/placement.js';
import type { PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import type { LiveSession } from '../../src/workstation/portfolio/session-facts.js';
import { portfolioRecordPath, writePortfolioRecord } from '../../src/workstation/portfolio/store.js';
import { createCatalogueProjector, type RemoteNativeInventory } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { clearShareOptIn, setShareOptIn, setShareOptIns, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid as sidOf } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const host = vi.hoisted(() => ({ collect: vi.fn() }));
vi.mock('../../src/workstation/portfolio/session-facts.js', () => ({ SessionFactsReader: class { collect = host.collect; } }));

const facts: Record<string, Partial<SessionFacts>> = {
  one: { folder: '/work/garden/.lanes/a', conversationId: 'talk-1' }, two: { folder: '/work/garden', parentSid: sidOf('one') },
};
beforeEach(() => {
  host.collect.mockReset().mockImplementation((_record: PortfolioRecord, sessions: LiveSession[]): SessionFacts[] =>
    sessions.map(({ sid, nativeId }) => ({ ...facts[nativeId ?? ''], sid })));
});

const place = { portfolioId: '01JGAAAAAAAAAAAAAAAAAAAAAA', portfolioName: 'Tools', portfolioOrder: 2,
  repoId: '01JGBBBBBBBBBBBBBBBBBBBBBB', repoOrder: 5, workspaceLabel: 'garden' };
const draft: PortfolioRecord = { version: 1, revision: 0, namesAllowedAt: '2026-01-01T00:00:00.000Z',
  portfolios: [{ id: place.portfolioId, name: 'Tools', order: 2 }],
  workspaces: [{ id: place.repoId, portfolioId: place.portfolioId, label: 'garden', order: 5, active: true, folder: '/work/garden',
    seats: [{ role: 'CONDUCTOR', conversationId: 'talk-1' }] }] };
const terminal = (id: string) => ({ id, generation: 'g1', incarnation: 'i1', pid: process.pid, status: 'running' as const,
  socketPath: '/fixture.sock', cliHost: id === 'one' ? 'claude' as const : 'codex' as const });
const triple = (id: string) => ({ sid: sidOf(id), hostGeneration: 'g1', incarnation: 'i1' });

/** One: Claude with its conversation. Two: a terminal alone. Three: not shared. */
async function watching(summaries = false) {
  const box = createRemoteAgentSandbox();
  let sessions = ['one', 'two', 'three'].map(terminal);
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
    show: (ids: string[]) => { sessions = ids.map(terminal); },
    save: (change: Partial<PortfolioRecord>) => { record = writePortfolioRecord({ ...record, ...change }, box); },
    polls: async () => {
      const before = read.mock.calls.length;
      await expect.poll(() => read.mock.calls.length).toBeGreaterThan(before + 2);
    } };
}

it('places shared rows after the yes of the owner, and sends the rows of before without a yes or a readable record', async () => {
  const { box, watch, row, plain, save, polls } = await watching();
  save({ namesAllowedAt: null });
  await polls();
  expect([row('one'), row('two')]).toEqual([plain.one, plain.two]);
  expect(host.collect).not.toHaveBeenCalled();
  save({ namesAllowedAt: draft.namesAllowedAt });
  // No proof was made yet for the conversation of the first one.
  await expect.poll(() => row('one')).toEqual({ ...plain.one, ...place, role: 'conductor', canSend: true });
  expect(row('two')).toEqual({ ...plain.two, ...place, parentSid: sidOf('one'), canSend: true, canAnswer: false, canRead: false });
  expect(row('three')).toBeUndefined();
  expect(JSON.stringify(watch.getProjection())).not.toMatch(/talk-1|\/work/);
  writeFileSync(portfolioRecordPath(box), '{');
  await expect.poll(() => [row('one'), row('two')]).toEqual([plain.one, plain.two]);
});

it('keeps the place of a finished session, follows a new name, and removes both with the yes', async () => {
  const { row, plain, show, save } = await watching();
  save({});
  await expect.poll(() => row('two')?.portfolioName).toBe('Tools');
  show(['one', 'three']);
  const finished = { ...plain.two, operable: false, workStatus: 'done' };
  await expect.poll(() => row('two')).toEqual({ ...finished, ...place, parentSid: sidOf('one'),
    canSend: false, canAnswer: false, canRead: false });
  save({ portfolios: [{ ...draft.portfolios[0]!, name: 'Orchard' }] });
  await expect.poll(() => row('two')?.portfolioName).toBe('Orchard');
  save({ namesAllowedAt: null });
  await expect.poll(() => row('two')).toEqual(finished);
});

it('says that a conversation can be read once its agreement is proven', async () => {
  const { row, save } = await watching(true);
  save({});
  await expect.poll(() => row('one')).toMatchObject({ canSend: true, canAnswer: false, canRead: true });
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
  await expect.poll(() => rows().filter(item => item.canSend === true).length).toBe(200);
});
