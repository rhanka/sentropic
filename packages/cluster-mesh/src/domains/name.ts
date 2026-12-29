import { randomBytes } from 'node:crypto';
import { DomainError } from './contract.js';
import { cleanDomainName } from './form.js';

export { isDomainName, isDomainWithin } from './form.js';

const LABEL = /^d-[a-z2-7]{26}$/;
const LABEL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Endings that no public DNS serves. */
export const RESERVED_DOMAIN_ENDINGS: readonly string[] = Object.freeze(['local', 'test', 'internal', 'arpa']);

/** Cleans capitals and one final dot, converts accents (`xn--`), and refuses all that is not a host name. */
export const requireDomainName = (value: unknown): string => {
  const name = cleanDomainName(value);
  if (name === null) throw new DomainError('invalid_domain');
  return name;
};

/** `d-` and 26 random characters (130 bits). */
export const newDomainLabel = (): string =>
  `d-${Array.from(randomBytes(26), (byte) => LABEL_ALPHABET[byte & 31]).join('')}`;

export const isDomainLabel = (value: string): boolean => LABEL.test(value);

export interface DomainLine {
  /** `instead`: for a bare domain of three parts or more, where the provider refuses the CNAME. Never for `www.`. */
  readonly use: 'required' | 'instead';
  readonly name: string;
  readonly type: 'CNAME' | 'A' | 'TXT';
  readonly value: string;
}

export interface DomainLinesInput {
  readonly name: string;
  readonly label: string;
  /** The host that serves the names: a CNAME goes to `<label>.<entryHost>`. */
  readonly entryHost: string;
  /** IPv4 address of `entryHost`. */
  readonly address: string;
  /** First part of the name of the TXT line, for example `_proof`. */
  readonly proofPrefix: string;
}

/** The DNS lines to add for one name. */
export const domainLines = (input: DomainLinesInput): readonly DomainLine[] => {
  const { name, label } = input;
  const bare = name.split('.').length === 2;
  const use = bare ? 'required' : 'instead';
  const lines: DomainLine[] = [
    { use, name, type: 'A', value: input.address },
    { use, name: `${input.proofPrefix}.${name}`, type: 'TXT', value: label },
  ];
  if (bare) return lines;
  const alias: DomainLine = { use: 'required', name, type: 'CNAME', value: `${label}.${input.entryHost}` };
  return name.startsWith('www.') ? [alias] : [alias, ...lines];
};
