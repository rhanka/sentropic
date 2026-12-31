import {
  createDomainRegister, createDomainsDns, createIngressRoutes, createPostgresDomainsStore, domainLines,
  DomainError, readCertificateEnd, requireDomainName, type Domain, type DomainRegister,
} from '@sentropic/cluster-mesh/domains';
import { pageIdPattern } from '../../shell/svelte/host.ts';
import type { OwnDomainPolicy } from '../options.ts';
import type { PagesArtifactsReaderHost } from './artifacts.ts';

const proofPrefix = '_sentropic-pages';
const uri = { host: 'traefik.traefik.svc.cluster.local', port: 443 };
export const domainTarget = (id: string) => 'page:' + id;
export const domainPage = (target: string) => target.startsWith('page:') && pageIdPattern.test(target.slice(5))
  ? target.slice(5) : undefined;

/** Serialize refreshes so an older read cannot restore a removed or transferred name. */
export function createDomainDirectory(register: Pick<DomainRegister, 'held'>) {
  let pages = new Map<string, string>();
  let pending = Promise.resolve();
  return {
    page: (host: string) => pages.get(host),
    refresh() {
      const work = pending.then(async () => {
        try {
          const next = new Map<string, string>();
          for (const record of await register.held()) {
            const id = domainPage(record.target);
            if (id && (record.state === 'active' || record.state === 'attention')) next.set(record.name, id);
          }
          pages = next;
        } catch (error) {
          pages.clear();
          throw error;
        }
      });
      pending = work.catch(() => undefined);
      return work;
    },
  };
}

export function createPagesDomains({ pool, storageScopeId: scope }: Pick<PagesArtifactsReaderHost, 'pool' | 'storageScopeId'>,
  entryHost: string, namespace: string, policy: OwnDomainPolicy, log: (message: string) => void) {
  const store = createPostgresDomainsStore({ schema: 'pages_app', executor: {
    execute: ({ text, values }) => pool.query(text, [...values]),
  } });
  const dns = createDomainsDns({ entryHost, proofPrefix, certificateAuthority: 'letsencrypt.org' });
  const core = createDomainRegister({ store, dns, scope, refused: policy.refusedDomains });
  const register: DomainRegister = { ...core, async ask(input) {
    const name = requireDomainName(input.name);
    if (!policy.accepts(name)) throw new DomainError('domain_not_allowed');
    return core.ask({ ...input, name });
  } };
  const directory = createDomainDirectory(register);
  const routes = createIngressRoutes({ namespace, issuer: 'own-domains', service: 'pages', port: 8081 });
  const refresh = () => directory.refresh().catch(() => log('Pages could not read the domain register'));

  async function certificate(domain: Domain) {
    if (!domain.provedAt || domain.state === 'ended' ||
        (domain.state === 'waiting_certificate' && domain.problem && domain.problem !== 'certificate_delayed')) return domain;
    const end = await readCertificateEnd(domain.name, uri).catch(() => {
      log('Pages could not check a domain certificate');
      return null;
    });
    return end ? (await register.noteCertificate(domain.id, end)) ?? domain : domain;
  }

  async function deletedTargets() {
    const { rows } = await pool.query<{ target: string }>(`
      SELECT d.target FROM pages_app.domains d
      LEFT JOIN artifacts.artifacts a ON a.id = split_part(d.target, ':', 2)::uuid AND a.storage_scope_id = d.scope
      WHERE d.scope = $1 AND d.ended_at IS NULL AND (a.id IS NULL OR a.terminal_deleted_at IS NOT NULL)`, [scope]);
    return rows.map(({ target }) => target);
  }

  async function endedRoutes(names: string[]) {
    const { rows } = await pool.query<{ name: string }>(`
      SELECT DISTINCT name FROM pages_app.domains
      WHERE scope = $1 AND name = ANY($2::text[]) AND proved_at IS NOT NULL AND ended_at IS NOT NULL`, [scope, names]);
    return rows.map(({ name }) => name);
  }

  void refresh();
  return {
    page: directory.page, refresh, routes, register, certificate, endedRoutes, deletedTargets,
    entryHost, entryAddress: dns.entryAddress,
    lines(domain: Domain, address: string | null) {
      return domainLines({ name: domain.name, label: domain.label, entryHost, address: address ?? '', proofPrefix })
        .filter((line) => line.type !== 'A' || Boolean(address));
    },
  };
}

export type PagesDomains = ReturnType<typeof createPagesDomains>;
