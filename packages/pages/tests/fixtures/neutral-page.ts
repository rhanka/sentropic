import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { artifactId, html, KiB, rawFixture, type StoredFile } from './counting-store.ts';

export const files: StoredFile[] = [html(4 * KiB),
  { path: 'app.js', mimeType: 'text/javascript', bytes: Buffer.from('document.title = "t";') },
  { path: 'guide/index.html', mimeType: 'text/html', bytes: Buffer.from('<h1>Guide</h1>') },
  { path: 'guide/style.css', mimeType: 'text/css', bytes: Buffer.from('h1 { color: red }') }];
export type Visit = { method?: string; dest?: string; range?: string; id?: string; cookie?: string; socket?: Socket };

/** `visibility` is the setting of the page; `releaseId` the version shown, the present one if absent; `asked` counts the decisions; `onAsk` runs after each of them. */
export function neutralFixture(stored = files) {
  const state = { visibility: 'neutral' as 'neutral' | 'public' | undefined, releaseId: undefined as string | undefined, asked: 0, fail: false, onAsk: () => {} };
  const f = rawFixture(stored, { publicPage: async (id) => {
    state.asked += 1;
    if (state.fail) throw new Error('database detail');
    const page = id === artifactId && state.visibility
      ? { artifactId, releaseId: state.releaseId ?? f.current(), ownerId: 'owner', visibility: state.visibility } : undefined;
    state.onAsk();
    return page;
  } });
  return { f, state, visit: visitor(f) };
}

export const visitor = (f: ReturnType<typeof rawFixture>) =>
  (path: string, { method = 'GET', dest = 'document', range, id, cookie, socket = new Socket() }: Visit = {}) => {
    const req = new IncomingMessage(socket);
    req.method = method;
    req.headers = { ...(cookie && { cookie }), ...(range && { range }) };
    req.headersDistinct = { 'sec-fetch-dest': [dest] };
    return f.route(req, path, id);
  };
