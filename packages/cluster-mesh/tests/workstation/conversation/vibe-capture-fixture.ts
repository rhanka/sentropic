// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createVibeAdapter } from '../../../src/workstation/conversation/adapters/vibe/index.js';

export const root = { sid: 'share', identity: 'generation', pid: 4200, start: '15', uid: 1000 };
export const nativeId = '00000000-0000-4000-8000-000000000001';
const directory = '/fixture/unified/' + nativeId;
const format = 'mistral.vibe.unified-session-store/v1';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const logId = 'a'.repeat(32);
const name = '0000000000000001-' + logId + '.jsonl';

export function message(id: string, role = 'user', text = 'hello', extra = {}) {
  return { type: 'message', id, role, sessionId: nativeId, turnId: 'turn-1',
    generationStatus: 'completed', source: role === 'user' ? 'turn_start' : 'harness',
    outcome: role === 'assistant' ? { type: 'committed' } : null,
    content: [{ type: 'text', text }], ...extra };
}

export function envelope(entries: unknown[], status = 'in_progress') {
  return { format: 'harness.public-session-state/v1',
    session: { id: nativeId, rootSessionId: nativeId, parentSessionId: null, title: 'Fixture',
      status: { type: status === 'in_progress' ? 'running' : 'idle' } },
    history: { entries, cursor: { before: null, after: null } },
    latestTurn: { id: 'turn-1', sessionId: nativeId, status } };
}

export function fixture(entries: unknown[], layout: 'generation' | 'log' = 'generation') {
  const journal = layout === 'log' ? 'logs/' + name : 'journal/0000000000000004.jsonl';
  const files = new Map<string, { key: string; bytes: Buffer }>();
  const owner = { pid: root.pid, start: root.start, cwd: '/fixture', nativeId, version: '3.2.7', directory,
    identity: 'lease-1', storeKey: 'store-1' };
  let discovery: () => Promise<typeof owner | 'ambiguous' | 'ended'> = async () => owner;
  const adapter = createVibeAdapter({
    discover: () => discovery(),
    list: async () => [name],
    read: async (path, maximum, signal) => {
      signal.throwIfAborted();
      const file = files.get(path);
      if (file && file.bytes.length > maximum) throw new Error('fixture limit');
      return file ?? null;
    },
  });
  function file(path: string, bytes: string | Buffer, key = path) {
    files.set(join(directory, path), { key, bytes: Buffer.from(bytes) });
  }
  function document(path: string, value: unknown) {
    const json = JSON.stringify(value);
    file(path, json + '\n');
    return hash(json);
  }
  let previous: string | null = null;
  let sequence = layout === 'log' ? 0 : 3;
  let committed = '';
  function append(type: string, payload: object, torn = false) {
    const unsigned = JSON.stringify({ payload, previous_record_sha256: previous,
      recovery_journal_record_version: 1, sequence: ++sequence, type });
    previous = hash(unsigned);
    const row = unsigned.replace(',"recovery_journal_record_version"', `,"record_sha256":"${previous}","recovery_journal_record_version"`);
    committed += row + '\n';
    file(journal, torn ? committed.slice(0, -1) : committed);
  }
  const chunk = JSON.stringify(entries);
  const chunks = [hash(chunk)];
  file('chunks/' + chunks[0] + '.json.gz', gzipSync(chunk + '\n'));
  const base = layout === 'log' ? 2 : 3;
  const documentDir = layout === 'log' ? 'documents' : 'generations/0000000000000003';
  const projection = { path: 'projection-state.json', chunks, sha256: document(documentDir + '/projection-state.json',
    { session_id: nativeId, projection_state_version: 1, snapshot_sequence: base, snapshot: envelope([]) }) };
  if (layout === 'log') {
    document('CURRENT', { store_format: format, store_format_minor: 12, session_id: nativeId, layout: 'log' });
    append('log_header', { log_id: logId, session_id: nativeId });
    append('checkpoint', { projection_state: projection });
  } else {
    const generation = '0000000000000003';
    const manifest = document(documentDir + '/manifest.json', { manifest_version: 1, session_id: nativeId, generation,
      snapshot_sequence: base, projection_state: projection,
      recovery_journal_segment: { path: journal, first_sequence: base + 1 } });
    document('CURRENT', { store_format: format, store_format_minor: 10, session_id: nativeId, generation,
      snapshot_sequence: base, manifest_sha256: manifest });
    file(journal, '');
  }
  return {
    adapter, owner, file, append, journal,
    flush: () => file(journal, committed),
    discover: (next: typeof discovery) => { discovery = next; },
    async open(signal = new AbortController().signal) {
      const probe = await adapter.probe(root, null, signal);
      if (probe.state !== 'bound') throw new Error(probe.state);
      return adapter.open(probe.binding, signal);
    },
  };
}
