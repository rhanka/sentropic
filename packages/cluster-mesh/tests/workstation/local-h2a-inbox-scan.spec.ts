import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEnvelope } from '../../src/workstation/local/h2a/envelope.js';
import { legacyAliasOwner, listIdentityAliases } from '../../src/workstation/local/h2a/runtime/identity/migration.js';
import { buildLaunchIndex, launchLookupKey, lookupLaunchRows } from '../../src/workstation/local/h2a/runtime/local-files/launch-index.js';
import { inboxDir } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { NotificationDispatcher, NotificationSnapshotPoller } from '../../src/workstation/local/h2a/runtime/mcp/notifications.js';
import { SessionRegistry } from '../../src/workstation/local/h2a/runtime/mcp/sessions.js';

const io = vi.hoisted(() => ({
  file: '', reads: 0, bytes: 0, deny: false, afterRead: undefined as ((path: string) => void) | undefined,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    accessSync(path: string, mode?: number) {
      if (path === io.file && io.deny) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      fs.accessSync(path, mode);
    },
    readFileSync(path: string, ...args: []) {
      if (path === io.file && io.deny) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      const data = fs.readFileSync(path, ...args);
      if (path === io.file) {
        io.reads++;
        io.bytes += Buffer.byteLength(data);
      }
      io.afterRead?.(path);
      return data;
    },
  };
});

const at = '2026-12-24T00:00:00Z';
function alias(instance: string, legacyInstance: string, time = at) {
  return JSON.stringify({ instance, legacyInstance, at: time, adoptedKeyring: false });
}

let root: string;
let store: ReturnType<typeof createLocalStore>;
let diagnostics: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inbox-scan-'));
  mkdirSync(join(root, 'identity'));
  Object.assign(io, { file: join(root, 'identity', 'aliases.jsonl'), reads: 0, bytes: 0, deny: false, afterRead: undefined });
  store = createLocalStore({ root, disableConsentHistoryMaintenance: true });
  diagnostics = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => { diagnostics.push(String(line)); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function message(instance: string, id: string) {
  store.putInboxMessage(instance, createEnvelope({
    id, type: 'event', actor: { instance: 'sender', role: 'AGENTS', scope: 'test' }, body: {},
  }));
}

function diagnostic(recovered: number, skipped: number) {
  return `[h2a] inbox scan recovered_alias_rows=${recovered} skipped_alias_rows=${skipped}\n`;
}

it('reads a damaged revision once across actors and reports only counts', () => {
  const contents = [
    '\0\0' + alias('owner', 'old'), alias('other', 'elsewhere'), '   ',
    '{"instance":"intruder","legacyInstance":"old"}', 'null', alias('second', 'old'), '{"private":',
  ].join('\n');
  writeFileSync(io.file, contents);
  message('old', 'found');
  message('other', 'direct');
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['found']);
  expect([...store.scanInboxGroups('other').keys()]).toEqual(['direct']);
  expect(store.scanInboxGroups('intruder').size).toBe(0);
  expect(io.reads).toBe(1);
  expect(diagnostics).toEqual([diagnostic(1, 3)]);
  appendFileSync(io.file, '\n{}\n');
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['found']);
  expect(store.scanInboxGroups('other').size).toBe(1);
  expect(io.reads).toBe(2);
  expect(diagnostics).toEqual([diagnostic(1, 3), diagnostic(1, 4)]);
  expect(readFileSync(io.file, 'utf8')).toBe(contents + '\n{}\n');
});

function expectOwner(legacy: string, owner: string, others: string[]) {
  message(legacy, legacy);
  for (const actor of others) {
    expect(store.scanInboxGroups(actor).has(legacy)).toBe(false);
    expect(store.readInbox(actor)).toEqual([]);
    expect(store.popInboxMessage(actor, legacy)).toBeUndefined();
  }
  expect([...store.scanInboxGroups(owner).keys()]).toEqual([legacy]);
  expect(store.readInbox(owner).map(e => e.id)).toEqual([legacy]);
  expect(store.popInboxMessage(owner, legacy)?.id).toBe(legacy);
  expect(store.readInbox(owner)).toEqual([]);
}

