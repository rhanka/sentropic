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
