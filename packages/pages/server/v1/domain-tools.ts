import { DomainError, isDomainLabel, isDomainName, requireDomainName, type Domain } from '@sentropic/cluster-mesh/domains';
import type { SiteActor } from '../ports.ts';
import { argumentsOf, isUuid, refusal, type CommentsToolDeps, type CommentsToolOutcome } from './comments-tool.ts';
import { domainArgumentMessage, domainMessage, restoreDomainMessage, type DomainLanguage } from './domain-messages.ts';
import { getDomainTool, type DomainToolName } from './domain-tool-definitions.ts';
import { domainPage, domainTarget, type PagesDomains } from './own-domains.ts';
import type { PublicPages } from './public-pages.ts';
import { principalOf } from './sharing.ts';

type Code = Parameters<typeof domainMessage>[0];
export type DomainTools = Pick<PagesDomains, 'register' | 'certificate' | 'refresh' | 'entryAddress' | 'entryHost' | 'lines'>;
type Deps = Pick<CommentsToolDeps, 'get'> & {
  checkAccount(): ReturnType<CommentsToolDeps['get']>;
  domains: DomainTools;
  publicPages: Pick<PublicPages, 'publicPage'>;
  language: DomainLanguage;
};
const codes = { target_has_domain: 'page_has_domain', domain_on_other_target: 'domain_on_other_page' } as const;
const needsAddress = (name: string) => name.split('.').length === 2 || !name.startsWith('www.');

export async function runDomainTool(tool: DomainToolName, raw: unknown, actor: SiteActor,
  { get, checkAccount, domains, publicPages, language }: Deps): Promise<CommentsToolOutcome> {
  const read = tool === getDomainTool;
  const fields = read ? ['artifactId'] : ['artifactId', 'domain'];
  const args = argumentsOf(raw, fields);
  const fail = (code: Code, details?: object) => ({ ok: false as const, body: { code, message: domainMessage(code, language), ...details } });
  const invalid = (name?: string) => ({ ok: false as const,
    body: { code: 'invalid_request', message: domainArgumentMessage(language, name) } });
  if (!args) return invalid(raw && typeof raw === 'object' && !Array.isArray(raw)
    ? Object.keys(raw).find(key => !fields.includes(key)) : undefined);
  if ((!read || Object.hasOwn(args, 'artifactId')) && !isUuid(args.artifactId)) return invalid('artifactId');
  if (!read && typeof args.domain !== 'string') return invalid('domain');
  const artifactId = args.artifactId as string | undefined;
  const { register } = domains;
  const accountId = principalOf(actor);
  const checkOwner = async (id: string) => {
    const denied = await refusal(id, { get });
    if (!denied) return null;
    const code = (denied.body as { error?: { code?: string } }).error?.code;
    return code === 'not_found' || code === 'access_denied' ? fail(code) : denied;
  };
  const addressFor = (names: readonly string[]) => names.some(needsAddress) ? domains.entryAddress() : Promise.resolve(null);
  const describe = (domain: Domain, id: string, address: string | null, open: boolean) => {
    const problem = !open && domain.state !== 'ended' ? 'not_public' : domain.problem;
    let message = domainMessage(domain.state === 'ended' ? 'ended' : problem ??
      (domain.state === 'waiting_dns' ? 'records_missing' : domain.state === 'attention' ? 'active' : domain.state), language);
    const records = domains.lines(domain, address).map((line) => {
      const values = domain.seen.filter(({ name, type }) => name === line.name && type === line.type).map(({ value }) => value);
      return { ...line, seen: values.length > 1 ? values : values[0] ?? null };
    });
    const suffix = '.' + domains.entryHost;
    const elsewhere = problem === 'two_labels' && domain.seen.find(({ type, value }) => type === 'CNAME' && isDomainName(value) &&
      !(value.endsWith(suffix) && isDomainLabel(value.slice(0, -suffix.length))));
    if (elsewhere) {
      const line = records.find(({ type }) => type === 'CNAME' || type === 'A');
      const expected = line ? `${line.name} ${line.type} ${line.value}` : `${domain.name} A`;
      message = restoreDomainMessage(language, elsewhere.value, expected);
    } else if (problem === 'two_labels' || problem === 'ipv6_points_elsewhere' || problem === 'points_elsewhere') {
      const seen = domain.seen.map(({ type, value }) => `${type} ${value}`).join(', ');
      if (seen) message += language === 'fr' ? ` DNS observé (${seen}).` : ` Observed DNS (${seen}).`;
    }
    return { domain: domain.name, artifactId: id, url: 'https://' + domain.name + '/', state: domain.state, problem, message, records,
      checkedAt: domain.checkedAt, nextCheckAt: domain.nextCheckAt, certificateValidUntil: domain.certificateUntil, endsAt: domain.endsAt };
  };
  try {
    if (artifactId) {
      const denied = await checkOwner(artifactId);
      if (denied) return denied;
    } else {
      const account = await checkAccount();
      if (!account.ok) return account.failure.publicCode === 'access_denied' ? fail('access_denied') :
        { ok: false, body: { code: account.failure.publicCode } };
    }
    if (read) {
      const owned: { domain: Domain; id: string }[] = [];
      for (const domain of await register.list(accountId)) {
        const id = domainPage(domain.target);
        if (!id || (artifactId ? artifactId !== id : await checkOwner(id))) continue;
        owned.push({ domain, id });
      }
      const address = await addressFor(owned.map(({ domain }) => domain.name));
      const result = [];
      for (const { domain, id } of owned) result.push(describe(domain, id, address, Boolean(await publicPages.publicPage(id))));
      return { ok: true, body: { domains: result } };
    }
    const id = artifactId!;
    const name = requireDomainName(args.domain);
    const target = domainTarget(id);
    if (tool === 'artifacts_remove_domain') {
      const [removed] = await register.remove({ accountId, target, name });
      if (removed) await domains.refresh();
      const previous = removed ?? (await register.list(accountId)).find((domain) => domain.name === name && domain.target === target);
      const records = previous ? domains.lines(previous, await addressFor([name])) : [];
      return { ok: true, body: { status: removed ? 'changed' : 'unchanged', message: domainMessage('removed', language),
        domain: name, artifactId: id, records } };
    }
    if (!await publicPages.publicPage(id)) return fail('not_public');
    const requested = await register.ask({ accountId, target, name });
    const address = await addressFor([name]);
    let domain = requested.domain;
    if (requested.status === 'unchanged') {
      try {
        domain = await register.check(domain.id) ?? domain;
        if (domain.checkedAt !== requested.domain.checkedAt) domain = await domains.certificate(domain);
      } finally {
        await domains.refresh();
      }
    }
    if (!address && name.split('.').length === 2) return fail('provider_unavailable');
    return { ok: true, body: { status: requested.status === 'added' ? 'changed' : 'unchanged', ...describe(domain, id, address, true) } };
  } catch (error) {
    if (!(error instanceof DomainError)) return fail('provider_unavailable');
    const code = error.code === 'target_has_domain' || error.code === 'domain_on_other_target' ? codes[error.code] : error.code;
    return fail(code, error.record ? { domain: error.record.name, artifactId: domainPage(error.record.target) } : undefined);
  }
}
