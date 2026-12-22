// P12/D2 probe preload: stands in for the host injections module. It only
// tags the worker process so the probe worker can prove it ran FIRST.
globalThis.__FOCUS_WORKER_PRELOAD__ = 'registered';
