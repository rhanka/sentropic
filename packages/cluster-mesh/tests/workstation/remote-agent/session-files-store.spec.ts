import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SESSION_FILE_MAX_BYTES, SESSION_FILE_PIECE_BYTES, isSessionFileRequest } from '../../../src/trunk/session-files.js';
import { attachmentShare } from '../../../src/workstation/local/h2a/runtime/remote-agent/file-store.js';
import { binding, envelope, filesFixture, kept, pdf, pieces } from './session-files-fixture.js';

it('keeps the verified bytes in private storage and repeats the same upload receipt', () => {
  const { directory, upload } = filesFixture();
  const first = kept(upload(pdf, '../../x @y.pdf'));
  expect(first).toMatchObject({ file: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), name: 'x_y.pdf' });
  expect(upload(pdf, '../../x @y.pdf')).toEqual(first);
  expect(upload(Buffer.from('%PDF-1.7\nother'), 'x.pdf')).toMatchObject({ kind: 'refused', reason: 'file-cut' });
  const parent = join(directory.root, attachmentShare(binding.shareRevision), first.file);
  expect(statSync(parent).mode & 0o777).toBe(0o700);
  expect(statSync(join(parent, first.name)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(parent, first.name))).toEqual(pdf);
});

it('refuses pieces before their turn, repeats, missing pieces, bad lengths and bad digests', () => {
  const { receive } = filesFixture();
  const [first, second, last] = pieces(Buffer.alloc(2 * SESSION_FILE_PIECE_BYTES + 1, 97), 'sample.txt') as
    [ReturnType<typeof pieces>[number], ReturnType<typeof pieces>[number], ReturnType<typeof pieces>[number]];
  const cut = { kind: 'refused', reason: 'file-cut' };
  expect(receive(second)).toMatchObject(cut);
  expect(receive(first)).toMatchObject({ kind: 'got', next: 1 });
  expect(receive(first)).toMatchObject(cut);
  expect(receive(first)).toMatchObject({ kind: 'got', next: 1 });
  expect(receive(last)).toMatchObject(cut);
  expect(receive(first)).toMatchObject({ kind: 'got', next: 1 });
  expect(receive({ ...second, dataB64: 'YQ==' })).toMatchObject(cut);
  expect(receive({ ...first, of: 4 })).toMatchObject(cut);
  const one = pieces(pdf, 'x.pdf')[0]!;
  expect(receive({ ...one, size: pdf.length - 1 } as typeof one)).toMatchObject(cut);
  expect(receive({ ...one, sha256: '0'.repeat(64) } as typeof one)).toMatchObject(cut);
  expect(isSessionFileRequest({ ...envelope, ...second, name: 'unexpected' })).toBe(false);
  expect(isSessionFileRequest({ ...envelope, ...first })).toBe(true);
});

it('limits each file, total reservations and low free space', () => {
  const { shares, receive } = filesFixture();
  const first = pieces(pdf, 'file.pdf')[0]!;
  expect(receive({ ...first, size: SESSION_FILE_MAX_BYTES + 1 } as typeof first)).toMatchObject({ reason: 'file-large' });
  const reservation = {
    ...first, size: SESSION_FILE_MAX_BYTES, of: SESSION_FILE_MAX_BYTES / SESSION_FILE_PIECE_BYTES,
    dataB64: Buffer.alloc(SESSION_FILE_PIECE_BYTES).toString('base64'),
  } as typeof first;
  for (let i = 0; i < 6; i++) {
    const scope = { ...binding, sid: 'native:' + i, shareRevision: 'share-' + i };
    shares.set(scope.sid, scope.shareRevision);
    expect(receive(reservation, scope, Symbol())).toMatchObject(i < 5
      ? { kind: 'got', next: 1 } : { kind: 'refused', reason: 'file-full' });
  }
  const low = filesFixture(() => false);
  expect(low.receive(first)).toMatchObject({ reason: 'file-full' });
});

it('refuses an unexpected storage failure as a cut and lets the same upload be retried', () => {
  const { directory, receive, upload } = filesFixture();
  const bytes = Buffer.alloc(SESSION_FILE_PIECE_BYTES + 1, 97);
  const [first, last] = pieces(bytes, 'notes.txt');
  expect(receive(first!)).toMatchObject({ kind: 'got', next: 1 });
  vi.spyOn(directory, 'keep').mockImplementationOnce(() => { throw new Error('storage unavailable'); });
  expect(receive(last!)).toMatchObject({ kind: 'refused', reason: 'file-cut' });
  expect(upload(bytes, 'notes.txt')).toMatchObject({ kind: 'kept', name: 'notes.txt' });
});

it('allows thirty kept files per session in an hour', () => {
  const { upload, advance } = filesFixture();
  for (let i = 0; i < 30; i++) expect(upload(pdf, 'note.pdf', String(i)).kind).toBe('kept');
  expect(upload(pdf, 'note.pdf', 'next')).toMatchObject({ reason: 'file-full' });
  advance(60 * 60_000);
  expect(upload(pdf, 'note.pdf', 'next').kind).toBe('kept');
});

it('checks file count, byte length and session identity before building a line', () => {
  const { upload, store } = filesFixture();
  const ids = Array.from({ length: 5 }, (_, i) => kept(upload(pdf, 'note.pdf', String(i))).file);
  expect(store.message(binding, ids, 'hello', 'claude')).toEqual({ reason: 'file-many' });
  expect(store.message(binding, ids.slice(0, 1), 'é'.repeat(1701), 'claude')).toEqual({ reason: 'file-text' });
  for (const other of [
    { sid: 'native:other' }, { shareRevision: 'other' }, { generation: 'next' }, { incarnation: 'next' }, { epoch: 2 },
  ]) {
    expect(store.message({ ...binding, ...other }, ids.slice(0, 1), 'hello', 'claude')).toEqual({ reason: 'file-gone' });
  }
  expect(store.message(binding, ids.slice(0, 4), 'hello', 'claude')).toHaveProperty('line');
});
