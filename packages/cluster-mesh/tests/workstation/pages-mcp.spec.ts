import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { canonicalManifest, manifestDigest } from '@sentropic/artifacts/codecs';
import { ARTIFACTS_TOOL_DEFINITIONS } from '@sentropic/artifacts/mcp-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authFilePath } from '../../src/workstation/enrolment-client/auth-token.js';
import { PagesClient } from '../../src/workstation/pages/client.js';
import { publishPrivate } from '../../src/workstation/pages/publish.js';
import { startPagesStdio } from '../../src/workstation/pages/stdio.js';

const artifactId = '10000000-0000-4000-8000-000000000001';
const releaseId = '20000000-0000-4000-8000-000000000001';
const html = '<!doctype html><p>synthetic site</p>';
const css = 'p { color: red; }';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const uploadIdAt = (call: number) => `30000000-0000-4000-8000-${String(call).padStart(12, '0')}`;
const tools = ['artifacts_list', 'artifacts_ensure', 'artifacts_list_access', 'artifacts_create_upload',
  'artifacts_commit_upload', 'artifacts_publish_bundle'].map((name) => {
  const { description, inputSchema, outputSchema, mutability } =
    ARTIFACTS_TOOL_DEFINITIONS[name as keyof typeof ARTIFACTS_TOOL_DEFINITIONS];
  return { name, description, inputSchema, outputSchema,
    annotations: { readOnlyHint: mutability === 'read-only', destructiveHint: false } };
});

