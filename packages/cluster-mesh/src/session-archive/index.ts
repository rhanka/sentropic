// session-archive Lot 1: offline legacy registration (no remote client).
// Imported through the `@sentropic/cluster-mesh/session-archive` subpath so
// the root barrel never pulls `node:sqlite` into every consumer (MAJOR 13).
export * from './errors.js';
export * from './json.js';
export * from './manifest.js';
export * from './ledger.js';
export * from './local-hash.js';
export * from './register-report.js';
export { planLegacyRegistration, registerLegacyArchives, type SessionArchiveRegistrationInput } from './register.js';
export * from './remote-boundary.js';
export * from './cli.js';
