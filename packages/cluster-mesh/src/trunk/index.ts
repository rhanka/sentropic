// Public trunk protocol v1 surface: the @sentropic/cluster-mesh/trunk
// subpath export (§7.7) shared by DB-01 and the app — JCS framing, label
// sanitization, the closed §7.2 record schemas, and the wire helper ports.
export * from './wire.js';
export * from './seq.js';
export * from './labels.js';
export * from './records.js';
export * from './sx.js';
export * from './sx-vectors.js';
export * from './catalogue.js';
export * from './credit.js';
export * from './handshake.js';
export * from './state-sync.js';
export * from './lifecycle.js';
export * from './link.js';
// TRUNK_TERM_IN_MAX_RAW_BYTES is defined with the same value (4096) in
// both wire.ts (the codec enforcing the limit) and terminal.ts; name
// the wire definition explicitly so the star re-export of terminal.ts
// does not make the public surface ambiguous (TS2308).
export { TRUNK_TERM_IN_MAX_RAW_BYTES } from './wire.js';
export * from './terminal.js';
export * from './claude-change.js';
export * from './session-files.js';
export * from './session-options.js';
export * from './phone.js';
