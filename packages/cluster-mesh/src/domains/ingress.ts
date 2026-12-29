import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { isDomainName } from './name.js';

const MOUNT = '/var/run/secrets/kubernetes.io/serviceaccount';
const MAX_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** One route per domain. Both writes are idempotent. */
export interface DomainRoutes {
  /** The domains that have a route. An object that is not one of our routes is left out and never hides the others. */
  list(): Promise<string[]>;
  /**
   * A route that exists stays as it is (`unchanged`), also when the issuer, the service or the port of the host has
   * changed since: the module has no right to change a route, and deleting one stops the name. The operator deletes
   * the old routes together with the new admission rule; the host then creates them again.
   */
  create(domain: string): Promise<'changed' | 'unchanged'>;
  delete(domain: string): Promise<'changed' | 'unchanged'>;
}

/** What each route names: the cert-manager issuer and the service, both in the namespace of the routes and with a name of one part. */
export interface IngressBackend {
  readonly issuer: string;
  readonly service: string;
  readonly port: number;
}

export interface IngressRoutesOptions extends IngressBackend {
  readonly namespace: string;
  /** Origin of the Kubernetes API. Default: the address that Kubernetes gives to each container. */
  readonly server?: string;
  /** Folder of the mounted `token` and `ca.crt`. */
  readonly mount?: string;
}

/** `status` is the HTTP status of the API, or absent when it gave no usable answer. */
export class DomainRouteError extends Error {
  readonly status?: number;
  constructor(status?: number) {
    super(status ? `domain routes: the Kubernetes API answered ${status}` : 'domain routes: the Kubernetes API is not available');
    this.name = 'DomainRouteError';
    this.status = status;
  }
}

export function domainRouteName(domain: string): string {
  if (!isDomainName(domain)) throw new TypeError('domain routes: invalid domain');
  return 'd-' + createHash('sha256').update(domain).digest('hex').slice(0, 32);
}

/** The only object that this module writes. The admission rule of the cluster accepts nothing else. */
export function domainIngress(domain: string, { issuer, service, port }: IngressBackend) {
  const name = domainRouteName(domain);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name,
      annotations: {
        'cert-manager.io/issuer': issuer,
        'traefik.ingress.kubernetes.io/router.entrypoints': 'websecure',
        'traefik.ingress.kubernetes.io/router.tls': 'true',
      },
    },
    spec: {
      ingressClassName: 'traefik',
      tls: [{ hosts: [domain], secretName: name }],
      rules: [{
        host: domain,
        http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: service, port: { number: port } } } }] },
      }],
    },
  };
}

function defaultServer(): string {
  const { KUBERNETES_SERVICE_HOST: host, KUBERNETES_SERVICE_PORT: port } = process.env;
  if (!host || !port) throw new DomainRouteError();
  return `https://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

export function createIngressRoutes({ namespace, server, mount = MOUNT, ...backend }: IngressRoutesOptions): DomainRoutes {
  const { issuer, service, port } = backend;
  for (const [option, value] of Object.entries({ namespace, issuer, service })) {
    if (typeof value !== 'string' || !LABEL.test(value)) throw new TypeError(`domain routes: invalid ${option}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('domain routes: invalid port');
  const base = `/apis/networking.k8s.io/v1/namespaces/${namespace}/ingresses`;

  async function call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) {
    // Kubernetes renews the token in place: read it for each call.
    const [token, ca] = await Promise.all(['token', 'ca.crt'].map(file => readFile(join(mount, file), 'utf8')))
      .catch(() => { throw new DomainRouteError(); });
    const url = new URL(path, server ?? defaultServer());
    const text = body && JSON.stringify(body);
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const fail = () => reject(new DomainRouteError());
      const req = request(url, {
        method, ca, agent: false, signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Accept: 'application/json', Authorization: `Bearer ${token!.trim()}`,
          ...(text ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) } : {}),
        },
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', fail);
        res.on('data', (chunk: Buffer) => {
          if ((size += chunk.length) > MAX_BYTES) res.destroy(new Error('too large'));
          else chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', fail);
      req.end(text);
    });
  }

  return {
    async list() {
      const { status, text } = await call('GET', base);
      if (status !== 200) throw new DomainRouteError(status);
      try {
        const { items } = JSON.parse(text) as { items: ({ metadata?: { name?: unknown }; spec?: { rules?: { host?: unknown }[] } } | null)[] };
        // cert-manager keeps its own short routes in the same namespace.
        return items.flatMap((item) => {
          const domain = item?.spec?.rules?.[0]?.host;
          return typeof domain === 'string' && isDomainName(domain) && domainRouteName(domain) === item?.metadata?.name ? [domain] : [];
        });
      } catch {
        throw new DomainRouteError();
      }
    },
    async create(domain) {
      const { status } = await call('POST', base, domainIngress(domain, backend));
      if (status === 201) return 'changed';
      if (status === 409) return 'unchanged';
      throw new DomainRouteError(status);
    },
    async delete(domain) {
      const { status } = await call('DELETE', `${base}/${domainRouteName(domain)}`);
      if (status === 200 || status === 202) return 'changed';
      if (status === 404) return 'unchanged';
      throw new DomainRouteError(status);
    },
  };
}
