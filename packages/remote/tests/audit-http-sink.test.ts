import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditHttpSink, type AuditFetch } from '../src/audit/http-sink.ts';
import { BrokerAudit, type BrokerReceipt } from '../src/audit/broker.ts';

const appendUrl = 'https://audit.example.org/remote/v1/receipts';
const credential = 'audit-writer-super-secret';

/**
 * The timers under test must keep the loop alive. Both the caller's timeout and
 * AbortSignal.timeout are weak, so this keeps a strong ref for the duration of
 * the callback and clears it before the callback returns.
 */
async function withKeepAlive<T>(run: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => {}, 5);
  try {
    return await run();
  } finally {
    clearInterval(keepAlive);
  }
}

function sink(fetcher: AuditFetch, overrides: { timeoutMs?: number } = {}) {
  const requests: Request[] = [];
  const instance = new AuditHttpSink<BrokerReceipt>({
    url: appendUrl,
    credential,
    timeoutMs: overrides.timeoutMs,
    fetch: async (request) => {
      requests.push(request);
      return fetcher(request);
    },
  });
  return { instance, requests };
}

function expectNoLeak(message: string): void {
  assert.ok(!message.includes(credential), 'error message leaked the credential');
  assert.ok(!message.includes('audit.example.org'), 'error message leaked the endpoint');
}

test('should POST each receipt as JSON with the bearer credential', async () => {
  const { instance, requests } = sink(async () => new Response(null, { status: 204 }));
  assert.equal(instance.isReady(), true);
  await instance.append({ event: 'control-granted', count: 2 });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, appendUrl);
  assert.equal(request.redirect, 'error', 'a redirect must not re-target the append');
  assert.equal(request.headers.get('content-type'), 'application/json');
  assert.equal(request.headers.get('authorization'), 'Bearer ' + credential);
  assert.deepEqual(await request.json(), { event: 'control-granted', count: 2 });
});

test('should fence readiness after a failed append until a later append succeeds', async () => {
  let fail = true;
  const { instance } = sink(async () => {
    if (fail) return new Response(null, { status: 503 });
    return new Response(null, { status: 204 });
  });
  assert.equal(instance.isReady(), true);
  await assert.rejects(instance.append({ event: 'released', count: 1 }), /append was refused/u);
  assert.equal(instance.isReady(), false, 'a failed append must fence readiness');
  fail = false;
  await instance.append({ event: 'released', count: 1 });
  assert.equal(instance.isReady(), true, 'a later success restores readiness');
});

test('should fail closed on an unusable url or empty credential', async () => {
  for (const url of ['not-a-url', '/relative', '', 'https://', 'http://audit.example.org/receipts']) {
    assert.throws(() => new AuditHttpSink<BrokerReceipt>({ url, credential }),
      (error: unknown) => error instanceof Error && expectNoLeakOk(error, url), url);
  }
  assert.throws(() => new AuditHttpSink<BrokerReceipt>({ url: appendUrl, credential: '' }),
    /canonical HTTPS url and credential/u);
  // A whitespace-only credential is empty: a trimmed file must not pass.
  assert.throws(() => new AuditHttpSink<BrokerReceipt>({ url: appendUrl, credential: '   ' }),
    /canonical HTTPS url and credential/u);
});

function expectNoLeakOk(error: Error, url: string): boolean {
  assert.equal(error.message, 'Remote audit sink requires a canonical HTTPS url and credential');
  assert.ok(!error.message.includes(credential));
  if (url) assert.ok(!error.message.includes(url));
  return true;
}

test('should reject a non-2xx response without exposing the target or credential', async () => {
  for (const status of [400, 401, 403, 409, 429, 500, 503]) {
    const { instance } = sink(async () => new Response('denied', { status }));
    await assert.rejects(instance.append({ event: 'released', count: 1 }), (error: unknown) => {
      assert.ok(error instanceof Error);
      expectNoLeak(error.message);
      assert.ok(!error.message.includes(String(status)), 'error message leaked the status');
      return true;
    });
  }
});

test('should reject a network error without exposing the target or credential', async () => {
  const { instance } = sink(async () => {
    throw new Error('connect ECONNREFUSED ' + appendUrl + ' ' + credential);
  });
  await assert.rejects(instance.append({ event: 'draining', count: 1 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    expectNoLeak(error.message);
    assert.ok(!(error as { cause?: unknown }).cause, 'the transport error must not be attached as a cause');
    return true;
  });
});

test('should abandon an append that outlives its timeout', async () => {
  let signalled: AbortSignal | undefined;
  const { instance, requests } = sink((request) => {
    signalled = request.signal;
    // Never settles: only the abort can end this append.
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }, { timeoutMs: 25 });

  await withKeepAlive(() => instance.append({ event: 'uncertain', count: 1 }).then(
    () => assert.fail('a timed-out append must reject'),
    (error: Error) => {
      assert.match(error.message, /audit append failed/);
      expectNoLeak(error.message);
    },
  ));
  assert.equal(requests.length, 1);
  assert.equal(signalled?.aborted, true);
});

test('should report audit-unavailable through BrokerAudit when an append is refused', async () => {
  const events: string[] = [];
  const { instance } = sink(async () => new Response(null, { status: 503 }));
  const audit = new BrokerAudit({
    log: (receipt) => { events.push(receipt.event); },
    metric: () => {},
    audit: instance,
  });
  audit.record('browser-connected');
  await audit.flush();
  assert.deepEqual(events, ['browser-connected', 'audit-unavailable']);
});

test('should reject an invalid url at construction, not the TypeError', async () => {
  // An unusable url fails closed at construction with a fixed message, before
  // `new Request` could quote the url in a TypeError.
  for (const url of ['not-a-url', '/relative', '', 'https://']) {
    const requests: Request[] = [];
    assert.throws(() => new AuditHttpSink<BrokerReceipt>({
      url,
      credential,
      fetch: async (request) => {
        requests.push(request);
        return new Response(null, { status: 204 });
      },
    }), (error: unknown) => error instanceof Error
      && error.message === 'Remote audit sink requires a canonical HTTPS url and credential'
      && !(error as { cause?: unknown }).cause);
    assert.equal(requests.length, 0, 'an invalid url must not reach the transport');
  }
});

test('should reject an invalid timeout with the sanitized error', async () => {
  const requests: Request[] = [];
  const instance = new AuditHttpSink<BrokerReceipt>({
    url: appendUrl,
    credential,
    timeoutMs: -1,
    fetch: async (request) => {
      requests.push(request);
      return new Response(null, { status: 204 });
    },
  });
  await assert.rejects(instance.append({ event: 'released', count: 1 }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Remote audit append failed');
    expectNoLeak(error.message);
    return true;
  });
  assert.equal(requests.length, 0);
});

test('should cancel the response body on success and on refusal', async () => {
  // A 204 response cannot carry a body at all, so the accepted case uses 200.
  for (const status of [200, 503]) {
    let cancelled = false;
    // The body must be cancellable: a pending pull never resolves, so only an
    // explicit cancel releases it.
    const body = new ReadableStream({
      pull() { return new Promise<void>(() => {}); },
      cancel() { cancelled = true; },
    });
    const instance = new AuditHttpSink<BrokerReceipt>({
      url: appendUrl,
      credential,
      fetch: async () => new Response(body, { status }),
    });
    const appending = instance.append({ event: 'browser-connected', count: 1 });
    if (status >= 400) await assert.rejects(appending, /append was refused/u);
    else await appending;
    assert.equal(cancelled, true, 'the body must be cancelled for status ' + status);
  }
});
