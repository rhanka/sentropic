/**
 * @sentropic/cluster-mesh/workstation/link
 *
 * Node-role adapter over `createTrunkLinkOwner` plus verbatim move of the h2a
 * catalogue-watch, catalogue projection, exclusions, share-allowlist, and
 * authority-ids stack (PR-S-CM2).
 */

export * from '../shared/wire-ids.js';
export * from './authority-ids.js';
export * from './catalogue-types.js';
export * from './presence-port.js';
export * from './catalogue-plan.js';
export * from './catalogue.js';
export * from './exclusions.js';
export * from './share-allowlist.js';
export * from './catalogue-watch.js';
export * from './node-adapter.js';
