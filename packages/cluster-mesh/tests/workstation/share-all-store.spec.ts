/** Many opt-ins in one write, or none (share-all SPEC, row S2). */
import { readFileSync, statSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { setSessionExcluded } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import {
  clearShareOptIn, readShareAllowlist, resolveShareAllowlistFilePath, setShareOptIn, setShareOptIns, shareStoreStamp,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const sandboxes: RemoteAgentSandbox[] = [];
afterEach(() => { for (const sandbox of sandboxes.splice(0)) sandbox.dispose(); });
const setup = () => { const box = createRemoteAgentSandbox(); sandboxes.push(box); return box; };
const request = (index: number) => ({ sid: nativeCatalogueSid(`s${index}`), hostGeneration: `g${index}`, incarnation: `i${index}`,
  ...(index % 2 ? { liveChat: true, historyConsent: HISTORY_CONSENT, claudeProof: String(index % 10).repeat(64) } : {}) });
const requests = Array.from({ length: 30 }, (_, index) => request(index));
const add = (box: RemoteAgentSandbox, more: Partial<Parameters<typeof setShareOptIns>[0]> = {}) =>
  setShareOptIns({ ...box, requests, expectedStoreStamp: shareStoreStamp(box), current: () => true, ...more });
const saved = (box: RemoteAgentSandbox) => readFileSync(resolveShareAllowlistFilePath(box), 'utf8');
/** Everything except what is new on each agreement. */
function comparable(box: RemoteAgentSandbox) {
  const read = readShareAllowlist(box);
  if (!read.ok) throw new Error(read.message);
  return { ...read.file, entries: read.file.entries.map(({ shareRevision, optedInAt, liveChatRevision, historyRevision, ...entry }) => {
    for (const revision of [liveChatRevision, historyRevision]) expect([undefined, shareRevision]).toContain(revision);
    return { ...entry, live: liveChatRevision !== undefined, history: historyRevision !== undefined };
  }) };
}

it('writes the same list as thirty single agreements, and keeps the other entries', () => {
  const [one, many] = [setup(), setup()];
  for (const box of [one, many]) {
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('kept'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    expect(clearShareOptIn(nativeCatalogueSid('stopped'), box).ok).toBe(true);
  }
  for (const item of requests) expect(setShareOptIn({ ...one, ...item }).ok).toBe(true);
  const result = add(many);
  expect(result).toMatchObject({ ok: true, excluded: [] });
  expect(result.ok && new Set(result.shared.map(entry => entry.shareRevision)).size).toBe(30);
  expect(comparable(many)).toEqual(comparable(one));
  expect(comparable(many)).toMatchObject({ withdrawnSids: [nativeCatalogueSid('stopped')] });
  expect(comparable(many).entries).toHaveLength(31);
  expect(statSync(resolveShareAllowlistFilePath(many)).mode & 0o777).toBe(0o600);
});

it('writes nothing when the list changed or Remote stopped since it was read', () => {
  const box = setup();
  const expectedStoreStamp = shareStoreStamp(box);
  expect(clearShareOptIn(nativeCatalogueSid('elsewhere'), box).ok).toBe(true);
  const before = saved(box);
  expect(add(box, { expectedStoreStamp })).toMatchObject({ ok: false, reason: 'share-list-changed' });
  expect(add(box, { current: () => false })).toMatchObject({ ok: false, reason: 'remote-stopped' });
  expect(saved(box)).toBe(before);
});

it('leaves out an excluded session, by its own name or an alias', () => {
  const box = setup();
  const alias = `p-${'a'.repeat(32)}`;
  for (const sid of [requests[0]!.sid, alias]) expect(setSessionExcluded(sid, box).ok).toBe(true);
  const aliased = requests.map((item, index) => index === 1 ? { ...item, aliases: [alias] } : item);
  expect(add(box, { requests: aliased })).toMatchObject({ ok: true, excluded: [requests[0]!.sid, requests[1]!.sid] });
  expect(comparable(box).entries).toHaveLength(28);
  const before = saved(box);
  expect(add(box, { requests: [requests[0]!] })).toEqual({ ok: true, shared: [], excluded: [requests[0]!.sid] });
  expect(saved(box)).toBe(before);
});

it('refuses the whole write rather than make the list unreadable', () => {
  const box = setup();
  for (const bad of [requests[0]!, { ...request(40), incarnation: '' }, { ...request(40), hostGeneration: '' }, { ...request(40), sid: 's40' }]) {
    expect(add(box, { requests: [...requests, bad] })).toMatchObject({ ok: false, reason: 'invalid-session' });
  }
  expect(readShareAllowlist(box)).toMatchObject({ ok: true, file: { entries: [] } });
});
