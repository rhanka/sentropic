import { DomainRouteError } from '@sentropic/cluster-mesh/domains';
import type { PagesDomains } from './own-domains.ts';

type ReconcileDomains = Pick<PagesDomains, 'routes' | 'register' | 'certificate' | 'deletedTargets' | 'refresh'>;

export async function reconcileOwnDomains({ routes, register, certificate, deletedTargets, refresh }: ReconcileDomains,
  log: (message: string) => void, signal?: AbortSignal) {
  let existing, held;
  try {
    existing = new Set(await routes.list());
    held = await register.held();
  } catch {
    log('Pages could not list the domains or their routes');
    return;
  }
  const wanted = new Set(held.map(({ name }) => name));
  for (const { name } of held) {
    if (signal?.aborted) return;
    if (existing.has(name)) continue;
    try {
      await routes.create(name);
      existing.add(name);
    } catch (error) {
      const status = error instanceof DomainRouteError ? error.status : undefined;
      log(`Pages could not create domain route for ${name}${status ? ` (${status})` : ''}`);
    }
  }
  for (const name of existing) {
    if (signal?.aborted) return;
    if (!wanted.has(name)) await routes.delete(name).catch(() => log(`Pages could not delete domain route for ${name}`));
  }
  for (const domain of held) {
    if (signal?.aborted) return;
    if (domain.state !== 'waiting_certificate' || !existing.has(domain.name)) continue;
    const current = await certificate(domain);
    if (current.state !== domain.state) await refresh();
  }
  for (const domain of await register.due(100)) {
    if (signal?.aborted) return;
    const current = await register.check(domain.id);
    if (!current) continue;
    if (current.state !== domain.state) await refresh();
    if (current.state === 'active' || current.state === 'attention') await certificate(current);
  }
  if (!signal?.aborted) {
    for (const target of await deletedTargets()) await register.endTarget(target);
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
