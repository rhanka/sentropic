import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  createPageStore,
  createReleaseReader,
  createSiteStore,
  type FetchFn,
  type S3StoreConfig,
} from '../server/adapters/s3.ts';
import type { SiteObjectStorePort } from '../server/ports.ts';
import { createSourceFetch } from '../server/v1/import-v0/cli.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ENDPOINT = 'https://s3.test';
const BUCKET = 'test-bucket';
const PREFIX = 'preprod';

const makeStore = (
  fetchFn: FetchFn,
  overrides: Partial<S3StoreConfig> = {},
) => {
  const sleeps: number[] = [];
  const store = createSiteStore({
    endpoint: ENDPOINT,
    region: 'fr-test-1',
    bucket: BUCKET,
    prefix: PREFIX,
    accessKey: 'ACCESSKEY',
    secretKey: 'secret-key',
    fetchFn,
    ...overrides,
    retry: {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...overrides.retry,
    },
  });
  return { store, sleeps };
};

test('s3-retry retries GET on TypeError fetch failed twice then returns object on 3rd call', async () => {
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    if (calls <= 2) throw new TypeError('fetch failed');
    return new Response(encoder.encode('hello world'), {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
  });

  const obj = await store.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[0] >= 0 && sleeps[0] <= 200);
  assert.ok(sleeps[1] >= 0 && sleeps[1] <= 400);
  assert.equal(obj?.contentType, 'text/plain');
  assert.equal(decoder.decode(obj?.bytes), 'hello world');
});

test('s3-retry retries GET on HTTP 503 twice then succeeds on 200', async () => {
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    if (calls <= 2) return new Response('SlowDown', { status: 503 });
    return new Response(encoder.encode('{"ok":true}'), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const obj = await store.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(decoder.decode(obj?.bytes), '{"ok":true}');
});

test('s3-retry retries HTTP 429, 500, 502, 504 and cause-based network errors', async () => {
  const failures: Array<() => Promise<Response>> = [
    () => Promise.resolve(new Response('rate limit', { status: 429 })),
    () => Promise.resolve(new Response('internal', { status: 500 })),
    () => Promise.resolve(new Response('bad gw', { status: 502 })),
    () => Promise.resolve(new Response('gw timeout', { status: 504 })),
    () => Promise.reject(new Error('read failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })),
    () => Promise.reject(new Error('timed out', { cause: Object.assign(new Error('etimedout'), { code: 'ETIMEDOUT' }) })),
    () => Promise.reject(new Error('undici', { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) })),
    () => Promise.reject(new Error('failed', { cause: new Error('other side closed socket') })),
  ];

  for (const fail of failures) {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      if (calls === 1) return fail();
      return new Response(encoder.encode('ok'), { status: 200 });
    });
    const obj = await store.get(`${PREFIX}/pages/p1/index.html`);
    assert.equal(calls, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(decoder.decode(obj?.bytes), 'ok');
  }
});

test('s3-retry does not retry 404, 403, 400 or 412', async () => {
  {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      return new Response('NoSuchKey', { status: 404 });
    });
    assert.equal(await store.get(`${PREFIX}/pages/missing.json`), null);
    assert.equal(calls, 1);
    assert.equal(sleeps.length, 0);
  }

  for (const status of [403, 400, 412]) {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      return new Response(`Status${status}`, { status });
    });
    await assert.rejects(() => store.get(`${PREFIX}/pages/denied.json`), new RegExp(`HTTP ${status}`));
    assert.equal(calls, 1);
    assert.equal(sleeps.length, 0);
  }
});

test('s3-retry does not retry AbortError', async () => {
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    throw new DOMException('The operation was aborted', 'AbortError');
  });
  await assert.rejects(() => store.get(`${PREFIX}/pages/p1/meta.json`), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(sleeps.length, 0);
});

