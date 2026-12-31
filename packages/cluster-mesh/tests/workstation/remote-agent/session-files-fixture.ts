import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import {
  SESSION_FILE_PIECE_BYTES, SESSION_FILE_TYPES, type SessionFilePiece, type SessionFileReply,
} from '../../../src/trunk/session-files.js';
import { AttachmentDirectory } from '../../../src/workstation/local/h2a/runtime/remote-agent/file-directory.js';
import {
  SessionFileStore, type FileBinding,
} from '../../../src/workstation/local/h2a/runtime/remote-agent/file-store.js';

export const pdf = Buffer.from('%PDF-1.7\nsynthetic document\n');
export const binding: FileBinding = { sid: 'native:demo', shareRevision: 'test-share', generation: 'g', incarnation: 'i', epoch: 1 };
export const envelope = { v: 1, t: 'x-sx-file', ch: 2, s: 2 } as const;

export function filesFixture(hasSpace = () => true) {
  const runtime = mkdtempSync(join(tmpdir(), 'station-files-'));
  const directory = new AttachmentDirectory(runtime);
  const shares = new Map([[binding.sid, binding.shareRevision]]);
  let now = Date.now();
  const store = new SessionFileStore(directory, { liveShares: () => shares, now: () => now, hasSpace });
  onTestFinished(() => { store.close(); rmSync(runtime, { recursive: true, force: true }); });
  const channel = Symbol();
  const receive = (piece: SessionFilePiece, scope = binding, key = channel) =>
    store.piece(key, scope, piece, SESSION_FILE_TYPES).at(-1)!;
  const upload = (bytes: Buffer, name = 'note.pdf', id = 'upload', scope = binding) => {
    let reply: SessionFileReply | undefined;
    for (const piece of pieces(bytes, name, id, scope)) reply = receive(piece, scope);
    return reply!;
  };
  return { runtime, directory, shares, store, channel, receive, upload, advance: (ms: number) => { now += ms; } };
}

export function pieces(bytes: Buffer, name: string, upload = 'upload', scope = binding): SessionFilePiece[] {
  const of = Math.max(1, Math.ceil(bytes.length / SESSION_FILE_PIECE_BYTES));
  const chunk = (n: number) => ({
    kind: 'piece' as const, upload, n, of,
    dataB64: bytes.subarray(n * SESSION_FILE_PIECE_BYTES, (n + 1) * SESSION_FILE_PIECE_BYTES).toString('base64'),
  });
  return [{ ...chunk(0), name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    epoch: scope.epoch, grantExpiresAtMs: Date.now() + 60_000 },
  ...Array.from({ length: of - 1 }, (_, i) => chunk(i + 1))];
}

export function kept(reply: SessionFileReply) {
  if (reply.kind !== 'kept') throw new Error('expected a kept file, received ' + JSON.stringify(reply));
  return reply;
}
