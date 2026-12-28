import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from './config.ts';
import { BindingError } from './bindings.ts';

async function main(args: string[]) {
  const worker = args[0] === 'worker' && args.length === 5 && args[3] === '--slot' && !!args[4];
  if ((!worker && !(args[0] === 'serve' && args.length === 3)) || args[1] !== '--config' || !args[2])
    throw Error('usage: serve --config <file> | worker --config <file> --slot <id>');
  const text = await readFile(args[2], 'utf8').catch(() => { throw Error('cannot read config'); });
  const config = parseConfig(text);
  if (worker) {
    const slot = config.modules.find(m => m.id === args[4]);
    if (!slot?.relay || !slot.entry.worker) throw Error('invalid worker');
    try {
      const { serveWorker } = await import('./worker.ts');
      const service = await slot.entry.worker(slot, undefined, '/workspace/host/assets/' + slot.use);
      await serveWorker({ socketPath: slot.relay.socketPath, service });
    } catch (error) {
      throw error instanceof BindingError ? error : Error('worker startup failed');
    }
    return;
  }
  const app = await (await import('./host.ts')).serve(config);
  process.once('SIGTERM', () => {
    setTimeout(() => process.exit(1), 15_000).unref();
    void app.close().catch(() => { process.exitCode = 1; });
  });
}

// Both roles preload this entry. A synchronous veto must precede Node's
// evaluation of an accidental image CMD, including when a DSN leaked in.
const script = process.argv[1];
if (script && script !== '-' && resolve(script) !== fileURLToPath(import.meta.url)) {
  console.error('invalid core command');
  process.exit(1);
}
if (Object.hasOwn(process.env, 'DATABASE_URL')) {
  console.error('invalid DATABASE_URL');
  process.exit(1);
}
// In-pod diagnostics use node -e or stdin and do not start a second host.
if (script && script !== '-') {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