test('s3-retry makes at most 4 attempts when fetch always throws, then rethrows', async () => {
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    throw new TypeError(`fetch failed #${calls}`);
  });

  await assert.rejects(
    () => store.get(`${PREFIX}/pages/p1/meta.json`),
    (err: unknown) => err instanceof TypeError && err.message === 'fetch failed #4',
  );
  assert.equal(calls, 4);
  assert.equal(sleeps.length, 3);
  assert.ok(sleeps[0] >= 0 && sleeps[0] <= 200);
  assert.ok(sleeps[1] >= 0 && sleeps[1] <= 400);
  assert.ok(sleeps[2] >= 0 && sleeps[2] <= 800);
});

test('s3-retry returns the 4th response to s3Error after 4 retryable HTTP statuses', async () => {
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    return new Response(`SlowDown #${calls}`, { status: 503 });
  });

  await assert.rejects(
    () => store.get(`${PREFIX}/pages/p1/meta.json`),
    /S3 GET .*HTTP 503 SlowDown #4/,
  );
  assert.equal(calls, 4);
  assert.equal(sleeps.length, 3);
});

test('s3-retry re-signs every attempt with fresh x-amz-date and Authorization headers', async () => {
  let clockStep = 0;
  const seenAuths: string[] = [];
  const seenDates: string[] = [];
  const { store } = makeStore(async (_input, init) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') ?? '';
    const amzDate = headers.get('x-amz-date') ?? '';
    assert.ok(auth.startsWith('AWS4-HMAC-SHA256 '), 'Authorization header must be present');
    assert.match(amzDate, /^\d{8}T\d{6}Z$/, 'x-amz-date header must be present');
    seenAuths.push(auth);
    seenDates.push(amzDate);
    if (seenAuths.length < 3) throw new TypeError('fetch failed');
    return new Response(encoder.encode('signed-ok'), { status: 200 });
  }, {
    now: () => new Date(Date.UTC(2026, 11, 5, 10, 0, clockStep++)),
  });

  const obj = await store.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(decoder.decode(obj?.bytes), 'signed-ok');
  assert.deepEqual(seenDates, ['20261205T100000Z', '20261205T100001Z', '20261205T100002Z']);
  assert.equal(new Set(seenAuths).size, 3);
});

test('s3-retry preserves pagination across a retried LIST page', async () => {
  const requests: Array<{ token: string | null }> = [];
  let page2Attempts = 0;

  const { store, sleeps } = makeStore(async (input) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get('list-type'), '2');
    const token = url.searchParams.get('continuation-token');
    requests.push({ token });

    if (token === null) {
      const xml =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ListBucketResult>' +
        `<Contents><Key>${PREFIX}/pages/a/meta.json</Key></Contents>` +
        `<Contents><Key>${PREFIX}/pages/b/meta.json</Key></Contents>` +
        '<IsTruncated>true</IsTruncated>' +
        '<NextContinuationToken>page-2-token</NextContinuationToken>' +
        '</ListBucketResult>';
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }

    assert.equal(token, 'page-2-token');
    page2Attempts += 1;
    if (page2Attempts === 1) throw new TypeError('fetch failed');
    if (page2Attempts === 2) return new Response('ServiceUnavailable', { status: 503 });

    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<ListBucketResult>' +
      `<Contents><Key>${PREFIX}/pages/c/meta.json</Key></Contents>` +
      '<IsTruncated>false</IsTruncated>' +
      '</ListBucketResult>';
    return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
  });

  const keys = await store.list('pages/');
  assert.deepEqual(keys, [
    `${PREFIX}/pages/a/meta.json`,
    `${PREFIX}/pages/b/meta.json`,
    `${PREFIX}/pages/c/meta.json`,
  ]);
  assert.deepEqual(requests, [
    { token: null },
    { token: 'page-2-token' },
    { token: 'page-2-token' },
    { token: 'page-2-token' },
  ]);
  assert.equal(sleeps.length, 2);
});