async function fakePages() {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'pages-mcp-test-'));
  const authDir = join(temp, 'credentials');
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const uploads = new Map<string, Buffer>();
  let refreshes = 0;
  let rejectInitial = false;
  let accessMode = 'restricted';
  let widenAfter: 'upload' | 'release' | undefined;
  let redirectAt: 'token' | 'rpc' | 'put' | undefined;
  let unsafeUpload = false;
  let replaceFile: (() => Promise<void>) | undefined;
  let redirected = 0;
  let authorized: URL | undefined;

  const server = createServer(async (request, response) => {
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      const url = new URL(request.url!, issuer);
      const redirectAway = () => {
        response.writeHead(307, { location: target + '/redirect-target' });
        response.end();
      };
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        expect(url.searchParams.get('client_id')).toBe('h2a-cli');
        return reply({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
          code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true });
      }
      if (url.pathname === '/authorize') {
        authorized = url;
        const redirect = new URL(url.searchParams.get('redirect_uri')!);
        redirect.searchParams.set('state', url.searchParams.get('state')!);
        redirect.searchParams.set('code', 'fake-code');
        redirect.searchParams.set('iss', issuer);
        response.writeHead(302, { location: redirect.href });
        response.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      if (url.pathname === '/token') {
        const form = new URLSearchParams(bytes.toString());
        expect(form.get('resource')).toBe(resource);
        expect(form.get('client_id')).toBe('h2a-cli');
        if (form.get('grant_type') === 'authorization_code') {
          expect(form.get('code')).toBe('fake-code');
          expect(form.get('redirect_uri')).toBe(authorized?.searchParams.get('redirect_uri'));
          expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
            .toBe(authorized?.searchParams.get('code_challenge'));
        } else {
          expect(form.get('grant_type')).toBe('refresh_token');
          expect(form.get('refresh_token')).toBe(`synthetic-refresh-${refreshes}`);
          if (redirectAt === 'token') return redirectAway();
          refreshes += 1;
        }
        return reply({ token_type: 'Bearer', expires_in: 3600, access_token: token(),
          refresh_token: `synthetic-refresh-${refreshes}` });
      }
      if (request.method === 'PUT' && url.pathname.startsWith('/bucket/artifacts/pages-prod/staging/')) {
        expect(url.searchParams.get('X-Amz-Signature')).toBe('synthetic-signed-put');
        expect(request.headers.authorization).toBeUndefined();
        expect(request.headers.cookie).toBeUndefined();
        expect(Number(request.headers['content-length'])).toBe(bytes.length);
        if (redirectAt === 'put') return redirectAway();
        uploads.set(url.pathname.slice(url.pathname.lastIndexOf('/') + 1), bytes);
        return reply({});
      }
      expect(url.href).toBe(resource);
      if (request.headers.authorization !== `Bearer ${token()}` || (rejectInitial && refreshes === 0)) {
        return reply({ detail: 'synthetic upstream refusal' }, 401);
      }
      if (redirectAt === 'rpc') return redirectAway();
      const rpc = JSON.parse(bytes.toString());
      expect(bytes.toString()).not.toContain(html);
      expect(bytes.toString()).not.toContain(css);
      const rpcReply = (result: unknown) => reply({ jsonrpc: '2.0', id: rpc.id, result });
      if (rpc.method === 'tools/list') return rpcReply({ tools });
      expect(rpc.method).toBe('tools/call');
      const { name, arguments: args } = rpc.params;
      calls.push({ name, args });
      const output = (data: object, committed = false) => {
        const structuredContent = { ok: true, output: data, invocationId: rpc.id,
          commitState: committed ? 'committed' : 'not_committed', replayed: false };
        return rpcReply({ isError: false, structuredContent,
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }] });
      };
      switch (name) {
        case 'artifacts_list':
          expect(args).toEqual({ limit: 1 });
          return output({ total: 0, artifacts: [] });
        case 'artifacts_ensure':
          expect(args).toEqual({ bindingName: `local/${args.idempotencyKey}`, idempotencyKey: expect.stringMatching(uuid),
            title: expect.any(String) });
          return output({ artifactId, created: true, replayed: false, bindingName: args.bindingName,
            ownerId: 'synthetic-ref', storageScopeId: 'pages-prod', state: 'active', isPublic: false, withdrawn: false,
            createdAt: timestamp, updatedAt: timestamp, currentReleaseId: null, digest: null, stableUrl, versionUrl: null,
            title: args.title, description: '', icon: null, metadata: { title: args.title },
            permissions: { read: true, source: true, write: true, manage: true } }, true);
        case 'artifacts_list_access':
          expect(args).toEqual({ artifactId });
          return output({ artifactId, accessMode, owner: { userRef: 'synthetic-ref', displayName: 'Synthetic Owner' },
            grants: [], canManage: true });
        case 'artifacts_create_upload': {
          expect(args).toEqual({ artifactId, mimeType: expect.stringMatching(/^text\/(html|css)$/u), maxSize: expect.any(Number) });
          expect(args.maxSize).toBeGreaterThan(0);
          const uploadId = uploadIdAt(calls.length);
          const uploadUrl = `${unsafeUpload ? target : issuer}/bucket/artifacts/pages-prod/staging/${uploadId}?X-Amz-Signature=synthetic-signed-put`;
          return output({ uploadId, uploadUrl, method: 'PUT', maxSize: args.maxSize,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            requiredHeaders: { 'content-type': args.mimeType, 'content-length': String(args.maxSize) } });
        }
        case 'artifacts_commit_upload': {
          const { idempotencyKey, ...entry } = args;
          const uploaded = uploads.get(entry.uploadId)!;
          const created = calls.findIndex((call, index) => call.name === 'artifacts_create_upload' && uploadIdAt(index + 1) === entry.uploadId);
          expect(idempotencyKey).toMatch(uuid);
          expect(entry).toEqual({ artifactId, uploadId: expect.stringMatching(uuid), path: expect.any(String),
            size: uploaded.length, mimeType: calls[created]?.args.mimeType,
            digest: 'sha256:' + createHash('sha256').update(uploaded).digest('hex') });
          if (widenAfter === 'upload') accessMode = 'platform';
          await replaceFile?.();
          return output({ ...entry, state: 'staged', stagedAt: timestamp }, true);
        }
        case 'artifacts_publish_bundle': {
          const staged = calls.filter((call) => call.name === 'artifacts_commit_upload').map((call) => call.args);
          expect(args).toEqual({ artifactId, expectedCurrentReleaseId: null, idempotencyKey: expect.stringMatching(uuid),
            assets: staged.map(({ path, uploadId }) => ({ path, uploadId })) });
          if (widenAfter === 'release') accessMode = 'platform';
          const files = staged.map(({ path, mimeType, size, digest }) => ({ path, mimeType, size, digest }));
          const body = { schemaVersion: 'artifacts/v1', artifactId, storageScopeId: 'pages-prod',
            ownerId: 'synthetic-ref', profile: {}, files };
          const digest = manifestDigest(body);
          return output({ artifactId, releaseId, stableUrl, versionUrl: `https://${releaseId}.pages.example/`,
            manifest: canonicalManifest({ ...body, digest }), previousReleaseId: null, updatedAt: timestamp, digest,
            files: files.map((file, index) => ({ ...file, origin: `upload:${staged[index]?.uploadId}` })) }, true);
        }
        default: return reply({}, 404);
      }
    } catch (error) {
      reply({ error: String(error) }, 500);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const redirectTarget = createServer((_request, response) => {
    redirected++;
    response.writeHead(400).end();
  });
  await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', resolve));
  const target = `http://127.0.0.1:${(redirectTarget.address() as AddressInfo).port}`;
  const timestamp = new Date().toISOString();
  const stableUrl = `https://${artifactId}.pages.example/`;
  const resource = issuer + '/api/v1/mcp/apps/pages';
  const token = () => `mock.${Buffer.from(JSON.stringify({
    aud: resource, iss: issuer, sub: 'synthetic-user', client_id: 'h2a-cli', version: refreshes,
  })).toString('base64url')}.sig`;
  const connection = { issuer, resource, authDir };
  return {
    temp, authDir, issuer, stableUrl, connection, calls, uploads, client: new PagesClient(connection),
    rejectInitial: () => { rejectInitial = true; },
    useWideAccess: () => { accessMode = 'platform'; },
    widenAfter: (step: typeof widenAfter) => { widenAfter = step; },
    redirectAt: (step: typeof redirectAt) => { redirectAt = step; },
    unsafeUpload: () => { unsafeUpload = true; },
    replaceFile: (replace: typeof replaceFile) => { replaceFile = replace; },
    redirected: () => redirected,
    refreshes: () => refreshes,
    async login() {
      await this.client.login(async (url) => {
        const response = await fetch(url);
        expect(response.ok).toBe(true);
        await response.text();
      });
      expect(authorized?.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
      expect(authorized?.searchParams.get('scope')).toBe('pages:artifacts:read pages:artifacts:write offline_access');
    },
    async close() {
      await Promise.all([server, redirectTarget].map((listener) => new Promise<void>((resolve) => {
        listener.close(() => resolve());
        listener.closeAllConnections();
      })));
      await rm(temp, { recursive: true, force: true });
    },
  };
}

describe('Pages CLI with a loopback-only server', () => {
  let fake: Awaited<ReturnType<typeof fakePages>>;
  beforeEach(async () => { fake = await fakePages(); });
  afterEach(async () => { await fake.close(); });

  it('runs loopback PKCE, stores 0600 credentials and rotates a rejected token once across clients', async () => {
    await fake.login();
    expect((await stat(authFilePath(fake.authDir))).mode & 0o777).toBe(0o600);
    fake.rejectInitial();
    const other = new PagesClient(fake.connection);
    const results = await Promise.all([fake.client.rpc('tools/list'), other.rpc('tools/list')]);
    expect(results).toEqual([{ tools }, { tools }]);
    expect(fake.refreshes()).toBe(1);
  });

  it('lists and calls upstream tools over MCP stdio with protocol-only stdout', async () => {
    await fake.login();
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output })[Symbol.asyncIterator]();
    const bridge = await startPagesStdio(fake.client, input, output);
    const request = async (id: number, method: string, params?: object) => {
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const line = (await lines.next()).value;
      expect(line).not.toContain('synthetic-refresh');
      const response = JSON.parse(line);
      expect(response.id).toBe(id);
      return response.result;
    };
    try {
      const handshake = await request(1, 'initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-agent', version: '1' },
      });
      expect(handshake.capabilities.tools).toEqual({});
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      expect(await request(2, 'tools/list')).toEqual({ tools });
      expect(await request(3, 'tools/call', { name: 'artifacts_list', arguments: { limit: 1 } }))
        .toMatchObject({ isError: false, structuredContent: { ok: true, output: { total: 0, artifacts: [] } } });
    } finally {
      await bridge.close();
      output.end();
      await lines.return?.();
      input.destroy();
    }
  });

  it('streams a bundle with relative paths and verifies restricted access on both sides of publication', async () => {
    await fake.login();
    const site = join(fake.temp, 'site');
    await mkdir(join(site, 'assets'), { recursive: true });
    await writeFile(join(site, 'index.html'), html);
    await writeFile(join(site, 'assets', 'main.css'), css);
    expect(await publishPrivate(fake.client, site)).toEqual({
      artifactId, releaseId, url: fake.stableUrl, accessMode: 'restricted', grants: 0,
    });
    expect(fake.calls.map(({ name }) => name)).toEqual([
      'artifacts_ensure', 'artifacts_list_access', 'artifacts_create_upload', 'artifacts_commit_upload',
      'artifacts_create_upload', 'artifacts_commit_upload', 'artifacts_list_access', 'artifacts_publish_bundle',
      'artifacts_list_access',
    ]);
    expect(fake.calls[7]?.args.assets).toEqual([
      { path: 'assets/main.css', uploadId: uploadIdAt(3) }, { path: 'index.html', uploadId: uploadIdAt(5) },
    ]);
    expect([...fake.uploads.values()].map((bytes) => bytes.toString())).toEqual([css, html]);
  });

  it('maps a standalone HTML file to index.html', async () => {
    await fake.login();
    const file = join(fake.temp, 'report.html');
    await writeFile(file, html);
    await publishPrivate(fake.client, file);
    expect(fake.calls.find(({ name }) => name === 'artifacts_commit_upload')?.args.path).toBe('index.html');
    expect([...fake.uploads.values()].map((bytes) => bytes.toString())).toEqual([html]);
  });

  it('stops before transfer if access is wide', async () => {
    await fake.login();
    const file = join(fake.temp, 'report.html');
    await writeFile(file, html);
    fake.useWideAccess();
    await expect(publishPrivate(fake.client, file)).rejects.toThrow('did not pass the restricted');
    expect(fake.uploads.size).toBe(0);
    expect(fake.calls.map(({ name }) => name)).toEqual(['artifacts_ensure', 'artifacts_list_access']);
  });

  it.each(['upload', 'release'] as const)('rejects widening access after %s', async (step) => {
    await fake.login();
    const file = join(fake.temp, 'report.html');
    await writeFile(file, html);
    fake.widenAfter(step);
    await expect(publishPrivate(fake.client, file)).rejects.toThrow(
      step === 'upload' ? 'did not pass the restricted' : 'restricted access could not be verified',
    );
    expect(fake.calls.some(({ name }) => name === 'artifacts_publish_bundle')).toBe(step === 'release');
  });

  it.each(['token', 'rpc', 'put'] as const)('does not follow redirects from %s', async (step) => {
    await fake.login();
    fake.redirectAt(step);
    if (step === 'token') fake.rejectInitial();
    const file = join(fake.temp, 'report.html');
    await writeFile(file, html);
    const request = step === 'put' ? publishPrivate(fake.client, file) : fake.client.rpc('tools/list');
    await expect(request).rejects.toThrow();
    expect(fake.redirected()).toBe(0);
    expect(fake.calls.some(({ name }) => name === 'artifacts_commit_upload')).toBe(false);
    if (step === 'token') {
      // The grant could have been consumed before a response was lost.
      fake.redirectAt(undefined);
      await expect(fake.client.rpc('tools/list')).rejects.toThrow('pages login');
      expect(fake.refreshes()).toBe(0);
    }
  });

  it('rejects an HTTP upload URL on another origin before making the request', async () => {
    await fake.login();
    const file = join(fake.temp, 'report.html');
    await writeFile(file, html);
    fake.unsafeUpload();
    await expect(publishPrivate(fake.client, file)).rejects.toThrow('Unsafe URL');
    expect(fake.redirected()).toBe(0);
  });

  it('refuses unsafe credential permissions and a symlink on login and on RPC', async () => {
    await fake.login();
    const file = authFilePath(fake.authDir);
    const open = () => { throw new Error('The browser must not open'); };
    await chmod(file, 0o644);
    await expect(fake.client.login(open)).rejects.toThrow('mode 0600');
    await expect(fake.client.rpc('tools/list')).rejects.toThrow('mode 0600');
    const moved = join(fake.temp, 'moved');
    await rename(file, moved);
    await chmod(moved, 0o600);
    await symlink(moved, file);
    await expect(fake.client.login(open)).rejects.toThrow('no other links');
    await expect(fake.client.rpc('tools/list')).rejects.toThrow('no other links');
  });

  it('rejects a symlink in an ancestor and an encoded traversal path before contacting Pages', async () => {
    const site = join(fake.temp, 'site');
    await mkdir(site);
    await writeFile(join(site, 'index.html'), html);
    const linked = join(fake.temp, 'linked');
    await symlink(site, linked);
    await expect(publishPrivate(fake.client, join(linked, 'index.html'))).rejects.toThrow('symbolic links');
    await writeFile(join(site, '%2e%2e.html'), html);
    await expect(publishPrivate(fake.client, site)).rejects.toThrow('outside the Pages profile');
    expect(fake.calls).toEqual([]);
  });

  it('refuses a same-sized file replacement between traversal and upload', async () => {
    await fake.login();
    const site = join(fake.temp, 'site');
    await mkdir(site);
    await writeFile(join(site, 'a.css'), css);
    const index = join(site, 'index.html');
    await writeFile(index, html);
    fake.replaceFile(async () => {
      const replacement = join(site, 'replacement.html');
      await writeFile(replacement, 'x'.repeat(html.length));
      await rename(replacement, index);
    });
    await expect(publishPrivate(fake.client, site)).rejects.toThrow('changed before upload');
    expect(fake.uploads.size).toBe(1);
  });
});
