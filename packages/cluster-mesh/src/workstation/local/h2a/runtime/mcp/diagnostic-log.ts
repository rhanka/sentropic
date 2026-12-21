/**
 * mcp-serve diagnostic routing (#873): diagnostics go to stderr, which is
 * correct on a pipe (hosts, probes, identity-worker forwarding) but paints
 * over someone else's TUI when stderr is an inherited terminal (Muse). On a
 * TTY, diagnostics are discarded by default: nothing reaches the terminal and
 * nothing is persisted. Off a TTY the target stream is returned untouched and
 * lines pass through byte-identical. The sink never throws into the caller.
 */
import { Writable } from "node:stream";

export interface DiagnosticRouteOptions {
  /** Injected TTY check; defaults to the target stream's own `isTTY`. */
  readonly isTTY?: boolean;
}
type WriteTarget = { write(chunk: string): unknown; readonly isTTY?: unknown };

/** True when routed diagnostics would hit a TTY (explicit option wins). */
export function diagnosticIsTTY(target: { readonly isTTY?: unknown }, options: DiagnosticRouteOptions = {}): boolean {
  return options.isTTY ?? target.isTTY === true;
}
/** Discard on a TTY; passthrough off-TTY. Never throws. */
export function createDiagnosticWriter(
  target: WriteTarget,
  options: DiagnosticRouteOptions = {}
): (line: string) => void {
  if (diagnosticIsTTY(target, options)) return () => undefined;
  return (line) => {
    try {
      target.write(line);
    } catch {
      /* a broken diagnostic sink never breaks the caller */
    }
  };
}
const WRAPPED = Symbol("h2a.diagnosticWrapped");

/** Wrap a diagnostic stream; unchanged off-TTY and when already wrapped. */
export function wrapDiagnosticStream<T extends WriteTarget>(target: T, options: DiagnosticRouteOptions = {}): T {
  if ((target as { [WRAPPED]?: unknown })[WRAPPED] === true || !diagnosticIsTTY(target, options)) return target;
  const wrapped = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    }
  }) as unknown as T & { [WRAPPED]: boolean };
  wrapped[WRAPPED] = true;
  return wrapped;
}
