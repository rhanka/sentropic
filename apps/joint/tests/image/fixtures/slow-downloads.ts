import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { TestContext } from 'node:test';
import { call, fromPages, ports, type Session } from './stack.ts';

const { readPublishedPage } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/server-http.ts'));
const smallBytes = 256 * 1024;
const largeBytes = 1024 * 1024;
const accountCount = 8;
const smallPerAccount = 32;
const largePerAccount = 5;
const responseLimitMs = 20_000;
const renewAfterMs = 240_000; // leave a minute before Pages cuts an idle download
const html = '<!doctype html><title>Peak downloads</title>';
const servedHtml = html.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');

type Reader = { host: string; grant: string };
type Download = { localPort?: number; close: () => void };
const headers = ({ grant }: Reader) => ({ Cookie: grant, 'Sec-Fetch-Dest': 'style' });
const path = (kind: 'small' | 'large', index: number) => `/${kind}-${index}.css`;

/** Read the HTTP headers and leave the body paused for the lifetime of the connection. */
function hold(reader: Reader, file: string, bytes: number, downloads: Set<Download>) {
  return new Promise<void>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: ports.pages, path: file, agent: false,
      highWaterMark: 1024, headers: { Host: reader.host, ...headers(reader), Connection: 'close' } });
    const download: Download = { close: () => req.destroy() };
    downloads.add(download);
    const timer = setTimeout(() => req.destroy(new Error(`No download headers for ${file}`)), responseLimitMs);
    req.once('error', reject);
    req.once('close', () => {
      clearTimeout(timer);
      downloads.delete(download);
    });
    req.once('response', (res) => {
      clearTimeout(timer);
      res.on('error', reject);
      res.pause();
      const localPort = res.socket.localPort;
      if (res.statusCode !== 200 || Number(res.headers['content-length']) !== bytes || !localPort) {
        req.destroy();
        return reject(new Error(`${file}: expected a 200 response of ${bytes} bytes, got ${res.statusCode} / ${res.headers['content-length']}`));
      }
      download.localPort = localPort;
      resolve();
    });
    req.end();
  });
}

/** Read the server end's TCP state. A paused client can miss a FIN behind unread data. */
function establishedDownloads() {
  const serverPort = ports.pages.toString(16).toUpperCase().padStart(4, '0');
  const entries = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1);
  return new Set(entries.flatMap((line) => {
    const [, local, peer, state] = line.trim().split(/\s+/u);
    return state === '01' && local.endsWith(`:${serverPort}`) ? [Number.parseInt(peer.split(':')[1], 16)] : [];
  }));
}

const asset = (bytes: number) => {
  const data = Buffer.alloc(bytes, 'a');
  data.write(`/*${randomUUID()}`);
  data.write('*/', bytes - 2);
  return data;
};

export async function prepareSlowDownloads(t: TestContext, session: Session,
  publishArchive: (cookie: string, files: [string, Buffer][]) => Promise<string>,
  memory: () => string) {
  const publications = [];
  for (let account = 0; account < accountCount; account += 1) {
    const cookie = await session.signIn(`download${account}`);
    const files: [string, Buffer][] = [['index.html', Buffer.from(html)]];
    for (let index = 0; index <= smallPerAccount; index += 1) files.push([path('small', index).slice(1), asset(smallBytes)]);
    for (let index = 0; index <= largePerAccount; index += 1) files.push([path('large', index).slice(1), asset(largeBytes)]);
    const artifactId = await publishArchive(cookie, files);
    publications.push({ cookie, artifactId });
  }

  let needsConsent = true;
  const grants = async (): Promise<Reader[]> => {
    const readers = await Promise.all(publications.map(({ cookie, artifactId }) => readPublishedPage(call, cookie, artifactId,
      { grantConsent: needsConsent, expectedHtml: servedHtml })));
    needsConsent = false;
    return readers;
  };
  const probe = async (reader: Reader, file: string, expectBusy: boolean) => {
    const answer = await new Promise<{ code: number; retryAfter?: string; body: Buffer }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: ports.pages, path: file, agent: false,
        signal: AbortSignal.timeout(responseLimitMs), headers: { Host: reader.host, ...headers(reader) } }, (res) => {
        res.toArray().then((parts) => resolve({ code: res.statusCode!, retryAfter: res.headers['retry-after'], body: Buffer.concat(parts) }), reject);
      });
      req.on('error', reject);
      req.end();
    });
    if (expectBusy) {
      assert.equal(answer.code, 503, `${file} should be refused when the download limit is full`);
      assert.deepEqual([JSON.parse(answer.body.toString()).code, answer.retryAfter], ['too_many_downloads', '5']);
    } else {
      assert.equal(answer.code, 200, `${file} should be served after the readers leave`);
      assert.equal(answer.body.length, smallBytes);
    }
  };

  const downloads = new Set<Download>();
  const close = () => {
    for (const download of downloads) download.close();
    downloads.clear();
  };
  t.after(close);
  const startLarge = (readers: Reader[]) => Promise.all(readers.flatMap((reader) =>
    Array.from({ length: largePerAccount }, (_, index) => hold(reader, path('large', index), largeBytes, downloads))));
  let openedAt = 0;
  const start = async () => {
    const readers = await grants();
    openedAt = performance.now();
    for (let index = 0; index < smallPerAccount; index += 1) {
      await Promise.all(readers.map((reader) => hold(reader, path('small', index), smallBytes, downloads)));
    }
    // No large readers yet. This refusal can only come from the byte budget.
    await probe(readers[0]!, path('small', smallPerAccount), true);
    await startLarge(readers);
    // This account holds five places and can take ten. The 41st large reader
    // is refused by the global limit while the small readers are still paused.
    await probe(readers[0]!, path('large', largePerAccount), true);
    t.diagnostic(`download limits reached in ${Math.round(performance.now() - openedAt)} ms: 64 MiB of small responses and 40 large responses held, ${memory()}`);
  };
  const connectedCount = () => {
    const connected = establishedDownloads();
    return [...downloads].filter(({ localPort }) => localPort !== undefined && connected.has(localPort)).length;
  };
  const missing = () => accountCount * (smallPerAccount + largePerAccount) - connectedCount();
  const refill = async (reason: string) => {
    t.diagnostic(`${reason}. Reopening slow readers before continuing`);
    close();
    await start();
  };

  return {
    fill: start,
    async during(label: string, work: () => Promise<void>) {
      if (missing() || performance.now() - openedAt >= renewAfterMs) {
        await refill(`${label}: readers closed or approaching the server's inactivity limit`);
      }
      assert.equal(missing(), 0, `${label}: downloads must be full before the workload`);
      await work();
      const lost = missing();
      if (lost) {
        await refill(`${label}: ${lost} slow readers closed during the workload`);
        assert.equal(missing(), 0, `${label}: downloads must be full before the retry`);
        await work();
      }
      assert.equal(missing(), 0, `${label}: downloads must stay full through the workload`);
    },
    async recover() {
      close();
      // The grant fixture also reads an ordinary page and checks its body.
      const readers = await grants();
      await probe(readers[0]!, path('small', smallPerAccount), false);
      await startLarge(readers);
      assert.equal(connectedCount(), accountCount * largePerAccount, 'all forty large-download places can be taken again');
      close();
    },
  };
}
