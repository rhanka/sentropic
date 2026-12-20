/**
 * @sentropic/cluster-mesh/workstation/link
 *
 * Node-role adapter over `createTrunkLinkOwner` plus verbatim moves of h2a
 * `remote-agent/types.ts`, `remote-agent/trunk-contract.ts`, and the
 * catalogue-watch, catalogue projection, exclusions, share-allowlist, and
 * authority-ids stack (PR-S-CM2).
 */

export * from '../shared/wire-ids.js';
export * from './authority-ids.js';
export * from './types.js';
export * from './trunk-contract-types.js';
export * from './trunk-contract.js';
export {
  WORK_STATUSES,
  type CatalogueLaunchContext,
  type CataloguePresenceSession,
  type CatalogueSessionRow,
  type CatalogueSessionWorkspace,
} from './catalogue-types.js';
export * from './presence-port.js';
export * from './catalogue-plan.js';
export * from './catalogue.js';
export * from './exclusions.js';
export * from './share-allowlist.js';
export * from './catalogue-watch.js';
export * from './node-adapter.js';
