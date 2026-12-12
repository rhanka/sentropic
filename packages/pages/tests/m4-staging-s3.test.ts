import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createS3StagingPort } from '../server/adapters/staging-s3.ts';

// M4 — the S3 staging adapter (design r2 §4.4/§4.5, §4.7). A pinned range is
// only trustworthy when the answer is self-describing *and* partial: a full
// object answered for a range, a content range naming other offsets, a missing
// length, or a body longer than the range asked for are all inconsistent
// answers, and truncating any of them would hide the inconsistency behind
// data that happens to start where asked. Every reader is finalized on every
// exit, so a consumer that stops early does not leak the lock or the socket.

type Call = { name: string; input: Record<string, unknown> };

function double(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        const call = { name: command.constructor.name, input: command.input };
        calls.push(call);
        return answer(call);
      },
    },
  };
}

const bytes = (...values: number[]) => new Uint8Array(values);

async function* source(chunks: Uint8Array[]) {
  for (const chunk of chunks) yield chunk;
}

/** A GetObject answer carrying the given body and range metadata. */
function getObject(body: unknown, extra: Record<string, unknown> = {}) {
  return { Body: body, $metadata: { httpStatusCode: 206 }, ...extra };
}

async function drain(stream: AsyncIterable<Uint8Array>): Promise<number> {
  let total = 0;
  for await (const chunk of stream) total += chunk.byteLength;
  return total;
}

test('refuses a range answer that carries more than the bytes asked for', async () => {
  const { client } = double(() => getObject(source([bytes(1, 2, 3, 4, 5)]), {
    ContentRange: 'bytes 0-3/10', ContentLength: 4,
  }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const opened = await staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 });
  await assert.rejects(() => drain(opened.stream), /more than its 4 bytes/);
});

test('refuses a full-object answer to a range request', async () => {
  const { client } = double(() => ({ Body: source([bytes(1, 2, 3, 4)]),
    $metadata: { httpStatusCode: 200 }, ContentLength: 4 }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /status 200/,
  );
});

test('refuses a content range naming other offsets', async () => {
  const { client } = double(() => getObject(source([bytes(1, 2, 3, 4)]),
    { ContentRange: 'bytes 5-8/20', ContentLength: 4 }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /content range/,
  );
});

test('refuses a range answer without a length', async () => {
  // The content range is consistent here, so only the missing length refuses.
  const { client } = double(() => getObject(source([bytes(1, 2, 3, 4)]), { ContentRange: 'bytes 0-3/10' }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /content length/,
  );
});

test('refuses a range answer that runs short of the bytes asked for', async () => {
  const { client } = double(() => getObject(source([bytes(1, 2)]), {
    ContentRange: 'bytes 0-3/10', ContentLength: 4,
  }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const opened = await staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 });
  await assert.rejects(() => drain(opened.stream), /answered 2 of 4 bytes/);
});

test('finalizes the reader when the consumer stops early', async () => {
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(bytes(7, 7)); },
    cancel() { cancelled += 1; },
  });
  const { client } = double(() => getObject(body));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const stream = await staging.openSealed({ key: 'k', versionId: 'v' });
  for await (const chunk of stream) {
    assert.equal(chunk.byteLength, 2);
    break;
  }
  assert.equal(cancelled, 1, 'the early exit must cancel the body');
  assert.equal(body.locked, false, 'the early exit must release the lock');
});

test('finalizes the iterator when the consumer stops early', async () => {
  let returned = 0;
  const body = {
    [Symbol.asyncIterator]() {
      return {
        async next() { return { done: false, value: bytes(9) }; },
        async return() { returned += 1; return { done: true, value: undefined }; },
      };
    },
  };
  const { client } = double(() => getObject(body));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const stream = await staging.openSealed({ key: 'k', versionId: 'v' });
  for await (const chunk of stream) {
    assert.equal(chunk.byteLength, 1);
    break;
  }
  assert.equal(returned, 1, 'the early exit must close the iterator');
});

test('declares the length it streams and deletes the exact staged version', async () => {
  const { client, calls } = double((call) => (call.name === 'GetObjectCommand'
    ? getObject(source([bytes(1, 2, 3, 4)]), { ContentRange: 'bytes 1-4/10', ContentLength: 4 })
    : {}));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const opened = await staging.openRange!({ key: 'k', versionId: 'v2', start: 1, endInclusive: 4 });
  assert.equal(opened.byteLength, 4);
  assert.equal(await drain(opened.stream), 4);
  assert.deepEqual(calls[0]?.input.Range, 'bytes=1-4');
  assert.deepEqual(calls[0]?.input.VersionId, 'v2');
  await staging.discard!({ key: 'k', versionId: 'v2' });
  assert.equal(calls[1]?.name, 'DeleteObjectCommand');
  assert.equal(calls[1]?.input.VersionId, 'v2');
});

