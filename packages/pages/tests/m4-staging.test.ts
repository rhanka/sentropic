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
  opened: Array<{ key: string; contentType: string; signal?: AbortSignal }>;
  readBack: Array<{ key: string; versionId: string; signal?: AbortSignal }>;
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

test('discards the exact committed version when the read-back fails', async () => {
  // Digest mismatch, length mismatch and a storage read failure: in all three
  // the version is already sealed, the caller never receives its reference, so
  // the exact committed version must be discarded here or it is unreachable.
  const cases: Array<{ label: string; read: () => Uint8Array; pattern: RegExp }> = [
    { label: 'digest', pattern: /digest/i, read: () => new Uint8Array(MiB).fill(0x62) },
    { label: 'length', pattern: /length/i, read: () => new Uint8Array(MiB - 1).fill(0x61) },
    { label: 'read failure', pattern: /read-back failed/, read: () => { throw new Error('read-back failed'); } },
  ];
  for (const { label, read, pattern } of cases) {
    const discarded: Array<{ key: string; versionId?: string }> = [];
    await assert.rejects(stageContent(body(MiB), {
      staging: withDiscard(readBackPort(read), discarded), key: 'artifacts/scope-1/staging/vf',
      contentType: 'text/html', maxBytes: 16 * MiB, partBytes: 64 * 1024,
    }), pattern, `${label} mismatch was not refused`);
    assert.deepEqual(discarded, [{ key: 'artifacts/scope-1/staging/vf', versionId: 'v-sealed' }],
      `${label} mismatch left the sealed version behind`);
  }
});

test('propagates cancellation through commit and verification', async () => {
  // Cancelled while the commit is outstanding: the version that commit sealed
  // is discarded rather than left pointing at bytes nobody references.
  const controller = new AbortController();
  const discarded: Array<{ key: string; versionId?: string }> = [];
  const port = withDiscard(readBackPort(() => new Uint8Array(0)), discarded);
  const cancelling: StagingPort = {
    ...port,
    async open(input) {
      const session = await port.open(input);
      return {
        ...session,
        async commit() { const sealed = await session.commit(); controller.abort(); return sealed; },
      };
    },
  };
  await assert.rejects(stageContent(body(1024), {
    staging: cancelling, key: 'artifacts/scope-1/staging/cancel-commit',
    contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024, signal: controller.signal,
  }), /abort/i);
  assert.deepEqual(discarded, [{ key: 'artifacts/scope-1/staging/cancel-commit', versionId: 'v-sealed' }],
    'a version sealed by a cancelled attempt was not discarded');
});

test('propagates cancellation through the read-back verification', async () => {
  const controller = new AbortController();
  const discarded: Array<{ key: string; versionId?: string }> = [];
  const port = withDiscard({
    async open(_input) {
      return { async append() { /* accepted */ }, async commit() { return { versionId: 'v-sealed' }; },
        async abort() { /* nothing to abort */ } };
    },
    async openSealed() {
      // A slow read-back: cancellation must be noticed between chunks.
      return (async function* () {
        yield new Uint8Array(512).fill(0x61);
        controller.abort();
        yield new Uint8Array(512).fill(0x61);
      })();
    },
  }, discarded);
  await assert.rejects(stageContent(body(1024), {
    staging: port, key: 'artifacts/scope-1/staging/cancel-verify',
    contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024, signal: controller.signal,
  }), /abort/i);
  assert.deepEqual(discarded, [{ key: 'artifacts/scope-1/staging/cancel-verify', versionId: 'v-sealed' }],
    'a cancelled verification left the sealed version behind');
});

/** A port that answers the sealed read-back with `read` (or throws from it). */
function readBackPort(read: () => Uint8Array): StagingPort {
  return {
    async open() {
      return { async append() { /* accepted */ }, async commit() { return { versionId: 'v-sealed' }; },
        async abort() { /* nothing to abort */ } };
    },
    async openSealed() {
      return (async function* () { yield read(); })();
    },
  };
}

/** Records every discard so a test can assert the exact version was removed. */
function withDiscard(port: StagingPort, discarded: Array<{ key: string; versionId?: string }>): StagingPort {
  return {
    ...port,
    async discard(input) { discarded.push(input); },
  };
}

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

test('runs every storage operation of an attempt under its signal', async () => {
  // M6 — cancellation is not a checkpoint in this module alone: the port's
  // storage operations are cancellable too, so an aborted attempt stops the
  // object it opened and the object it is about to withdraw.
  const controller = new AbortController();
  const recorder = staging();
  const discards: Array<{ key: string; versionId?: string; signal?: AbortSignal }> = [];
  const port: StagingPort = { ...recorder.port,
    async discard(input) { discards.push(input); } };
  const staged = await stageContent(body(128 * 1024), { staging: port, key: 'staged/key',
    contentType: 'text/html', maxBytes: MiB, partBytes: 64 * 1024, signal: controller.signal });
  assert.equal(staged.byteLength, 128 * 1024);
  assert.equal(recorder.opened[0]?.signal, controller.signal,
    'the staging object must open under the attempt signal');
  assert.equal(recorder.readBack[0]?.signal, controller.signal,
    'the read-back must run under the attempt signal');

  const mismatched = staging({ stored: new Uint8Array(4) });
  const failureDiscards: Array<{ key: string; versionId?: string; signal?: AbortSignal }> = [];
  await assert.rejects(() => stageContent(body(64 * 1024), { staging: { ...mismatched.port,
    async discard(input) { failureDiscards.push(input); } }, key: 'staged/key', contentType: 'text/html',
  maxBytes: MiB, partBytes: 64 * 1024, signal: controller.signal }));
  // The withdrawal of an unverified version is cleanup, not work the attempt
  // can cancel: it happens even when the attempt was aborted.
  assert.equal(failureDiscards[0]?.versionId, 'v-staged',
    'the unverified version must still be withdrawn');
  assert.equal(discards.length, 0);
});
