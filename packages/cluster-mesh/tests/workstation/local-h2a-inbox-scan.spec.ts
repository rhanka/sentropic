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
