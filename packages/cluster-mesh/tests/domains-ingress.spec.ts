import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createIngressRoutes, domainIngress, domainRouteName, type DomainRoutes } from '../src/domains/ingress.js';
import { selfSigned } from './fixtures/domains/certificate.js';

const path = '/apis/networking.k8s.io/v1/namespaces/own-names/ingresses';
const api = selfSigned('127.0.0.1');
let server: Server, mount: string, origin: string, routes: DomainRoutes;
let calls: { method?: string; url?: string; token?: string; body: string }[] = [];
let reply: { status: number; body?: unknown } = { status: 200 };

beforeAll(async () => {
  mount = await mkdtemp(join(tmpdir(), 'domains-'));
  server = createServer(api, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, token: req.headers.authorization, body });
    res.writeHead(reply.status, { Location: 'https://elsewhere.example.test/' })
      .end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  routes = createIngressRoutes({ namespace: 'own-names', server: origin, mount });
});
beforeEach(async () => {
  calls = [];
  await writeFile(join(mount, 'token'), 'first\n');
  await writeFile(join(mount, 'ca.crt'), api.cert);
});
afterAll(async () => {
  await new Promise(done => server.close(done));
  await rm(mount, { recursive: true });
});

it('creates exactly the object of the admission rule', async () => {
  reply = { status: 201 };
  expect(await routes.create('www.example.test')).toBe('changed');
  const name = domainRouteName('www.example.test');
  expect(name).toMatch(/^d-[0-9a-f]{32}$/);
  expect(calls).toMatchObject([{ method: 'POST', url: path, token: 'Bearer first' }]);
  expect(JSON.parse(calls[0]!.body)).toEqual({
    apiVersion: 'networking.k8s.io/v1', kind: 'Ingress',
    metadata: { name, annotations: {
      'cert-manager.io/issuer': 'own-domains',
      'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
      'traefik.ingress.kubernetes.io/router.tls': 'true',
    } },
    spec: {
      ingressClassName: 'traefik', tls: [{ hosts: ['www.example.test'], secretName: name }],
      rules: [{ host: 'www.example.test', http: { paths: [{
        path: '/', pathType: 'Prefix', backend: { service: { name: 'pages', port: { number: 8081 } } } }] } }],
    },
  });
  reply = { status: 409 };
  expect(await routes.create('www.example.test')).toBe('unchanged');
});

it('deletes one route by its name and reads the renewed token', async () => {
  reply = { status: 200 };
  expect(await routes.delete('www.example.test')).toBe('changed');
  await writeFile(join(mount, 'token'), 'second');
  reply = { status: 404 };
  expect(await routes.delete('www.example.test')).toBe('unchanged');
  const url = `${path}/${domainRouteName('www.example.test')}`;
  expect(calls).toEqual([
    { method: 'DELETE', url, token: 'Bearer first', body: '' }, { method: 'DELETE', url, token: 'Bearer second', body: '' }]);
});

it('lists its own routes and leaves those of the certificate check', async () => {
  const own = domainIngress('www.example.test');
  const creationTimestamp = '2026-12-29T10:00:00Z';
  const item = { ...own, metadata: { ...own.metadata, creationTimestamp } };
  reply = { status: 200, body: { items: [item, { metadata: { name: 'cm-acme-http-solver-abc' }, spec: {} }] } };
  expect(await routes.list()).toEqual([{ domain: 'www.example.test', createdAt: '2026-12-29T10:00:00.000Z' }]);
  expect(calls).toMatchObject([{ method: 'GET', url: path }]);
  for (const body of ['no json', {}, { items: [own] }, { items: [{ ...item, spec: domainIngress('docs.example.test').spec }] }]) {
    reply = { status: 200, body };
    await expect(routes.list()).rejects.toMatchObject({ name: 'DomainRouteError', status: undefined });
  }
});

it('sends nothing for an invalid domain or namespace', async () => {
  for (const domain of ['', 'localhost', 'WWW.example.test', '*.example.test', 'example.test.', '127.0.0.1', '../x.test']) {
    await expect(routes.create(domain)).rejects.toThrow('invalid domain');
    await expect(routes.delete(domain)).rejects.toThrow('invalid domain');
  }
  expect(() => createIngressRoutes({ namespace: 'a/b' })).toThrow('invalid namespace');
  expect(calls).toEqual([]);
});

it('gives the status of a refusal, follows no redirect and never shows the answer or the token', async () => {
  for (const status of [302, 401, 403, 422, 500]) {
    reply = { status, body: 'private text' };
    for (const call of [() => routes.list(), () => routes.create('www.example.test'), () => routes.delete('www.example.test')]) {
      const error = await call().catch((e: unknown) => e as Error);
      expect(error).toMatchObject({ name: 'DomainRouteError', status });
      expect(String(error)).not.toMatch(/private|first/);
    }
  }
  expect(calls).toHaveLength(15);
});

it('sends no token to a server that the mounted authority did not sign', async () => {
  await writeFile(join(mount, 'ca.crt'), selfSigned('127.0.0.1').cert);
  await expect(routes.list()).rejects.toMatchObject({ name: 'DomainRouteError', status: undefined });
  await rm(join(mount, 'token'));
  await expect(routes.list()).rejects.toMatchObject({ name: 'DomainRouteError', status: undefined });
  expect(calls).toEqual([]);
});
