export function onSigterm(close: () => Promise<void>, hardMs = 20_000) {
  function terminate() {
    // A pending promise alone cannot keep Node alive. After cleanup, only leaked
    // handles should keep the deadline in play.
    const deadline = setTimeout(() => process.exit(1), hardMs);
    void close().catch(() => { process.exitCode = 1; }).finally(() => deadline.unref());
  }
  process.once('SIGTERM', terminate);
  return () => { process.off('SIGTERM', terminate); };
}
