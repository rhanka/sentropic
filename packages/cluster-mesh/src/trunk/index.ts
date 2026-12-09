// Public trunk protocol v1 surface: the @sentropic/cluster-mesh/trunk
// subpath export (§7.7) shared by DB-01 and the app — JCS framing, label
// sanitization, the closed §7.2 record schemas, and the wire helper ports.
export * from './wire.js';
export * from './labels.js';
export * from './records.js';
export * from './catalogue.js';
export * from './credit.js';
export * from './handshake.js';
export * from './state-sync.js';
export * from './lifecycle.js';
export * from './terminal.js';
