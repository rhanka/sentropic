import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import type { PublicationBlobStore } from '@sentropic/artifacts/server/publication';
import { createPrivateArtifactStorage } from '../../../api/src/services/artifacts/lifecycle';
import { createPlacementBlobStore, parseBlobInlineMaxBytes, parseBlobPlacementMode } from '../../../api/src/services/artifacts/blob-placement';
import { createContentRuntime } from './runtime';
import { createLiveUpgrade } from './live-upgrade';
import { liveFromEnv, withRemoteAddress } from './live-config';
import type { LiveProxy } from './live';
import { createSupervisorRoute } from './host';
import { supervisorRelayFromEnv, type SupervisorRelay } from './supervisor-relay';
import { dataPlaneFromEnv, type CustodyIssuer } from './data-plane';
import { custodyIssuerFromEnv } from './custody-issuer';

/** TLS terminates at the dedicated W3.d ingress; Host is validated, forwarded identity is ignored. */
export async function startContentServer(options: {
  env?: NodeJS.ProcessEnv; hostname?: string; port?: number;
  live?: LiveProxy; supervisorRelay?: SupervisorRelay;
  custodyIssuer?: CustodyIssuer;
} = {}): Promise<Server> {
  const env = options.env ?? process.env;
  const enabled = () => env.APP_ARTIFACT_CONTENT_ENABLED === '1';
  const port = options.port ?? Number(env.ARTIFACT_CONTENT_PORT ?? '8791');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid content port');
  let live = options.live;
  let pool: Pool | undefined;
  let s3: S3Client | undefined;
  let handle: (request: Request) => Promise<Response> = async () => new Response(null, {
    status: 404, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
  try {
    const dataPlane = dataPlaneFromEnv(env, options.custodyIssuer ?? custodyIssuerFromEnv(env));
    // The supervisor relay is the workers' only ingress (A-LIVE §8.1): its own flag, independent of content and live.
    const supervisor = createSupervisorRoute({ relay: options.supervisorRelay ?? supervisorRelayFromEnv(env, dataPlane),
      baseDomain: env.APP_ARTIFACT_CONTENT_BASE_DOMAIN });
    if (enabled()) {
      const required = (name: string) => {
        const value = env[name];
        if (!value) throw new Error(`${name} required for artifact content`);
        return value;
      };
      const connectionString = required('DATABASE_URL');
      const baseDomain = required('APP_ARTIFACT_CONTENT_BASE_DOMAIN');
      const keyFile = required('APP_ARTIFACT_CONTENT_SIGNING_KEY_FILE');
      live ??= liveFromEnv(env, baseDomain, dataPlane);
      const signingSecret = () => readFileSync(keyFile);
      if (signingSecret().length < 32) throw new Error('Dedicated content signing key must contain at least 32 bytes');
      // CMF-S2: every mode reads through the composite so `db`-placed blobs stay
      // readable (spec §2.4.1); a mode the environment does not offer fails at boot.
      const placementMode = parseBlobPlacementMode(env.APP_ARTIFACT_STORAGE_PLACEMENT);
      const placementInlineMaxBytes = parseBlobInlineMaxBytes(env.APP_ARTIFACT_STORAGE_INLINE_MAX_BYTES);
      pool = new Pool({ connectionString, max: 10 });
      let blobs: { getBlob: (key: string) => Promise<Uint8Array | undefined> };
      const s3Configured = Boolean(env.APP_ARTIFACT_S3_BUCKET && env.APP_ARTIFACT_S3_REGION &&
        env.APP_ARTIFACT_S3_ACCESS_KEY_ID && env.APP_ARTIFACT_S3_SECRET_ACCESS_KEY);
      if ((placementMode === 's3' || placementMode === 'db+s3') && !s3Configured) {
        throw new Error(`Artifact blob placement mode '${placementMode}' requires object-store env (APP_ARTIFACT_S3_*)`);
      }
      if (placementMode === 's3') {
        const bucket = required('APP_ARTIFACT_S3_BUCKET');
        s3 = new S3Client({ region: required('APP_ARTIFACT_S3_REGION'), endpoint: env.APP_ARTIFACT_S3_ENDPOINT,
          forcePathStyle: !!env.APP_ARTIFACT_S3_ENDPOINT, credentials: {
            accessKeyId: required('APP_ARTIFACT_S3_ACCESS_KEY_ID'), secretAccessKey: required('APP_ARTIFACT_S3_SECRET_ACCESS_KEY'),
          } });
        const storage = await createPrivateArtifactStorage({ client: s3, bucket });
        const composite = createPlacementBlobStore({ pool, s3: storage.blobs,
          mode: placementMode, inlineMaxBytes: placementInlineMaxBytes });
        blobs = { getBlob: key => composite.getBlob(key) };
      } else {
        // DB-only deployments serve from `blob_bytes`; unconfigured object reads miss.
        let objectBlobs: PublicationBlobStore;
        if (s3Configured) {
          s3 = new S3Client({ region: env.APP_ARTIFACT_S3_REGION!, endpoint: env.APP_ARTIFACT_S3_ENDPOINT,
            forcePathStyle: !!env.APP_ARTIFACT_S3_ENDPOINT, credentials: {
              accessKeyId: env.APP_ARTIFACT_S3_ACCESS_KEY_ID!, secretAccessKey: env.APP_ARTIFACT_S3_SECRET_ACCESS_KEY!,
            } });
          const storage = await createPrivateArtifactStorage({ client: s3, bucket: env.APP_ARTIFACT_S3_BUCKET! });
          objectBlobs = storage.blobs;
        } else {
          objectBlobs = {
            putBlob: async (key) => { throw new Error(`Object placement not configured (content put ${key})`); },
            getBlob: async () => undefined,
            getBlobRange: async () => undefined,
            listKeys: async () => [],
            deleteBlob: async () => {},
          };
        }
        const composite = createPlacementBlobStore({ pool, s3: objectBlobs,
          mode: placementMode, inlineMaxBytes: placementInlineMaxBytes });
        blobs = { getBlob: key => composite.getBlob(key) };
      }
      const runtime = createContentRuntime({ pool, baseDomain, signingSecret, enabled, live,
        profileDigest: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE).profileDigest,
        blobs });
      handle = request => {
        if (new URL(request.url).pathname.startsWith('/_reader/') && env.APP_ARTIFACT_READER_ENABLED !== '1') {
          return Promise.resolve(new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } }));
        }
        return runtime.fetch(request);
      };
    }
    const server = serve({ hostname: options.hostname ?? '0.0.0.0', port, fetch: (request, bindings) => {
      const url = new URL(request.url);
      if (url.pathname === '/healthz' && request.method === 'GET') return new Response('ok', {
        headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
      });
      // The cleartext listener is internal-only. Never use X-Forwarded-Host/Proto as routing authority.
      url.protocol = 'https:';
      // A Request is not a RequestInit: handing one to another Request's init reads the body through
      // the wrong receiver and throws 'Illegal invocation' on Node 26. Method, signal, headers and
      // the unread body are carried over explicitly, so no request is dropped on that runtime.
      const body = request.body;
      const internal = withRemoteAddress(new Request(url, {
        method: request.method, headers: request.headers, signal: request.signal,
        ...(body ? { body, duplex: 'half' } : {}),
      } as RequestInit), bindings.incoming.socket.remoteAddress);
      return supervisor(internal) ?? handle(internal);
    } }) as Server;
    if (live && env.APP_ARTIFACT_CONTENT_BASE_DOMAIN) {
      server.on('upgrade', createLiveUpgrade({ live,
        baseDomain: env.APP_ARTIFACT_CONTENT_BASE_DOMAIN, enabled }));
    }
    server.once('close', () => { void pool?.end(); s3?.destroy(); });
    return await new Promise<Server>((resolve, reject) => {
      server.once('error', reject);
      server.once('listening', () => { server.removeListener('error', reject); resolve(server); });
    });
  } catch (error) { await pool?.end(); s3?.destroy(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startContentServer().then(server => {
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  }).catch(() => { console.error('Artifact content startup refused'); process.exitCode = 1; });
}
