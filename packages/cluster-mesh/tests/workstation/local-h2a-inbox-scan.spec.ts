import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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

function writeAliasIndex0483() {
  writeFileSync(io.file, '\0'.repeat(134) + alias('first', 'old') + '\n' + alias('second', 'old') + '\n');
  const dir = io.file + '.launch-index-v1';
  mkdirSync(dir);
  // Buckets captured from 0.48.3. Only the second claim (byte 229) was indexed.
  const generation = 'b93a0589-4804-447d-8f55-746c61f703be';
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const snapshot = {
    '66': { '["owner","old"]': [229] },
    '2c': { '["instance","second"]': [229] },
    '5d': { '["pair","second","old"]': [229] },
  };
  const buckets = Object.fromEntries(Object.entries(snapshot).map(([shard, bucket]) => {
    const file = generation + '-' + shard + '.json';
    const text = JSON.stringify(bucket);
    writeFileSync(join(dir, file), text);
    return [shard, { file, hash: hash(text) }];
  }));
  const { dev, ino, size, mtimeMs, ctimeMs } = statSync(io.file);
  const data = { version: 1, kind: 'aliases', generation, aliasOwner: true, dev, ino, size, mtimeMs, ctimeMs, buckets };
  const manifest = join(dir, 'current.json');
  writeFileSync(manifest, JSON.stringify({ data, hash: hash(JSON.stringify(data)) }));
  return manifest;
}

it.each(['unchanged', 'appended'])('ignores a 0.48.3 alias index until rebuilt (%s log)', state => {
  const manifest = writeAliasIndex0483();
  const original = readFileSync(manifest, 'utf8');
  if (state === 'appended') {
    appendFileSync(io.file, alias('third', 'old') + '\n' + alias('other', 'new') + '\n');
    buildLaunchIndex(io.file, 'aliases', true);
  }
  const checkOwners = () => {
    expectOwner('old', 'first', ['second', 'third']);
    if (state === 'appended') expectOwner('new', 'other', ['first']);
  };
  checkOwners();
  expect(io.reads).toBeGreaterThan(1);
  expect(readFileSync(manifest, 'utf8')).toBe(original);
  const lookup = (...key: string[]) => lookupLaunchRows(io.file, 'aliases', launchLookupKey(...key));
  expect(lookup('instance', 'first')).toBeUndefined();
  expect(lookup('owner', 'old')).toBeUndefined();
  expect(lookup('pair', 'first', 'old')).toBeUndefined();
  expect(lookup('adopted', 'old')).toBeUndefined();

  buildLaunchIndex(io.file, 'aliases');
  expect(lookup('owner', 'old')).toEqual([expect.objectContaining({ instance: 'first' })]);
  const reads = io.reads;
  checkOwners();
  expect(io.reads).toBe(reads);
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

it('retries a completed last row immediately without publishing or reporting the partial parse', () => {
  const row = alias('owner', 'old');
  writeFileSync(io.file, row.slice(0, -1));
  message('old', 'legacy');
  io.afterRead = (file) => {
    if (file !== io.file) return;
    io.afterRead = undefined;
    appendFileSync(io.file, '}\n');
  };
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['legacy']);
  expect(io.reads).toBe(2);
  expect(diagnostics).toEqual([]);
});

it('refuses after the second append and leaves the next scan free to read the stable revision', () => {
  writeFileSync(io.file, 'null\n');
  message('old', 'legacy');
  io.afterRead = (file) => {
    if (file === io.file && io.reads <= 2) appendFileSync(io.file, alias('owner', 'old') + '\n');
  };
  expect(() => store.scanInboxGroups('owner')).toThrow('Incomplete inbox scan');
  expect(io.reads).toBe(2);
  expect(diagnostics).toEqual([]);
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['legacy']);
  expect(io.reads).toBe(3);
});

