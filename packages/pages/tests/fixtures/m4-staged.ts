import { IncomingMessage } from 'node:http';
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
  let versions = 0;
  let largestAppend = 0;
  const whole = (key: string, versionId: string) => {
    const found = objects.get(key);
    if (!found || found.versionId !== versionId) throw new Error(`no sealed staging object ${key}@${versionId}`);
    return Buffer.concat(found.parts);
  };
  const slices = async function* (bytes: Uint8Array) {
    for (let at = 0; at < bytes.length; at += 64 * 1024) yield bytes.subarray(at, at + 64 * 1024);
  };
  const port: StagingPort = {
    async open({ key, contentType }) {
      const parts: Uint8Array[] = [];
      return {
        async append(chunk) {
          largestAppend = Math.max(largestAppend, chunk.byteLength);
          onAppend?.(chunk);
          parts.push(new Uint8Array(chunk));
        },
        async commit() {
          const versionId = `v-staged-${++versions}`;
          objects.set(key, { contentType, parts, versionId });
          return { versionId };
        },
        async abort() { parts.length = 0; },
      };
    },
    async openSealed({ key, versionId }) { return slices(whole(key, versionId)); },
    async openRange({ key, versionId, start, endInclusive }) {
      const slice = whole(key, versionId).subarray(start, endInclusive + 1);
      return { byteLength: slice.byteLength, stream: slices(slice) };
    },
    async discard({ key }) { discarded.push(key); objects.delete(key); },
  };
  return { port, objects, discarded, largestAppend: () => largestAppend };
}

export type Published = { page: PageMetadata; files: readonly StagedReleaseFile[] };

export function legacyRouter(staging: StagingPort) {
  const published: Published[] = [];
  const trip = async () => { throw new Error('not probed'); };
  const router = createSiteRouter({
    shell: createShell(site, rawBase, 'v0'),
    auth: { session: async () => actor, artifactsActor: async () => actor,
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
