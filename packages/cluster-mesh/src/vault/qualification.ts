// CM-VAULT V0 qualification surface (design r3 section 11, amended by r4):
// platform, isolation, authentication and persistence qualification only.
// No vault daemon, storage or secret handling lives here; production code
// exists only where V0 qualification itself requires a fail-closed
// predicate or an effective-protection probe.
export * from './isolation.js';
export * from './platform.js';
export * from './policy.js';
export * from './session.js';
export * from './unlock.js';
export * from './witness.js';