it('rechecks a partial last row when the writer finishes it between scans', () => {
  writeFileSync(io.file, alias('owner', 'old').slice(0, -1));
  message('old', 'legacy');
  expect(store.scanInboxGroups('owner').size).toBe(0);
  expect(store.scanInboxGroups('owner').size).toBe(0);
  appendFileSync(io.file, '}\n');
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['legacy']);
  expect(io.reads).toBe(2);
});

it('keeps strict envelope checks independent from the shared alias revision', () => {
  writeFileSync(io.file, 'bad\n' + alias('owner', 'old') + '\n');
  message('old', 'legacy');
  const dir = inboxDir(store.paths, 'other');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bad.json'), '{');
  expect(() => store.scanInboxGroups('other')).toThrow('Incomplete inbox scan');
  expect([...store.scanInboxGroups('owner').keys()]).toEqual(['legacy']);
  expect(io.reads).toBe(1);
});

it('drops rows with missing or invalid routing fields before choosing the legacy owner', () => {
  writeFileSync(io.file, [
    '{"legacyInstance":"old","at":"2020"}', '{"instance":"peer","at":"2020"}',
    '{"instance":"peer","legacyInstance":"old","at":""}', '{"instance":"peer","legacyInstance":2,"at":"2020"}',
    alias('', 'old'), alias('peer', ''), alias('owner', 'old'),
  ].join('\n'));
  expectOwner('old', 'owner', ['peer']);
  expect(diagnostics).toEqual([diagnostic(0, 6)]);
});

it('picks up the first alias between scans and drops cached rows when the file disappears', () => {
  const scan = () => [...store.scanInboxGroups('first').keys()];
  message('first', 'direct');
  message('old', 'legacy');
  expect(scan()).toEqual(['direct']);
  writeFileSync(io.file, alias('first', 'old'));
  expect(scan()).toEqual(['direct', 'legacy']);
  rmSync(io.file);
  expect(scan()).toEqual(['direct']);
  writeFileSync(io.file, alias('other', 'old'));
  expect(scan()).toEqual(['direct']);
  expect([...store.scanInboxGroups('other').keys()]).toEqual(['legacy']);
  expect(io.reads).toBe(2);
});

it('notifies both sessions and retains their baselines across an unreadable poll', () => {
  writeFileSync(io.file, '\0bad\n' + alias('owner', 'old') + '\n');
  message('old', 'legacy');
  message('peer', 'direct');
  const { poller, arrivals } = follow('owner', 'peer');
  poller.poll();
  expect(arrivals).toEqual([['owner', 'legacy'], ['peer', 'direct']]);
  io.deny = true;
  message('old', 'next');
  poller.poll();
  expect(poller.current!.inboxIds.get('owner')).toBeUndefined();
  io.deny = false;
  poller.poll();
  expect(arrivals).toEqual([['owner', 'legacy'], ['peer', 'direct'], ['owner', 'next']]);
  expect(io.reads).toBe(1);
});

it('reads 50,000 aliases including two damaged rows once across five scans', () => {
  const actor = (i: number) => 'host:workspace-' + i + ':abcd12345678';
  const rows = Array.from({ length: 50_000 }, (_, i) => alias(actor(i), 'host:workspace-' + i));
  rows[33238] = '\0'.repeat(134) + rows[33238];
  rows[34579] = '\0'.repeat(144) + rows[34579];
  const data = rows.join('\n') + '\n';
  writeFileSync(io.file, data);
  message('host:workspace-49999', 'last');
  const times: number[] = [];
  const results: string[][] = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    try { results.push([...store.scanInboxGroups(actor(49999)).keys()]); }
    catch (error) { results.push([String(error)]); }
    times.push(performance.now() - start);
  }
  console.info('alias scans', JSON.stringify({ ms: times, bytes: io.bytes, reads: io.reads, results }));
  expect(results).toEqual(Array.from({ length: 5 }, () => ['last']));
  expect(io.reads).toBe(1);
  expect(io.bytes).toBe(Buffer.byteLength(data));
  expect(diagnostics).toEqual([diagnostic(2, 0)]);
});
