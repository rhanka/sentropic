/** C10 — insertion mark: corpus places, repeated text, accents, BOM, UTF-16, leading space, empty. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findInsertionMark, insertionMark } from '../server/insertion-mark.ts';
import { readerAgentInsertion } from '../server/router.ts';

const fold = (bytes: Buffer) => Buffer.from(bytes.map((c) => (c >= 65 && c <= 90 ? c + 32 : c)));
function check(page: string) {
  const bytes = Buffer.from(page, 'latin1');
  const mark = insertionMark(bytes);
  assert.ok(mark, page);
  assert.equal(mark.offset, readerAgentInsertion(bytes).offset, page);
  assert.ok(mark.find.length >= 1 && mark.find.length <= 64, page);
  const first = fold(bytes).indexOf(fold(mark.find));
  const suffix = bytes.subarray(mark.offset - mark.find.length, mark.offset).equals(mark.find);
  assert.equal(first, suffix ? mark.offset - mark.find.length : mark.offset, page);
  assert.equal(mark.after, !suffix, page);
  return mark;
}

test('corpus places: the mark ends at the insertion place and occurs first there', () => {
  for (const page of [
    '<!doctype html><head><title>t</title></head><body>x</body>', '<HTML><HEAD><TITLE>t</TITLE></HEAD><BODY>x',
    '<!doctype html><p>hi</p>', '<head><title>t</title></head><p>x', '<!doctype html>\r\n<head><title>Café</title></head>',
  ]) check(page);
});

test('repeated text: a longest text seen earlier moves the mark to what follows the place', () => {
  const page = '<!-- <head> --><!doctype html><head><title>t</title>';
  assert.ok(check(page).find.length > 6, page);
  const block = `${'a'.repeat(58)}<head>`;
  const bytes = Buffer.from(`${block}${block}<title>${'z'.repeat(60)}</title>`);
  const direct = findInsertionMark(bytes, 128);
  assert.equal(direct?.offset, 128);
  assert.equal(direct?.after, true);
  assert.equal(direct?.find.toString('latin1'), bytes.subarray(128, 192).toString('latin1'));
});

test('accents: only ASCII letters fold, as nginx does', () => {
  // The sixty-four bytes before the place differ from the earlier copy only by É against é.
  const before = Buffer.from([0xc9]), after = Buffer.from([0xe9]);
  const atPlace = Buffer.concat([after, Buffer.from(`${'a'.repeat(57)}<head>`)]);
  const accented = Buffer.concat([before, Buffer.from(`${'a'.repeat(57)}<head>MIDDLE`), atPlace, Buffer.from('tail')]);
  assert.deepEqual(findInsertionMark(accented, 134)?.find, atPlace);
  // ASCII case does fold: the earlier copy matches, so the text after the place is the mark.
  const lower = `${'a'.repeat(58)}<head>`, upper = `${'A'.repeat(58)}<HEAD>`;
  const foldedBytes = Buffer.from(`${lower}${upper}${'q'.repeat(80)}`);
  const folded = findInsertionMark(foldedBytes, 128);
  assert.equal(folded?.find.toString('latin1'), foldedBytes.subarray(128, 192).toString('latin1'));
});

test('byte order marks: UTF-8 skipped, UTF-16 refused by its first bytes', () => {
  const page = '<!doctype html><head><title>t</title></head>';
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const marked = insertionMark(Buffer.concat([bom, Buffer.from(page)]));
  assert.ok(marked);
  assert.equal(marked.offset, readerAgentInsertion(Buffer.concat([bom, Buffer.from(page)])).offset);
  assert.notEqual(marked.find[0], 0xef);
  for (const [name, head] of [['utf16le', [0xff, 0xfe]], ['utf16be', [0xfe, 0xff]]] as const) {
    const body = Buffer.from(page, 'utf16le');
    if (name === 'utf16be') body.swap16();
    assert.equal(insertionMark(Buffer.concat([Buffer.from(head), body])), undefined, name);
  }
});

test('leading space without doctype or head, and empty pages, get no mark', () => {
  assert.equal(insertionMark(Buffer.from(' <p>hi</p>')), undefined);
  assert.equal(insertionMark(Buffer.alloc(0)), undefined);
  assert.equal(findInsertionMark(Buffer.from(''), 0), undefined);
  assert.equal(findInsertionMark(Buffer.from(' x'), 0), undefined);
});

test('usable text: controls and edge spaces excluded, sixty-four bytes at most, prefix fallback', () => {
  assert.equal(findInsertionMark(Buffer.from('ab\u0001<head>'), 9)?.find.toString('latin1'), '<head>');
  const afterSpace = findInsertionMark(Buffer.from('<head> x'), 7);
  assert.deepEqual([afterSpace?.offset, afterSpace?.find.toString('latin1')], [7, 'x']);
  assert.equal(afterSpace?.after, true);
  const capped = findInsertionMark(Buffer.from(`${'a'.repeat(100)}<head>`), 106);
  assert.equal(capped?.find.length, 64);
  assert.equal(findInsertionMark(Buffer.from('hello <b>x</b>'), 0)?.find.toString('latin1'), 'hello <b>x</b>');
  assert.equal(findInsertionMark(Buffer.from('abc'), 4), undefined);
});

test('the find text owns its backing store instead of retaining the shared pool', () => {
  const mark = check('<!doctype html><head><title>t</title></head><body>x</body>');
  assert.equal(mark.find.buffer.byteLength, mark.find.length);
});