it.each(['log', 'index', 'tail'])('agrees on every damaged fixture owner for scan, read and pop via the %s', source => {
  const contents = [
    '\0'.repeat(134) + alias('first', 'old'), alias('second', 'old'), '   ',
    '{"instance":"intruder","legacyInstance":"elsewhere"}', 'null', alias('other', 'elsewhere'),
    '\0'.repeat(144) + alias('first', 'third'), alias('intruder', 'third'), '{"private":',
  ].join('\n');
  writeFileSync(io.file, source === 'tail' ? '' : contents + (source === 'log' ? '' : '\n'));
  if (source !== 'log') buildLaunchIndex(io.file, 'aliases');
  if (source === 'tail') appendFileSync(io.file, contents + '\n');
  expect(listIdentityAliases(root).map(a => a.instance)).toEqual(['first', 'second', 'other', 'first', 'intruder']);
  for (const [legacy, owner] of [['old', 'first'], ['elsewhere', 'other'], ['third', 'first']]) {
    if (source !== 'log') {
      const indexed = lookupLaunchRows(io.file, 'aliases', launchLookupKey('owner', legacy));
      expect(indexed).toEqual([expect.objectContaining({ instance: owner })]);
    }
    expect(legacyAliasOwner(root, legacy)?.instance).toBe(owner);
    expectOwner(legacy, owner, ['first', 'second', 'other', 'intruder'].filter(a => a !== owner));
  }
  expect(readFileSync(io.file, 'utf8').trimEnd()).toBe(contents);
});

it('keeps the first claimant behind leading NUL bytes when a second claimant has the same time', () => {
  writeFileSync(io.file, '\0'.repeat(134) + alias('first', 'old') + '\n' + alias('second', 'old'));
  expectOwner('old', 'first', ['second']);
});

it('preserves readInbox ownership for an unreadable first claim and never removes interior or trailing NULs', () => {
  const first = alias('first', 'old');
  writeFileSync(io.file, [
    '\0'.repeat(144) + first.slice(0, -1), first.replace('first', 'fi\0rst'),
    first + '\0', ' \0' + first, alias('second', 'old'),
  ].join('\n'));
  message('old', 'previous');
  expect(store.readInbox('second').map(e => e.id)).toEqual(['previous']);
  expect(store.popInboxMessage('second', 'previous')?.id).toBe('previous');
  expectOwner('old', 'second', ['first']);
});

it('limits identical counts across stores and revisions for one hour and reports each count change', () => {
  const other = createLocalStore({ root, disableConsentHistoryMaintenance: true });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  writeFileSync(io.file, '\0' + alias('owner', 'old') + '\nnull\n');
  store.scanInboxGroups('owner');
  other.scanInboxGroups('owner');
  clock.mockReturnValue(now + 3_599_999);
  appendFileSync(io.file, alias('peer', 'more') + '\n');
  other.scanInboxGroups('peer');
  expect(diagnostics).toEqual([diagnostic(1, 1)]);
  clock.mockReturnValue(now + 3_600_000);
  appendFileSync(io.file, alias('peer', 'next') + '\n');
  store.scanInboxGroups('owner');
  other.scanInboxGroups('peer');
  appendFileSync(io.file, '\0' + alias('peer', 'more') + '\n');
  other.scanInboxGroups('peer');
  appendFileSync(io.file, '{}\n');
  store.scanInboxGroups('owner');
  expect(diagnostics).toEqual([diagnostic(1, 1), diagnostic(1, 1), diagnostic(2, 1), diagnostic(2, 2)]);
});

it('reads a clean log once across actors and preserves earliest ownership and ties in file order', () => {
  writeFileSync(io.file, [alias('late', 'old', '2026-12-25'), alias('first', 'old'), alias('tie', 'old')].join('\n'));
  message('old', 'found');
  expect(store.scanInboxGroups('late').size).toBe(0);
  expect([...store.scanInboxGroups('first').keys()]).toEqual(['found']);
  expect(io.reads).toBe(1);
  expect(store.scanInboxGroups('tie').size).toBe(0);
  expect(diagnostics).toEqual([]);
});