test('s3-retry retries HEAD, PUT with Uint8Array body, DELETE, and createReleaseReader', async () => {
  // HEAD
  let headCalls = 0;
  {
    const { store } = makeStore(async (_input, init) => {
      assert.equal(init?.method, 'HEAD');
      headCalls += 1;
      if (headCalls === 1) return new Response(null, { status: 502 });
      return new Response(null, { status: 200, headers: { 'content-type': 'text/html', 'content-length': '42' } });
    });
    assert.deepEqual(await store.head(`${PREFIX}/pages/p1/meta.json`), { contentType: 'text/html', size: 42 });
    assert.equal(headCalls, 2);
  }

  // PUT (resends Uint8Array body identically)
  let putCalls = 0;
  const payload = encoder.encode('{"title":"page"}');
  const expectedSha = createHash('sha256').update(payload).digest('hex');
  {
    const { store } = makeStore(async (_input, init) => {
      assert.equal(init?.method, 'PUT');
      assert.ok(init?.body instanceof Uint8Array);
      assert.deepEqual(init.body, payload);
      assert.equal(new Headers(init.headers).get('x-amz-content-sha256'), expectedSha);
      putCalls += 1;
      if (putCalls === 1) throw new TypeError('fetch failed');
      return new Response(null, { status: 200 });
    });
    await store.put(`${PREFIX}/pages/p1/meta.json`, { contentType: 'application/json', bytes: payload });
    assert.equal(putCalls, 2);
  }

  // DELETE
  let deleteCalls = 0;
  {
    const { store } = makeStore(async (_input, init) => {
      assert.equal(init?.method, 'DELETE');
      deleteCalls += 1;
      if (deleteCalls === 1) return new Response(null, { status: 500 });
      return new Response(null, { status: 204 });
    });
    await store.delete(`${PREFIX}/pages/p1/meta.json`);
    assert.equal(deleteCalls, 2);
  }

  // createReleaseReader
  let readerCalls = 0;
  const reader = createReleaseReader({
    endpoint: ENDPOINT,
    region: 'fr-test-1',
    bucket: BUCKET,
    prefix: PREFIX,
    accessKey: 'READERKEY',
    secretKey: 'reader-secret',
    fetchFn: async () => {
      readerCalls += 1;
      if (readerCalls === 1) throw new TypeError('fetch failed');
      return new Response(encoder.encode('<h1>ok</h1>'), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    },
    retry: { sleep: async () => {} },
  });
  const file = await reader.getFile('page-1', 'rel-1', 'index.html');
  assert.equal(readerCalls, 2);
  assert.equal(decoder.decode(file?.bytes), '<h1>ok</h1>');
});

test('s3-retry does not retry non-transient TypeError, redirect, TLS, non-allowlisted codes, or AbortError cause chains', async () => {
  const nonRetryable: Array<() => unknown> = [
    () => new TypeError('Invalid URL'),
    () => new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    () => new TypeError('fetch failed', { cause: Object.assign(new Error('expired'), { code: 'CERT_HAS_EXPIRED' }) }),
    () => new TypeError('fetch failed', { cause: Object.assign(new Error('altname'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) }),
    () => new TypeError('fetch failed', { cause: Object.assign(new Error('untrusted'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }) }),
    () => Object.assign(new DOMException('The operation was aborted', 'AbortError'), {
      cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }),
    }),
    () => new TypeError('fetch failed', {
      cause: Object.assign(new Error('aborted'), {
        code: 'ABORT_ERR',
        cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      }),
    }),
    () => new TypeError('fetch failed', {
      cause: Object.assign(new Error('undici aborted'), {
        code: 'UND_ERR_ABORTED',
        cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
      }),
    }),
    () => Object.assign(new Error('bad port socket'), { code: 'ERR_SOCKET_BAD_PORT' }),
    () => new TypeError('fetch failed', { cause: Object.assign(new Error('overflow'), { code: 'UND_ERR_HEADERS_OVERFLOW' }) }),
    () => new Error('plain socket mention without hang up'),
  ];

  for (const makeError of nonRetryable) {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      throw makeError();
    });
    await assert.rejects(() => store.get(`${PREFIX}/pages/p1/meta.json`));
    assert.equal(calls, 1);
    assert.equal(sleeps.length, 0);
  }
});

