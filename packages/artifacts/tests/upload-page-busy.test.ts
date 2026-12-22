/** The upload page keeps a file while the server is busy, and shows the reason of any other refusal. */
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { renderUploadPage } from '../src/server/upload-page.js';

const reply = (status: number, body: unknown, retryAfter?: string) => new Response(JSON.stringify(body),
  { status, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const busy = (retryAfter?: string) => reply(503, { code: 'upload_busy' }, retryAfter);

/** Runs the script of the page on one dropped file; `commits` answers the commits in order, then its last entry. */
async function drop(commits: (() => Response)[], renamed: string | null = null) {
  const element = () => {
    const on: Record<string, (event: unknown) => void> = {};
    return { textContent: '', hidden: true, children: [] as { textContent: string }[], on,
      appendChild(child: { textContent: string }) { this.children.push(child); },
      addEventListener(type: string, run: (event: unknown) => void) { on[type] = run; } };
  };
  const elements: Record<string, ReturnType<typeof element>> = {};
  const get = (id: string) => elements[id] ??= element();
  const sent: { path: string; idempotencyKey: string }[] = [];
  const waits: number[] = [];
  const prompts: string[] = [];
  const scripts = [...renderUploadPage({ s3Origins: ['https://s3.example.test'] })
    .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(([, source]) => source).join('\n');
  runInNewContext(scripts, { window: {}, crypto: webcrypto, history: { replaceState: () => undefined },
    location: { pathname: '/artifacts/upload/page-1', hash: '#t=token' },
    document: { getElementById: get, createElement: element, addEventListener: () => undefined },
    prompt: (text: string) => { prompts.push(text); return renamed; },
    setTimeout: (run: () => void, ms: number) => { waits.push(ms); setImmediate(run); },
    fetch: async (url: string, init: { body: string }) => {
      if (url.endsWith('/commit')) {
        sent.push(JSON.parse(init.body));
        return commits[Math.min(sent.length, commits.length) - 1]!();
      }
      return reply(200, { uploadId: 'upload-1', uploadUrl: 'https://s3.example.test/put',
        requiredHeaders: { 'content-type': 'text/plain' } });
    } });
  get('picker').on.change!({ target: { files: [Object.assign(new Blob(['one'], { type: 'text/plain' }), { name: 'a.txt' })] } });
  const status = () => get('files').children.map((row) => row.textContent);
  await expect.poll(() => status().some((text) => /staged$|failed/.test(text))).toBe(true);
  return { status: status(), sent, waits, prompts };
}

describe('commit of a file on the upload page', () => {
  it('should send the same commit again after the delay of a busy server', async () => {
    const { status, sent, waits, prompts } = await drop([() => busy('2'), () => busy(), () => busy('900'), () => reply(200, {})]);
    expect(status).toEqual(['a.txt: staged']);
    expect(waits).toEqual([2000, 5000, 30_000]);
    expect(new Set(sent.map((commit) => commit.idempotencyKey)).size).toBe(1);
    expect(prompts).toEqual([]);
  });
  it('should stop after 12 retries and say that the server is busy', async () => {
    const { status, sent, prompts } = await drop([() => busy('5')]);
    expect(sent).toHaveLength(13);
    expect(status.at(-1)).toBe('a.txt: commit failed: 503 upload_busy');
    expect(prompts).toEqual([]);
  });
  it.each([[503, 'pages_read_only'], [410, 'page_expired'], [429, 'rate_limited'], [400, 'invalid_request'],
    [409, 'page_conflict'], [500, 'internal_error']])(
    'should show %i %s at once, without asking for a new path', async (code, reason) => {
      const { status, sent, prompts } = await drop([() => reply(code, { code: reason })]);
      expect(sent).toHaveLength(1);
      expect(status.at(-1)).toBe(`a.txt: commit failed: ${code} ${reason}`);
      expect(prompts).toEqual([]);
    });
  it('should show the status of an answer that is not JSON', async () => {
    const { status } = await drop([() => new Response('<html>', { status: 502 })]);
    expect(status.at(-1)).toBe('a.txt: commit failed: 502');
  });
  it('should accept a new path when the path is already staged', async () => {
    const { status, sent, prompts } = await drop([() => reply(409, { code: 'path_already_staged' }), () => reply(200, {})], 'b.txt');
    expect(prompts).toEqual([expect.stringContaining('a.txt is already staged')]);
    expect(sent.map((commit) => commit.path)).toEqual(['a.txt', 'b.txt']);
    expect(new Set(sent.map((commit) => commit.idempotencyKey)).size).toBe(2);
    expect(status).toEqual(['a.txt: staged']);
  });
  it('should show the reason when the new path is declined', async () => {
    const { status, sent, prompts } = await drop([() => reply(409, { code: 'path_already_staged' })]);
    expect(prompts).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(status.at(-1)).toBe('a.txt: commit failed: 409 path_already_staged');
  });
});
