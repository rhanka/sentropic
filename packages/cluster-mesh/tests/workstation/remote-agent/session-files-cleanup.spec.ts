import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { SESSION_IMAGE_MAX_BYTES } from '../../../src/trunk/session-files.js';
import { AttachmentDirectory } from '../../../src/workstation/local/h2a/runtime/remote-agent/file-directory.js';
import { attachmentShare, SessionFileStore } from '../../../src/workstation/local/h2a/runtime/remote-agent/file-store.js';
import { binding, filesFixture, kept, pdf, pieces } from './session-files-fixture.js';

function png(width: number) {
  const image = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
  image.writeUInt32BE(13, 8);
  image.write('IHDR', 12);
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(3, 20);
  return image;
}

function office(main: string) {
  const entries = ['[Content_Types].xml', main].map(name => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(name.length, 28);
    return Buffer.concat([header, Buffer.from(name)]);
  });
  const central = Buffer.concat(entries);
  const start = Buffer.from([80, 75, 3, 4]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(start.length, 16);
  return Buffer.concat([start, central, end]);
}

it('checks image headers, text encoding and the Office container type', () => {
  const { upload } = filesFixture();
  const image = png(4000);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 3, 0, 2, 1]);
  expect(kept(upload(image, 'map.PNG', 'png')).name).toBe('map.png');
  expect(kept(upload(jpeg, 'map.jpeg', 'jpeg')).name).toBe('map.jpg');
  expect(kept(upload(Buffer.from('résumé'), 'résumé.md', 'text')).name).toBe('r_sum_.md');
  expect(kept(upload(Buffer.from('# Markup\nAn example with <svg>'), 'syntax.md', 'syntax')).name).toBe('syntax.md');
  expect(kept(upload(Buffer.from('# Notes'), 'CLAUDE.local.md', 'notes')).name).toBe('file-claude.local.md');
  expect(kept(upload(office('word/document.xml'), 'letter.docx', 'office')).name).toBe('letter.docx');
  expect(kept(upload(office('xl/workbook.xml'), 'sheet.xlsx', 'sheet')).name).toBe('sheet.xlsx');
  expect(kept(upload(office('ppt/presentation.xml'), 'deck.pptx', 'deck')).name).toBe('deck.pptx');
  for (const [bytes, name] of [
    [png(4001), 'wide.png'], [pdf, 'wrong.png'], [image, 'false.pdf'], [office('word/document.xml'), 'false.xlsx'],
    [Buffer.from([0xc0, 0xaf]), 'bad.txt'], [Buffer.from('<svg>synthetic</svg>'), 'bad.txt'],
    [Buffer.from('<!doctype html><html></html>'), 'bad.html'],
  ] as const) {
    expect(upload(bytes, name, name)).toMatchObject({ reason: 'file-type' });
  }
  const tooLarge = Buffer.concat([image, Buffer.alloc(SESSION_IMAGE_MAX_BYTES + 1 - image.length)]);
  expect(upload(tooLarge, 'big.png', 'big')).toMatchObject({ reason: 'file-large' });
});

it('refuses a redirected storage folder and leaves the target alone', () => {
  const { directory, runtime, store, upload } = filesFixture();
  const outside = join(runtime, 'elsewhere');
  mkdirSync(outside, { mode: 0o700 });
  writeFileSync(join(outside, 'test'), 'untouched');
  rmdirSync(directory.root);
  symlinkSync(outside, directory.root, 'dir');
  expect(store.ready(binding.shareRevision)).toBe(false);
  expect(upload(pdf)).toMatchObject({ reason: 'file-full' });
  expect(readFileSync(join(outside, 'test'), 'utf8')).toBe('untouched');
});

it('removes interrupted uploads on drop, channel closure and expiry', () => {
  const { channel, directory, store, receive, advance } = filesFixture();
  const share = join(directory.root, attachmentShare(binding.shareRevision));
  const [first, last] = pieces(Buffer.alloc(4097, 97), 'multi.txt');
  for (const mode of ['drop', 'channel', 'idle']) {
    expect(receive(first!)).toMatchObject({ kind: 'got' });
    expect(readdirSync(share)).toHaveLength(1);
    if (mode === 'drop') store.drop(channel, 'upload');
    else if (mode === 'channel') store.drop(channel);
    else { advance(30_000); store.clean(); }
    expect(readdirSync(share)).toHaveLength(0);
    expect(receive(last!)).toMatchObject({ reason: 'file-cut' });
  }
});

it('keeps a typed file for up to a day and an unused file for ten minutes', () => {
  const { directory, upload, store, advance } = filesFixture();
  const share = join(directory.root, attachmentShare(binding.shareRevision));
  const unused = kept(upload(pdf, 'note.pdf', 'unused')).file;
  const typed = kept(upload(pdf, 'note.pdf', 'typed')).file;
  const message = store.message(binding, [typed], 'read this', 'codex');
  expect('reserve' in message && message.reserve()).toBe(true);
  advance(10 * 60_000);
  store.clean();
  expect(existsSync(join(share, unused))).toBe(false);
  expect(existsSync(join(share, typed))).toBe(true);
  advance(23 * 60 * 60_000 + 50 * 60_000);
  store.clean();
  expect(existsSync(join(share, typed))).toBe(false);
});

it('cleans ended shares, including orphan directories on startup and shutdown', () => {
  const { runtime, directory, upload, store, shares } = filesFixture();
  const second = { ...binding, sid: 'native:second', shareRevision: 'second' };
  shares.set(second.sid, second.shareRevision);
  kept(upload(pdf, 'note.pdf', 'held'));
  kept(upload(pdf, 'other.pdf', 'other', second));
  const firstDir = join(directory.root, attachmentShare(binding.shareRevision));
  const secondDir = join(directory.root, attachmentShare(second.shareRevision));
  store.close();
  expect(existsSync(firstDir)).toBe(true);
  shares.delete(second.sid);
  const restarted = new SessionFileStore(new AttachmentDirectory(runtime), { liveShares: () => shares });
  onTestFinished(() => restarted.close());
  expect(existsSync(secondDir)).toBe(false);
  shares.delete(binding.sid);
  restarted.close();
  expect(existsSync(firstDir)).toBe(false);
});

it('cleans retained files when their native session exits after a restart', () => {
  const { directory, upload, store, shares } = filesFixture();
  kept(upload(pdf));
  store.close();
  const restarted = new SessionFileStore(directory, {
    liveShares: () => shares,
    shareAt: (sid, generation, incarnation) => sid === binding.sid && generation === binding.generation &&
      incarnation === binding.incarnation ? binding.shareRevision : undefined,
  });
  onTestFinished(() => restarted.close());
  const path = join(directory.root, attachmentShare(binding.shareRevision));
  expect(existsSync(path)).toBe(true);
  restarted.withdraw(binding.sid, undefined, binding.generation, 'stale');
  expect(existsSync(path)).toBe(true);
  restarted.withdraw(binding.sid, undefined, binding.generation, binding.incarnation);
  expect(existsSync(path)).toBe(false);
});
