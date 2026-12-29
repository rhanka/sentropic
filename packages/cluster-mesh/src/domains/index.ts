import '../modules/topology-guard.js';

export {
  DomainError,
  type DomainEndReason,
  type DomainErrorCode,
  type DomainLookup,
  type DomainProblem,
  type DomainRecord,
  type DomainSeen,
  type DomainSight,
  type DomainState,
  type DomainsStore,
} from './contract.js';
export {
  domainLines,
  isDomainLabel,
  isDomainName,
  isDomainWithin,
  newDomainLabel,
  requireDomainName,
  RESERVED_DOMAIN_ENDINGS,
  type DomainLine,
  type DomainLinesInput,
} from './name.js';
export {
  createDomainRegister,
  type Domain,
  type DomainAsk,
  type DomainRegister,
  type DomainRegisterOptions,
} from './register.js';
export { createMemoryDomainsStore } from './memory.js';
export { createPostgresDomainsStore, type DomainsPgExecutor, type DomainsPostgresOptions } from './postgres.js';
export {
  createDomainsDns,
  DOMAIN_OTHER_VALUE,
  type DomainsDns,
  type DomainsDnsOptions,
  type DomainsResolver,
} from './dns.js';
export { createIngressRoutes, DomainRouteError, type DomainRoutes, type IngressRoutesOptions } from './ingress.js';
export { readCertificateEnd, type CertificateEntryPoint } from './certificate.js';
