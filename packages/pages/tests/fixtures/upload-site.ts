import { once } from 'node:events';
import { createServer, type ServerOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createShell } from '../../shell/svelte/host.ts';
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
 */
export async function startUploadSite(publish: (args: unknown) => Promise<void>, options: ServerOptions = {}) {
  const outcome = { ok: true, replayed: false, invocationId: 'test', commitState: 'not_committed',
    result: { status: 201, body: { artifactId: '11111111-1111-4111-8111-111111111111' } } };
  const actor = { iss: 'https://idp.example.test', sub: 'owner', name: 'Owner', email: 'owner@example.test',
    emailVerified: true, admin: false, exp: Math.floor(Date.now() / 1000) + 600,
    scopes: ['pages:artifacts:read', 'pages:artifacts:write'] };
  const attempts = { count: 0 };
  const v1 = {
    artifacts: {
      profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE),
      storageScopeId: 'test',
      actor: async (request: Request) => request.headers.has('authorization') ? actor : null,
      invoke: async (tool: string, args: unknown) => {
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
  const route = createSiteRouter({ shell: createShell(site, rawBase, 'v0'), zip: createZipReader(), v1,
    auth: { session: async () => null } as unknown as SiteOptions['auth'],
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    attempts, server, port: (server.address() as AddressInfo).port,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
