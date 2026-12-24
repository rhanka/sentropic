import { parentPort, workerData } from 'node:worker_threads';

// The embedding host chooses the module, never the registry or a remote client.
const runtime = await import(workerData.moduleURL);
parentPort.on("message", async path => {
  parentPort.postMessage(await runtime.readTempAuditRegistry(path));
});
