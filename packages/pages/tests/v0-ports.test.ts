import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxFileBytes, zipEntriesError, zipEntriesIssue, type ZipEntry } from '../core/src/ports/profile.ts';
import { OAUTH_CALLBACK_PATH, LOGOUT_DONE_PATH } from '../server/ports.ts';

const index = { path: 'index.html', size: 1 };

test('v0 auth paths match the registered Pages client', () => {
  assert.equal(OAUTH_CALLBACK_PATH, '/auth/oauth/callback');
  assert.equal(LOGOUT_DONE_PATH, '/auth/logout/done');
});

test('zip entries accept root HTML, nested assets and directory records', () => {
  assert.equal(zipEntriesError([
    { ...index, unixMode: 0o100644 },
    { path: 'assets/', size: 0, unixMode: 0o040755 },
    { path: 'assets/nested/', size: 0 },
    { path: 'assets/nested/theme.CSS', size: 10 },
  ]), '');
});

test('zip entries require an exact root index.html file', () => {
  for (const entries of [[], [{ path: 'nested/index.html', size: 1 }], [{ path: 'index.html/', size: 0 }]]) {
    assert.match(zipEntriesError(entries), /Add index\.html/);
  }
});

test('zip entries reject unsafe paths in files and directories', () => {
  for (const path of [
    '/escape.html', '../escape.html', 'a/../escape.html', 'a/./file.css', 'a//file.css',
    'a\\escape.html', 'C:/escape.html', 'C:escape.html', 'api/file.html', '_reader/',
    'a/%2e%2e/file.css', 'bad\u0000.html', 'bad?.html', '//server/share/file.html',
  ]) {
    assert.match(zipEntriesError([index, { path, size: 0 }]), /File path/, path);
  }
});

test('zip entries reject symlinks, special files and encrypted entries', () => {
  for (const entry of [
    { ...index, unixMode: 0o120777 },
    { path: 'link/', size: 0, unixMode: 0o120777 },
    { ...index, unixMode: 0o010644 },
  ]) {
    assert.match(zipEntriesError([entry]), /regular files and directories/);
  }
  assert.match(zipEntriesError([{ ...index, encrypted: true }]), /Encrypted/);
});

test('zip entries enforce extensions and unique, compatible paths', () => {
  const asset = { path: 'assets/a.js', size: 1 };
  assert.match(zipEntriesError([index, { path: 'notes.txt', size: 1 }]), /File type/);
  assert.match(zipEntriesError([index, { path: 'html', size: 1 }]), /File type/);
  assert.match(zipEntriesError([index, index]), /unique/);
  assert.match(zipEntriesError([index, asset, { path: 'assets/a.js/', size: 0 }]), /unique/);
  assert.match(zipEntriesError([index, { path: 'index.html/a.css', size: 1 }]), /inside a file/);
  assert.match(zipEntriesError([{ path: 'index.html/a.css', size: 1 }, index]), /inside a file/);
});

test('zip entries enforce the inclusive file count and unpacked byte caps', () => {
  const files: ZipEntry[] = [index, ...Array.from({ length: 119 }, (_, n) => ({
    path: `assets/${n}.css`, size: 1,
  }))];
  assert.equal(zipEntriesError([...files, { path: 'assets/', size: 0 }]), '');
  assert.match(zipEntriesError([...files, { path: 'extra.js', size: 0 }]), /120 files/);

  const atByteLimit = ['index.html', 'a.css'].map((path) => ({ path, size: maxFileBytes }));
  assert.equal(zipEntriesError(atByteLimit), '');
  assert.match(zipEntriesError([...atByteLimit, { path: 'extra.js', size: 1 }]), /64 MiB/);
  for (const size of [maxFileBytes + 1, -1, 0.5, Infinity, NaN]) {
    assert.match(zipEntriesError([{ ...index, size }]), /32 MiB/);
  }
  assert.match(zipEntriesError([index, { path: 'assets/', size: 1 }]), /Directory entries/);
});

test('bundle refusals retain the reason and original path', () => {
  for (const [entry, reason] of [
    [{ path: 'report.docx', size: 1 }, 'file-type'],
    [{ path: 'bad%.png', size: 1 }, 'file-path'],
    [{ path: 'large.png', size: maxFileBytes + 1 }, 'file-size'],
    [index, 'file-twice'],
  ] as const) {
    assert.deepEqual([zipEntriesIssue([index, entry])?.reason, zipEntriesIssue([index, entry])?.path], [reason, entry.path]);
  }
  assert.equal(zipEntriesIssue([])?.reason, 'no-index');
});
