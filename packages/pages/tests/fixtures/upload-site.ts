import { EventEmitter, once } from 'node:events';
import { createServer, type ServerOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createShell } from '../../shell/svelte/host.ts';
import { createBodyAdmission, stopOnClose } from '../../server/body-admission.ts';
import { createZipReader } from '../../server/adapters/zip.ts';
import { createSiteRouter, drainBody, errorFor, publishBodyLimit } from '../../server/router.ts';
import { rawBase, site } from './v0/server-http.ts';

type SiteOptions = Parameters<typeof createSiteRouter>[0];
type Site = Extract<SiteOptions, { v1: unknown }>['v1'];

/** Signed in when the request carries this header; anonymous otherwise. */
export const signedIn = { Authorization: 'Bearer owner' };

/**
 * The real site router and its three publication routes (form, API and agent) over HTTP,
 * without a database: `publish` stands for the storage. The refusal steps are those of app.ts.
 * `older` replaces the artifacts by the first version of Pages.
 */
export async function startUploadSite(publish: (args: unknown) => Promise<void>, options: ServerOptions = {},
  older?: { legacy: object; session: object }) {
  const outcome = { ok: true, replayed: false, invocationId: 'test', commitState: 'not_committed',
    result: { status: 201, body: { artifactId: '11111111-1111-4111-8111-111111111111' } } };
  const actor = { iss: 'https://idp.example.test', sub: 'owner', name: 'Owner', email: 'owner@example.test',
    emailVerified: true, admin: false, exp: Math.floor(Date.now() / 1000) + 600,
    scopes: ['pages:artifacts:read', 'pages:artifacts:write'] };
  const attempts = { count: 0 };
  /** What the storage holds: a release as artifacts_list_assets describes it, one file per page, or a staged file. */
  const stored = { releaseId: '22222222-2222-4222-8222-222222222222', mimeType: 'text/html', size: 0, others: [] as { mimeType: string; size: number }[],
    /** Runs before the storage describes a release. */
    list: async () => {} };
  const v1 = {
    artifacts: {
      profile: compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
        requireExpectedCurrentReleaseId: true,
        selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_revert', 'artifacts_create_upload',
          'artifacts_commit_upload', 'artifacts_list_assets', 'artifacts_publish_bundle', 'artifacts_publish_bundle_v2'] as const)],
        operations: [...RADAR_ARTIFACTS_PROFILE.operations,
          ...['create_upload', 'commit_upload', 'publish_bundle', 'publish_bundle_v2'].map((operation) =>
            ({ operation, limits: { idempotencyKeyMaxUnits: 256 }, defaults: operation === 'create_upload' ? {} : { profile: {} } })),
          { operation: 'list_assets', limits: { listAssetsLimitMin: 1, listAssetsLimitMax: 100 }, defaults: { limit: 20 } }] }),
      storageScopeId: 'test',
      upload: { sessions: { get: async () => ({ maxSize: stored.size }) } },
      actor: async (request: Request) => request.headers.has('authorization') ? actor : null,
      invoke: async (tool: string, args: unknown) => {
        if (tool === 'artifacts_list_assets') {
          await stored.list();
          const { releaseId = stored.releaseId, cursor = '0' } = args as { releaseId?: string; cursor?: string };
          const files = [{ mimeType: stored.mimeType, size: stored.size }, ...stored.others];
          const next = Number(cursor) + 1;
          return { ...outcome, result: { status: 200, body: { releaseId, assets: files.slice(next - 1, next), ...(next < files.length && { nextCursor: String(next) }) } } };
        }
        if (tool !== 'artifacts_ensure') await publish(args);
        return outcome;
      },
    },
    countUpload: async () => { attempts.count += 1; },
    publishUploadedFiles: async (_id: string, _key: string, files: unknown) => {
      await publish(files);
      return outcome;
    },
    browserUpload: false, readOnly: false, mcpAuth: null,
  } as unknown as Site;
  const mode = (older ? { legacy: older.legacy } : { v1 }) as { v1: Site };
  const admission = createBodyAdmission();
  /** Emits `wait` with the answer to come, once a request has asked for its turn. */
  const line = new EventEmitter<{ wait: [{ answer: Promise<boolean> }] }>();
  const wait: typeof admission.wait = (...asked) => {
    const answer = admission.wait(...asked);
    line.emit('wait', { answer });
    return answer;
  };
  const route = createSiteRouter({ admission: { ...admission, wait }, shell: createShell(site, rawBase, 'v0'), zip: createZipReader(), ...mode,
    auth: { session: async () => older?.session ?? null } as unknown as SiteOptions['auth'],
    comments: { enabled: false } as SiteOptions['comments'], ready: async () => undefined });
  const server = createServer(options, async (req, res) => {
    const target = req.url!;
    const path = target.split('?', 1)[0];
    const response = await route({ req, target, path, origin: site }).catch(errorFor);
    const limit = publishBodyLimit(path);
    if (limit !== undefined && response.status !== 413) await drainBody(req, limit);
    if (!req.complete || response.status === 413) res.setHeader('Connection', 'close');
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  stopOnClose(server, admission);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    attempts, line, stored, server, port: (server.address() as AddressInfo).port,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