function follow(...instances: string[]) {
  const registry = new SessionRegistry(root, { autoHeartbeat: false });
  vi.spyOn(registry, 'list').mockReturnValue(instances.map(instance => ({
    sessionId: instance, instance, state: 'live', startedAt: at, heartbeatAt: at,
    interests: { scopes: [], negotiations: [] }, subscribedTopics: ['inbox.envelope_arrived'],
  })));
  const arrivals: unknown[] = [];
  const dispatcher = new NotificationDispatcher(registry, store, root, ({ params }) => {
    arrivals.push([params.sessionId, params.data.envelopeId]);
  }, 0);
  const poller = new NotificationSnapshotPoller({ store, root, scanFreshPeers: () => [] }, 0);
  dispatcher.useSharedPoller(poller);
  return { poller, arrivals };
}

it('delivers a new message through the shared poller before the first alias exists', () => {
  const { poller, arrivals } = follow('owner');
  poller.poll();
  expect(poller.current!.inboxIds.get('owner')).toEqual([]);
  message('owner', 'direct');
  poller.poll();
  poller.poll();
  expect(arrivals).toEqual([['owner', 'direct']]);
  expect(existsSync(io.file)).toBe(false);
  expect(io.reads).toBe(0);
});

it('distinguishes empty aliases from an I/O failure on a fresh or cached read', () => {
  const { poller } = follow('owner');
  const poll = () => { poller.poll(); return poller.current!.inboxIds.get('owner'); };
  writeFileSync(io.file, '');
  expect(poll()).toEqual([]);
  message('old', 'arrived');
  appendFileSync(io.file, alias('owner', 'old'));
  io.deny = true;
  expect(poll()).toBeUndefined();
  io.deny = false;
  expect(poll()).toEqual(['arrived']);
  io.deny = true;
  expect(poll()).toBeUndefined();
  io.deny = false;
  expect(poll()).toEqual(['arrived']);
  expect(diagnostics).toEqual([]);
});

it('refuses a failed alias lookup when identity is not a directory', () => {
  const identity = join(root, 'identity');
  rmSync(identity, { recursive: true });
  writeFileSync(identity, '');
  expect(() => store.scanInboxGroups('owner')).toThrow('Incomplete inbox scan');
});

it('refuses non-regular alias paths including a link to a regular file', () => {
  mkdirSync(io.file);
  expect(() => store.scanInboxGroups('owner')).toThrow('Incomplete inbox scan');
  rmSync(io.file, { recursive: true });
  writeFileSync(join(root, 'regular'), '');
  symlinkSync(join(root, 'regular'), io.file);
  expect(() => store.scanInboxGroups('owner')).toThrow('Incomplete inbox scan');
});

it.each(['create', 'remove', 'replace', 'truncate'])('refuses a mid-scan %s and sees it next time', change => {
  const row = alias('owner', 'old') + '\n';
  if (change !== 'create') writeFileSync(io.file, change === 'replace' ? '' : row);
  message('owner', 'direct');
  message('old', 'legacy');
  io.afterRead = (file) => {
    if (file !== join(inboxDir(store.paths, 'owner'), 'direct.json')) return;
    io.afterRead = undefined;
    if (change === 'remove') rmSync(io.file);
    else if (change === 'replace') {
      writeFileSync(io.file + '.new', row);
      renameSync(io.file + '.new', io.file);
    } else writeFileSync(io.file, change === 'create' ? row : '');
  };
  expect(() => store.scanInboxGroups('owner')).toThrow('Incomplete inbox scan');
  const expected = change === 'create' || change === 'replace' ? ['direct', 'legacy'] : ['direct'];
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(expected);
});

it.each([false, true])('retries an append during envelope reads immediately (cached %s)', cached => {
  writeFileSync(io.file, cached ? '' : alias('owner', 'old').slice(0, -1));
  message('owner', 'direct');
  message('old', 'legacy');
  if (cached) expect([...store.scanInboxGroups('owner').keys()]).toEqual(['direct']);
  io.afterRead = (file) => {
    if (file !== join(inboxDir(store.paths, 'owner'), 'direct.json')) return;
    io.afterRead = undefined;
    appendFileSync(io.file, cached ? alias('owner', 'old') + '\n' : '}\n');
  };
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['direct', 'legacy']);
  expect(store.scanInboxGroups('owner').size).toBe(2);
  expect(io.reads).toBe(2);
  expect(diagnostics).toEqual([]);
});
