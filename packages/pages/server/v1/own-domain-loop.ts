import { DomainRouteError } from '@sentropic/cluster-mesh/domains';
import type { PagesDomains } from './own-domains.ts';

type ReconcileDomains = Pick<PagesDomains, 'routes' | 'certificate' | 'endedRoutes' | 'deletedTargets' | 'refresh'> & {
  register: Pick<PagesDomains['register'], 'held' | 'due' | 'check' | 'endTarget'>;
};

export async function reconcileOwnDomains({ routes, register, certificate, endedRoutes, deletedTargets, refresh }: ReconcileDomains,
  log: (message: string) => void, signal?: AbortSignal) {
  const deadline = performance.now() + 50_000;
  const expired = () => signal?.aborted || performance.now() >= deadline;
  try {
    let existing, held;
    try {
      if (expired()) return;
      existing = new Set(await routes.list());
      if (expired()) return;
      held = await register.held();
    } catch {
      log('Pages could not list the domains or their routes');
      return;
    }
    const wanted = new Set(held.map(({ name }) => name));
    for (const { name } of held) {
      if (expired()) return;
      if (existing.has(name)) continue;
      try {
        await routes.create(name);
        existing.add(name);
      } catch (error) {
        const status = error instanceof DomainRouteError ? error.status : undefined;
        log(`Pages could not create domain route for ${name}${status ? ` (${status})` : ''}`);
      }
    }
    let removed = [...existing].filter(name => !wanted.has(name));
    if (!wanted.size && removed.length) {
      log('Pages found routes with no held domains');
      const candidates = removed;
      removed = [];
      try {
        if (expired()) return;
        const ended = await endedRoutes(candidates);
        if (expired()) return;
        if (!(await register.held()).length) removed = ended;
      } catch {
        log('Pages could not confirm routes of ended domains');
      }
    }
    for (const name of removed) {
      if (expired()) return;
      await routes.delete(name).catch(() => log(`Pages could not delete domain route for ${name}`));
    }
    for (const domain of held) {
      if (expired()) return;
      if (domain.state !== 'waiting_certificate' || !existing.has(domain.name)) continue;
      try {
        const current = await certificate(domain);
        if (current.state !== domain.state) await refresh();
      } catch {
        log(`Pages could not reconcile the certificate for ${domain.name}`);
      }
    }
    if (expired()) return;
    const due = await register.due(100).catch(() => { log('Pages could not list due domain checks'); return []; });
    for (const domain of due) {
      if (expired()) return;
      try {
        const current = await register.check(domain.id);
        if (!current) continue;
        if (current.state !== domain.state) await refresh();
        if (!expired() && (current.state === 'active' || current.state === 'attention')) await certificate(current);
      } catch {
        log(`Pages could not check domain ${domain.name}`);
      }
    }
    if (expired()) return;
    const deleted = await deletedTargets().catch(() => { log('Pages could not list domains of deleted pages'); return []; });
    for (const target of deleted) {
      if (expired()) return;
      await register.endTarget(target).catch(() => log('Pages could not end a domain of a deleted page'));
    }
  } finally {
    await refresh();
  }
}

export function startOwnDomainLoop(domains: ReconcileDomains, log: (message: string) => void, readOnly: boolean) {
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = (readOnly ? domains.refresh() : reconcileOwnDomains(domains, log, stop.signal))
      .catch(() => log('Pages domain reconciliation failed')).finally(() => { running = undefined; });
  }, 60_000).unref();
  return async () => {
    clearInterval(timer);
    stop.abort();
    await running;
  };
}
