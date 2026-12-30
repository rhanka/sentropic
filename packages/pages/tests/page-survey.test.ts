/** C11c — page survey: one page per case, totals, stop, one read at a time, and no text or value leaves. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPageSurvey, surveyHeaderName, type SurveyEntry } from '../server/v1/page-survey.ts';
import type { FilesReport } from '../server/app.ts';

const page = (hex: string, size = 0): SurveyEntry => ({ pageId: `123e4567-e89b-42d3-a456-${hex.slice(0, 12)}`, hex, size, current: true });
const okPage = Buffer.from('<!doctype html><head><title>SECRET_TITLE</title></head><body>SECRET_TEXT</body>');
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };

test('totals: one page per case, each content once, and names sanitized and sorted', async () => {
  const events: FilesReport[] = [];
  const entries = [
    { ...page('a'.repeat(64)), size: okPage.length },
    { ...page('b'.repeat(64)), current: false },
    page('c'.repeat(64)),
    page('d'.repeat(64)),
    { ...page('e'.repeat(64)), size: 0 },
    page('a'.repeat(64)),
  ];
  const survey = createPageSurvey({
    list: async () => entries,
    readPrefix: async (entry) => {
      if (entry.hex.startsWith('b')) return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<head>', 'utf16le')]);
      if (entry.hex.startsWith('c')) return Buffer.from(' <p>SECRET_TEXT</p>');
      if (entry.hex.startsWith('d')) throw Error('SECRET_ADDRESS with SECRET_TEXT');
      if (entry.hex.startsWith('e')) return Buffer.alloc(0);
      return okPage;
    },
    report: (event) => events.push(event),
    names: () => ['x-amz-meta-test', 'content-type', 'bad name', 'content-type', 'x'.repeat(65)],
  });
  await survey.run();
  assert.deepEqual(events, [
    { kind: 'no-place', pageId: entries[1].pageId, reason: 'utf-16', current: false },
    { kind: 'no-place', pageId: entries[2].pageId, reason: 'no-text', current: true },
    { kind: 'survey', files: 5, ok: 2, utf16: 1, no_text: 1, unread: 1, names: ['content-type', 'other', 'x-amz-meta-test'] },
  ]);
  const shown = JSON.stringify(events);
  for (const secret of ['SECRET_TEXT', 'SECRET_TITLE', 'SECRET_ADDRESS']) assert.ok(!shown.includes(secret), secret);
});

test('one read at a time: the next file waits for the blocked read', async () => {
  const gate = deferred();
  const started = deferred();
  let active = 0, calls = 0, maxActive = 0;
  const survey = createPageSurvey({
    list: async () => [page('a'.repeat(64)), page('b'.repeat(64)), page('c'.repeat(64))],
    readPrefix: async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.resolve();
      await gate.promise;
      active -= 1;
      return okPage;
    },
    report: () => undefined,
    names: () => [],
  });
  const running = survey.run();
  await started.promise;
  assert.equal(calls, 1);
  gate.resolve();
  await running;
  assert.equal(calls, 3);
  assert.equal(maxActive, 1);
});

test('stop: a blocked run reports no totals and reads no further file; an aborted signal reads none', async () => {
  const gate = deferred();
  const started = deferred();
  const events: FilesReport[] = [];
  let calls = 0;
  const survey = createPageSurvey({
    list: async () => [page('a'.repeat(64)), page('b'.repeat(64))],
    readPrefix: async () => {
      calls += 1;
      started.resolve();
      await gate.promise;
      return okPage;
    },
    report: (event) => events.push(event),
    names: () => [],
  });
  const running = survey.run();
  await started.promise;
  survey.stop();
  gate.resolve();
  await running;
  assert.equal(calls, 1);
  assert.equal(events.length, 0);

  const aborted = new AbortController();
  aborted.abort();
  let reads = 0;
  const stopped = createPageSurvey({
    list: async () => [page('a'.repeat(64))],
    readPrefix: async () => { reads += 1; return okPage; },
    report: (event) => events.push(event),
    names: () => [],
  });
  await stopped.run(aborted.signal);
  assert.equal(reads, 0);
  assert.deepEqual(events, []);
});

test('header names: only lower-case letters, digits and hyphens within sixty-four characters pass', () => {
  assert.equal(surveyHeaderName('content-type'), 'content-type');
  assert.equal(surveyHeaderName('x-amz-meta-a1'), 'x-amz-meta-a1');
  assert.equal(surveyHeaderName('Content-Type'), 'other');
  assert.equal(surveyHeaderName('x_odd'), 'other');
  assert.equal(surveyHeaderName('bad name'), 'other');
  assert.equal(surveyHeaderName(''), 'other');
  assert.equal(surveyHeaderName('x'.repeat(65)), 'other');
});