test('refuses to stage into a bucket that is not versioned', async () => {
  const { client } = double((call) => {
    if (call.name === 'CreateMultipartUploadCommand') return { UploadId: 'u1' };
    if (call.name === 'UploadPartCommand') return { ETag: '"e1"' };
    if (call.name === 'CompleteMultipartUploadCommand') return {};
    return { VersionId: 'null' };
  });
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const session = await staging.open({ key: 'k', contentType: 'text/html' });
  await session.append(bytes(1, 2, 3));
  await assert.rejects(() => session.commit(), /versioning is required/);
});

test('refuses a range answer that declares no status', async () => {
  // M10: an answer with no status is not evidence of a partial response: the
  // range is refused instead of being trusted because the status is absent.
  const { client } = double(() => ({ Body: source([bytes(1, 2, 3, 4)]),
    ContentRange: 'bytes 0-3/10', ContentLength: 4 }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /no status/,
  );
});

test('refuses a range answer that carries no content range', async () => {
  // M10: without its content range the answer does not name the bytes it
  // carries, so it proves nothing about the range that was asked for.
  const { client } = double(() => getObject(source([bytes(1, 2, 3, 4)]), { ContentLength: 4 }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /no content range/,
  );
});

test('closes the body before a range answer is refused', async () => {
  // M10: the metadata is judged after the body is opened, so a refusal can
  // close it. A rejected answer must not hold the socket or the lock.
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(bytes(1, 2, 3, 4)); },
    cancel() { cancelled += 1; },
  });
  const { client } = double(() => ({ Body: body, $metadata: { httpStatusCode: 200 }, ContentLength: 4 }));
  const staging = createS3StagingPort({ client, bucket: 'b' });
  await assert.rejects(
    () => staging.openRange!({ key: 'k', versionId: 'v', start: 0, endInclusive: 3 }),
    /status 200/,
  );
  assert.equal(cancelled, 1, 'the refused answer was left open');
  assert.equal(body.locked, false, 'the refused answer kept the reader lock');
});

test('seals on the version the completion answer names, never a HEAD of the key', async () => {
  // M14: a HEAD follow-up attributes whatever version the key carries now to
  // this attempt. The answer itself is the only operation-bound identity.
  const { client, calls } = double((call) => {
    if (call.name === 'CreateMultipartUploadCommand') return { UploadId: 'u1' };
    if (call.name === 'UploadPartCommand') return { ETag: '"e1"' };
    if (call.name === 'CompleteMultipartUploadCommand') return {};
    return { VersionId: 'v-head' };
  });
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const session = await staging.open({ key: 'k', contentType: 'text/html' });
  await session.append(bytes(1, 2, 3));
  await assert.rejects(() => session.commit(), /names no version/);
  assert.equal(calls.some((call) => call.name === 'HeadObjectCommand'), false, 'a HEAD named the version');
});

test('carries the attempt signal on every S3 call it makes', async () => {
  // M6 — an aborted publication must cancel the storage work it started, not
  // wait for it: every command of the attempt is sent under its signal.
  const controller = new AbortController();
  const sent: Array<{ name: string; signal?: AbortSignal }> = [];
  const client = { async send(command: { constructor: { name: string } },
    // `unknown` keeps the double assignable to both overloads of S3Client.send
    // (options object and callback); only the options form is used here.
    options?: unknown) {
    const name = command.constructor.name;
    sent.push({ name, signal: (options as { abortSignal?: AbortSignal } | undefined)?.abortSignal });
    if (name === 'CreateMultipartUploadCommand') return { UploadId: 'upload-1' };
    if (name === 'UploadPartCommand') return { ETag: 'etag-1' };
    if (name === 'CompleteMultipartUploadCommand') return { VersionId: 'version-1' };
    if (name === 'GetObjectCommand') {
      return { Body: source([bytes(1, 2, 3)]), $metadata: { httpStatusCode: 200 }, ContentLength: 3 };
    }
    return {};
  } };
  const staging = createS3StagingPort({ client, bucket: 'b' });
  const session = await staging.open({ key: 'k', contentType: 'text/html', signal: controller.signal });
  await session.append(bytes(1, 2, 3));
  assert.deepEqual(await session.commit(), { versionId: 'version-1' });
  assert.equal(await drain(await staging.openSealed({ key: 'k', versionId: 'version-1',
    signal: controller.signal })), 3);
  await staging.discard!({ key: 'k', versionId: 'version-1', signal: controller.signal });
  assert.deepEqual(sent.map((call) => call.name), ['CreateMultipartUploadCommand', 'UploadPartCommand',
    'CompleteMultipartUploadCommand', 'GetObjectCommand', 'DeleteObjectCommand']);
  for (const call of sent) {
    assert.equal(call.signal, controller.signal, `${call.name} was sent without the attempt signal`);
  }
});