test('s3-retry retries TypeError with UND_ERR_SOCKET cause, TimeoutError, and socket hang up without code', async () => {
  const retryable: Array<() => unknown> = [
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }),
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }),
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }),
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_CLOSED' } }),
    () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_DESTROYED' } }),
    () => new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    () => new TypeError('fetch failed', { cause: new DOMException('timed out', 'TimeoutError') }),
    () => new Error('socket hang up'),
  ];

  for (const makeError of retryable) {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      if (calls === 1) throw makeError();
      return new Response(encoder.encode('recovered'), { status: 200 });
    });
    const obj = await store.get(`${PREFIX}/pages/p1/meta.json`);
    assert.equal(calls, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(decoder.decode(obj?.bytes), 'recovered');
  }
});

test('s3-retry cancels discarded 503 response bodies and survives cancel errors', async () => {
  let cancelCount = 0;
  let calls = 0;
  const { store, sleeps } = makeStore(async () => {
    calls += 1;
    if (calls <= 2) {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelCount += 1;
        },
      });
      return new Response(stream, { status: 503 });
    }
    return new Response(encoder.encode('ok-after-cancel'), { status: 200 });
  });

  const obj = await store.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(cancelCount, 2);
  assert.equal(decoder.decode(obj?.bytes), 'ok-after-cancel');

  // Synchronous throw from body.cancel() must not abort the retry loop.
  let syncThrowCalls = 0;
  const { store: syncStore } = makeStore(async () => {
    syncThrowCalls += 1;
    if (syncThrowCalls === 1) {
      return {
        status: 503,
        ok: false,
        headers: new Headers(),
        body: {
          cancel() {
            throw new Error('sync cancel failure');
          },
        },
      } as unknown as Response;
    }
    return new Response(encoder.encode('ok-after-sync-cancel-error'), { status: 200 });
  });
  const syncObj = await syncStore.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(syncThrowCalls, 2);
  assert.equal(decoder.decode(syncObj?.bytes), 'ok-after-sync-cancel-error');
});

test('s3-retry uses exponential backoff caps of 200, 400 and 800 ms', async () => {
  const originalRandom = Math.random;
  Math.random = () => 1;
  try {
    let calls = 0;
    const { store, sleeps } = makeStore(async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    });
    await assert.rejects(() => store.get(`${PREFIX}/pages/p1/meta.json`), TypeError);
    assert.equal(calls, 4);
    assert.deepEqual(sleeps, [200, 400, 800]);
  } finally {
    Math.random = originalRandom;
  }
});

