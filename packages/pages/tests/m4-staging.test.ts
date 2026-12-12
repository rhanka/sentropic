import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { stageContent, type StagingPort, type StagingSession } from '../server/adapters/staging.ts';

// M4 — bounded remote staging (design r2 §4.1/§4.4/§4.7, 192 MiB rule).
// Incoming publication bytes stream to one private staging object while the
// SHA-256 and the byte length are computed on the way through. No whole
// artifact is ever held in memory: the writer holds one bounded part plus the
// chunk it is reading. Nothing becomes publishable until the sealed version
// has been read back and matched against the digest computed on ingest, and an
// interrupted upload leaves no committed object to reference.

const MiB = 1024 * 1024;
const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Chunks a body without ever materializing it as one buffer. */
async function* body(totalBytes: number, chunkBytes = 64 * 1024, fill = 0x61) {
  for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
    yield new Uint8Array(Math.min(chunkBytes, totalBytes - offset)).fill(fill);
  }
}

type Recorder = {
  port: StagingPort;
  appended: Uint8Array[];
  committed: boolean;
  aborted: boolean;
  opened: Array<{ key: string; contentType: string }>;
  readBack: Array<{ key: string; versionId: string }>;
};

function staging(options: { stored?: Uint8Array; failAt?: number } = {}): Recorder {
  const recorder: Recorder = {
    appended: [], committed: false, aborted: false, opened: [], readBack: [],
    port: undefined as unknown as StagingPort,
  };
  const session: StagingSession = {
    async append(chunk) {
      if (options.failAt !== undefined && recorder.appended.length >= options.failAt) {
        throw new Error('staging object refused the part');
      }
      recorder.appended.push(chunk);
    },
    async commit() { recorder.committed = true; return { versionId: 'v-staged' }; },
    async abort() { recorder.aborted = true; },
  };
  recorder.port = {
    async open(input) { recorder.opened.push(input); return session; },
    async openSealed(input) {
      recorder.readBack.push(input);
      const stored = options.stored;
      return (async function* () {
        if (stored !== undefined) { yield stored; return; }
        for (const chunk of recorder.appended) yield chunk;
      })();
    },
  };
  return recorder;
}

test('stages a maximum-size body without ever holding it whole', async () => {
  const recorder = staging();
  const partBytes = 5 * MiB;
  const total = 16 * MiB;
  const staged = await stageContent(body(total), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-1',
    contentType: 'text/html', maxBytes: total, partBytes,
  });
  // The digest and length come from the bytes that actually streamed through.
  const expected = new Uint8Array(total).fill(0x61);
  assert.equal(staged.sha256, sha(expected));
  assert.equal(staged.byteLength, total);
  assert.equal(staged.versionId, 'v-staged');
  assert.equal(recorder.opened.length, 1);
  assert.equal(recorder.opened[0].key, 'artifacts/scope-1/staging/attempt-1');
  // 192 MiB rule: one bounded part at a time, never the 16 MiB body.
  const largest = Math.max(...recorder.appended.map((chunk) => chunk.byteLength));
  assert.ok(largest <= partBytes, `largest appended part ${largest} exceeded ${partBytes}`);
  assert.ok(recorder.appended.length >= Math.ceil(total / partBytes),
    `${recorder.appended.length} parts cannot carry ${total} bytes at ${partBytes}`);
  // The sealed version is read back and matched before the content is usable.
  assert.deepEqual(recorder.readBack, [{ key: 'artifacts/scope-1/staging/attempt-1', versionId: 'v-staged' }]);
});

test('enforces the existing decoded-content limit and aborts the staging object', async () => {
  const recorder = staging();
  await assert.rejects(
    stageContent(body(2 * MiB), {
      staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-2',
      contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024,
    }),
    /exceeds/i,
  );
  assert.equal(recorder.aborted, true);
  assert.equal(recorder.committed, false);
  assert.deepEqual(recorder.readBack, []);
});

test('leaves no committed object when the source is interrupted mid-stream', async () => {
  const recorder = staging();
  async function* interrupted() {
    yield new Uint8Array(1024).fill(0x61);
    yield new Uint8Array(1024).fill(0x62);
    throw new Error('client disconnected');
  }
  await assert.rejects(stageContent(interrupted(), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-3',
    contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024,
  }), /client disconnected/);
  assert.equal(recorder.aborted, true);
  assert.equal(recorder.committed, false);
});

test('leaves no committed object when the staging object refuses a part', async () => {
  const recorder = staging({ failAt: 1 });
  await assert.rejects(stageContent(body(4 * MiB), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-4',
    contentType: 'application/zip', maxBytes: 16 * MiB, partBytes: 64 * 1024,
  }), /refused the part/);
  assert.equal(recorder.aborted, true);
  assert.equal(recorder.committed, false);
});

test('refuses content whose sealed version does not match the computed digest', async () => {
  const recorder = staging({ stored: new Uint8Array(MiB).fill(0x62) });
  await assert.rejects(stageContent(body(MiB), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-5',
    contentType: 'text/html', maxBytes: 16 * MiB, partBytes: 64 * 1024,
  }), /digest/i);
  assert.equal(recorder.readBack.length, 1);
});

test('refuses content whose sealed version disagrees with the computed length', async () => {
  const recorder = staging({ stored: new Uint8Array(MiB - 1).fill(0x61) });
  await assert.rejects(stageContent(body(MiB), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-6',
    contentType: 'text/html', maxBytes: 16 * MiB, partBytes: 64 * 1024,
  }), /length/i);
});

test('cancels staging when the publication attempt is aborted', async () => {
  const recorder = staging();
  const controller = new AbortController();
  async function* slow() {
    yield new Uint8Array(1024).fill(0x61);
    controller.abort();
    yield new Uint8Array(1024).fill(0x62);
    yield new Uint8Array(1024).fill(0x63);
  }
  await assert.rejects(stageContent(slow(), {
    staging: recorder.port, key: 'artifacts/scope-1/staging/attempt-7',
    contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024, signal: controller.signal,
  }), /abort/i);
  assert.equal(recorder.aborted, true);
  assert.equal(recorder.committed, false);
});
