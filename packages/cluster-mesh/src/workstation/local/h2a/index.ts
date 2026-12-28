/**
 * @sentropic/cluster-mesh/workstation/local/h2a
 *
 * Port of h2a `packages/h2a/src/{runtime,registry}` plus the listed leaf,
 * host and vendor modules it reaches, at rhanka/h2a v0.98.13-rc.17
 * (0f224e6c4) (big bang P1-P7). This barrel itself is new: it exports only
 * the injection API; the h2a surface is reachable through the deep exports.
 * Registration seams for host-injected edges (P8, host paths P8b) are exported from
 * `./inject-ports.js`: register required seams at startup, then call
 * `assertInjected()` to fail fast on a missing required edge. `INJECTION_MANIFEST`
 * also lists the optional Focus artifact checker.
 */

export * from "./inject-ports.js";
