/**
 * @sentropic/cluster-mesh/workstation/local/h2a
 *
 * Verbatim port of h2a `packages/h2a/src/{runtime,registry}` (big bang P1-P7).
 * Registration seams for host-injected edges (P8, host paths P8b) are exported from
 * `./inject-ports.js`: call every `registerX(impl)` at startup, then
 * `assertInjected()` to fail fast on a missing edge. `INJECTION_MANIFEST`
 * lists all 18 seams.
 */

export * from "./inject-ports.js";
