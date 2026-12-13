import { IncomingMessage } from 'node:http';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../../server/adapters/zip.ts';
import { Socket } from 'node:net';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import { createShell } from '../../shell/svelte/host.ts';
import type { StagingPort } from '../../server/adapters/staging.ts';
import type { PageMetadata, StagedReleaseFile } from '../../server/ports.ts';
import { createSiteRouter } from '../../server/router.ts';
import { rawBase, site } from './v0/server-http.ts';

// Shared doubles for the M4 wiring suites: an in-memory StagingPort that
// copies each appended part (the real adapters send it before resolving) and
// a legacy site router whose publishPage records the staged files it got.

export const MiB = 1024 * 1024;
export const actor = { iss: 'https://auth.sent-tech.ca', sub: 'user-1', exp: 4_102_444_800,
  email: 'user@example.test', emailVerified: true, name: 'User', admin: false };

export function fakeStaging(onAppend?: (chunk: Uint8Array) => void) {
  const objects = new Map<string, { contentType: string; parts: Uint8Array[]; versionId: string }>();
  const discarded: string[] = [];
  const signals: AbortSignal[] = [];
  let versions = 0;
  let seals = 0;
  let largestAppend = 0;
  let largestRead = 0;
  let appends = 0;
  const sealed = (key: string, versionId: string) => {
    const found = objects.get(key);
    if (!found || found.versionId !== versionId) throw new Error(`no sealed staging object ${key}@${versionId}`);
    return found.parts;
  };
  const byteLength = (parts: readonly Uint8Array[]) => parts.reduce((total, part) => total + part.byteLength, 0);
  // M8 — the double streams the parts it already holds, in place: it never
  // joins them, so a reader that wants the whole body has to allocate it
  // itself. A materialising double would hide exactly the buffering the
  // 192 MiB rule forbids and could make a green suite prove nothing.
  const pieces = async function* (parts: readonly Uint8Array[], start = 0, end = Infinity) {
    let at = 0;
    for (const part of parts) {
      const from = Math.max(start - at, 0);
      const to = Math.min(end - at, part.byteLength - 1);
      if (from <= to) {
        largestRead = Math.max(largestRead, to + 1 - from);
        yield part.subarray(from, to + 1);
      }
      at += part.byteLength;
      if (at > end) return;
    }
  };
  const port: StagingPort = {
    async open({ key, contentType, signal }) {
      if (signal !== undefined) signals.push(signal);
      const parts: Uint8Array[] = [];
      return {
        async append(chunk) {
          appends += 1;
          largestAppend = Math.max(largestAppend, chunk.byteLength);
          onAppend?.(chunk);
          parts.push(new Uint8Array(chunk));
        },
        async commit() {
          seals += 1;
          const versionId = `v-staged-${++versions}`;
          objects.set(key, { contentType, parts, versionId });
          return { versionId };
        },
        async abort() { parts.length = 0; },
      };
    },
    async openSealed({ key, versionId }) { return pieces(sealed(key, versionId)); },
    async openRange({ key, versionId, start, endInclusive }) {
      const parts = sealed(key, versionId);
      const last = Math.min(endInclusive, byteLength(parts) - 1);
      return { byteLength: Math.max(0, last - start + 1),
        stream: pieces(parts, start, last) };
    },
    async discard({ key }) { discarded.push(key); objects.delete(key); },
  };
  return { port, objects, discarded, signals, appends: () => appends, seals: () => seals,
    largestAppend: () => largestAppend, largestRead: () => largestRead };
}

export type Published = { page: PageMetadata; files: readonly StagedReleaseFile[] };

export function legacyRouter(staging: StagingPort, seen: { session?: (request: Request) => void } = {}) {
  const published: Published[] = [];
  const trip = async () => { throw new Error('not probed'); };
  const router = createSiteRouter({
    shell: createShell(site, rawBase, 'v0'),
    auth: { session: async (request: Request) => { seen.session?.(request); return actor; },
      artifactsActor: async () => actor,
      login: trip, callback: trip, logout: trip, logoutDone: trip },
    staging, stagingKeyPrefix: 'preprod/pages-staging',
    ready: async () => undefined,
    comments: { enabled: false, route: trip, close: async () => undefined },
    log: () => undefined,
    legacy: {
      readOnly: false, pageWrites: createKeyMutex(), uploadAttemptsPerHour: 20, lookupAttemptsPerHour: 30,
      grantConsent: async () => undefined, hasRelease: async () => false, hasConsent: async () => true,
      pages: { getPage: async () => null,
        publishPage: async (page: PageMetadata, files: readonly StagedReleaseFile[]) => { published.push({ page, files }); },
        listPages: async () => [], listAllPages: async () => [], deletePage: async () => undefined },
      reader: { getFile: async () => null },
      tickets: { mint: async () => 'ticket' },
      access: { recordSignIn: async () => undefined, readerGrant: async () => undefined,
        hasReaderGrant: async () => false, lookupPeople: async () => [], listAccess: async () => [],
        setAccess: async () => undefined },
    },
  } as unknown as Parameters<typeof createSiteRouter>[0]);
  return { router, published };
}

const u16 = (view: DataView, at: number, value: number) => view.setUint16(at, value, true);
const u32 = (view: DataView, at: number, value: number) => view.setUint32(at, value, true);

/** Builds a real single-disk ZIP (stored or deflated entries), as a client would. */
export function buildZip(sources: Array<{ path: string; data: Uint8Array; method?: 0 | 8 }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const source of sources) {
    const name = Buffer.from(source.path, 'utf8');
    const method = source.method ?? 8;
    const body = method === 8 ? deflateRawSync(source.data) : Buffer.from(source.data);
    const crc = crc32(source.data);
    const local = Buffer.alloc(30 + name.length);
    const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x800); u16(lv, 8, method);
    u32(lv, 14, crc); u32(lv, 18, body.length); u32(lv, 22, source.data.length); u16(lv, 26, name.length);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    const cv = new DataView(central.buffer, central.byteOffset, central.byteLength);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 0x031e); u16(cv, 6, 20); u16(cv, 8, 0x800); u16(cv, 10, method);
    u32(cv, 16, crc); u32(cv, 20, body.length); u32(cv, 24, source.data.length); u16(cv, 28, name.length);
    u32(cv, 38, 0o100644 * 0x10000); u32(cv, 42, offset);
    name.copy(central, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
  u32(ev, 0, 0x06054b50); u16(ev, 8, sources.length); u16(ev, 10, sources.length);
  u32(ev, 12, directory.length); u32(ev, 16, offset);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

export function uploadReq(path: string, body: Uint8Array, contentType: string, extra: Record<string, string> = {}) {
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.url = path;
  req.headers = { origin: site, 'sec-fetch-site': 'same-origin', 'content-type': contentType,
    'content-length': String(body.byteLength), ...extra };
  req.headersDistinct = { 'sec-fetch-dest': ['empty'] };
  req.push(Buffer.from(body));
  req.push(null);
  return { req, target: path, path: path.split('?', 1)[0], origin: site };
}
