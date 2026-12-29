import { Resolver } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';
import type { DomainLookup, DomainSeen, DomainSight } from './contract.js';
import { isDomainLabel, isDomainName, requireDomainName } from './name.js';

/** The part of the resolver of Node that the checks use. */
export type DomainsResolver = Pick<Resolver, 'resolve4' | 'resolve6' | 'resolveCname' | 'resolveTxt' | 'resolveCaa'>;

export interface DomainsDnsOptions {
  /** The host that serves the names. Its addresses are read from the DNS at each look. */
  readonly entryHost: string;
  /** First part of the name of the TXT line, as in `domainLines`. */
  readonly proofPrefix: string;
  /** The authority as written in a CAA line, for example `ca.example`. */
  readonly certificateAuthority: string;
  readonly resolver?: DomainsResolver;
}

export interface DomainsDns extends DomainLookup {
  /** IPv4 address of `entryHost` for the A line, or null when the DNS does not give it now. */
  entryAddress(): Promise<string | null>;
}

/** Stands for any DNS text that is not an address, a host name or a label. */
export const DOMAIN_OTHER_VALUE = 'other value';
const SEEN_PER_LINE = 10;

/** The DNS answered that there is no such line. Every other error means that nothing is known. */
const NO_LINE: readonly unknown[] = ['ENODATA', 'ENOTFOUND', 'EBADNAME'];

class SilentDns extends Error {}

const linesOf = async <T>(answer: Promise<T[]>): Promise<T[]> => {
  try {
    return await answer;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (NO_LINE.includes(code)) return [];
    throw typeof code === 'string' ? new SilentDns() : error;
  }
};

const orSilent = async <T>(work: () => Promise<T>, silent: T): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SilentDns) return silent;
    throw error;
  }
};

const hostName = (value: string): string => value.toLowerCase().replace(/\.$/, '');

export const createDomainsDns = (options: DomainsDnsOptions): DomainsDns => {
  const { proofPrefix, certificateAuthority } = options;
  const entryHost = requireDomainName(options.entryHost);
  const dns = options.resolver ?? new Resolver({ timeout: 3000, tries: 2 });

  /** The CAA lines that count are those of the name, or else of the nearest name above it. */
  const isCertificateAllowed = async (name: string): Promise<boolean> => {
    const parts = name.split('.');
    for (let first = 0; first < parts.length; first += 1) {
      const lines = await linesOf(dns.resolveCaa(parts.slice(first).join('.')));
      if (lines.length === 0) continue;
      const issuers = lines.flatMap((line) => (line.issue === undefined ? [] : [line.issue.split(';')[0]!.trim().toLowerCase()]));
      return issuers.length === 0 || issuers.includes(certificateAuthority);
    }
    return true;
  };

  /** Only a label directly under our own host is given alone, so only this one can be a proof. */
  const labelIn = (host: string): string => {
    const label = host.split('.')[0]!;
    if (!isDomainLabel(label) || !isDomainName(host)) return '';
    return host === `${label}.${entryHost}` ? label : host;
  };

  return Object.freeze<DomainsDns>({
    entryAddress: () => orSilent(async () => (await linesOf(dns.resolve4(entryHost)))[0] ?? null, null),

    look: (name) => orSilent<DomainSight>(async () => {
      const proofName = `${proofPrefix}.${name}`;
      const [ours, ours6, ipv4, ipv6, aliases, texts, certificateAllowed] = await Promise.all([
        linesOf(dns.resolve4(entryHost)), linesOf(dns.resolve6(entryHost)),
        linesOf(dns.resolve4(name)), linesOf(dns.resolve6(name)),
        linesOf(dns.resolveCname(name)), linesOf(dns.resolveTxt(proofName)), isCertificateAllowed(name),
      ]);
      // Without our own address there is nothing to compare with.
      if (ours.length === 0) throw new SilentDns();
      const hosts = aliases.map(hostName);
      const proofs = texts.map((chunks) => chunks.join('').trim().toLowerCase());
      const labels = [...hosts.map(labelIn).filter(Boolean), ...proofs.filter(isDomainLabel)];
      const seen = (line: string, type: DomainSeen['type'], values: readonly string[], isSafe: (value: string) => boolean): DomainSeen[] =>
        [...new Set(values.map((value) => (isSafe(value) ? value : DOMAIN_OTHER_VALUE)))].slice(0, SEEN_PER_LINE)
          .map((value) => ({ name: line, type, value }));
      return {
        status: 'answered',
        labels: [...new Set(labels)],
        address: ipv4.length === 0 ? 'missing' : ipv4.every((value) => ours.includes(value)) ? 'right' : 'elsewhere',
        ipv6Elsewhere: ipv6.some((value) => !ours6.includes(value)),
        certificateAllowed,
        seen: [
          ...seen(name, 'CNAME', hosts, isDomainName), ...seen(name, 'A', ipv4, isIPv4), ...seen(name, 'AAAA', ipv6, isIPv6),
          ...seen(proofName, 'TXT', proofs, isDomainLabel),
        ],
      };
    }, { status: 'silent' }),
  });
};