test('s3-retry retries GET and LIST when streaming the response body fails with a socket reset', async () => {
  // GET mid-body failure
  let getCalls = 0;
  {
    const { store, sleeps } = makeStore(async () => {
      getCalls += 1;
      if (getCalls === 1) {
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            if (pulled === 1) {
              controller.enqueue(encoder.encode('partial-'));
              return;
            }
            controller.error(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(encoder.encode('full-body'), { status: 200, headers: { 'content-type': 'text/plain' } });
    });

    const obj = await store.get(`${PREFIX}/pages/p1/index.html`);
    assert.equal(getCalls, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(decoder.decode(obj?.bytes), 'full-body');
  }

  // LIST mid-body failure
  let listCalls = 0;
  {
    const { store, sleeps } = makeStore(async () => {
      listCalls += 1;
      if (listCalls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError('terminated', {
              cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
            }));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      const xml =
        '<ListBucketResult>' +
        `<Contents><Key>${PREFIX}/pages/p1/meta.json</Key></Contents>` +
        '<IsTruncated>false</IsTruncated>' +
        '</ListBucketResult>';
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    });

    const keys = await store.list('pages/');
    assert.equal(listCalls, 2);
    assert.equal(sleeps.length, 1);
    assert.deepEqual(keys, [`${PREFIX}/pages/p1/meta.json`]);
  }
});

test('createPageStore defaults indexRetries to 1 outer put attempt and keeps the option', async () => {
  const page = {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Page',
    createdAt: '2026-12-05T10:00:00.000Z',
    ownerIss: 'https://auth.test',
    ownerSub: 'user-1',
    ownerEmail: 'user@example.com',
    ownerName: 'User One',
    releaseId: '22222222-2222-4222-8222-222222222222',
    files: [{ path: 'index.html', mime: 'text/html', size: 2 }],
  };
  // M4 wiring: publishPage finalizes staged references (copy + streamed
  // digest verification) before the meta.json put this test counts.
  const files = [{ path: 'index.html', mime: 'text/html', size: 2, staged: {
    key: 'preprod/pages-staging/attempt-1/index.html', versionId: 'v-staged-1',
    sha256: `sha256:${createHash('sha256').update(encoder.encode('hi')).digest('hex')}`, byteLength: 2 } }];

  const makeMockStore = () => {
    let metaPuts = 0;
    const mockStore: SiteObjectStorePort = {
      get: async () => null,
      head: async () => null,
      list: async () => [],
      delete: async () => {},
      put: async (key) => {
        if (key.endsWith('/meta.json')) {
          metaPuts += 1;
          throw new Error('put failed');
        }
      },
      copyPinned: async () => ({ versionId: 'v-dest-1' }),
      deleteVersion: async () => {},
      openPinned: async () => ({ contentType: 'text/html', size: 2,
        stream: (async function* () { yield encoder.encode('hi'); })() }),
    };
    return { mockStore, getMetaPuts: () => metaPuts };
  };

  {
    const { mockStore, getMetaPuts } = makeMockStore();
    const pages = createPageStore(mockStore, { prefix: PREFIX });
    await assert.rejects(() => pages.publishPage(page, files), /put failed/);
    assert.equal(getMetaPuts(), 1);
  }

  {
    const { mockStore, getMetaPuts } = makeMockStore();
    const pages = createPageStore(mockStore, { prefix: PREFIX, indexRetries: 3 });
    await assert.rejects(() => pages.publishPage(page, files), /put failed/);
    assert.equal(getMetaPuts(), 3);
  }
});

test('createSourceFetch retries per-attempt TimeoutError but not caller AbortError', async () => {
  // Per-attempt timeout produces TimeoutError and is retried.
  let timeoutCalls = 0;
  const timeoutFetch = createSourceFetch((_input, init) => {
    timeoutCalls += 1;
    if (timeoutCalls === 1) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        assert.ok(signal);
        // AbortSignal.timeout uses an unref'd timer in Node, so keep the loop alive until it fires.
        const keepAlive = setTimeout(() => {}, 1000);
        signal.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        }, { once: true });
      });
    }
    return Promise.resolve(new Response(encoder.encode('after-timeout'), { status: 200 }));
  }, 15);
  const { store: timeoutStore, sleeps: timeoutSleeps } = makeStore(timeoutFetch);
  const timeoutObj = await timeoutStore.get(`${PREFIX}/pages/p1/meta.json`);
  assert.equal(timeoutCalls, 2);
  assert.equal(timeoutSleeps.length, 1);
  assert.equal(decoder.decode(timeoutObj?.bytes), 'after-timeout');

  // Caller abort merges through AbortSignal.any and surfaces AbortError without retry.
  const controller = new AbortController();
  let abortCalls = 0;
  const abortFetch = createSourceFetch((_input, init) => {
    abortCalls += 1;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, 5_000);
  const wrappedForCallerAbort: FetchFn = (input, init) =>
    abortFetch(input, { ...init, signal: controller.signal });
  const { store: abortStore, sleeps: abortSleeps } = makeStore(wrappedForCallerAbort);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(() => abortStore.get(`${PREFIX}/pages/p1/meta.json`), { name: 'AbortError' });
  assert.equal(abortCalls, 1);
  assert.equal(abortSleeps.length, 0);
});
