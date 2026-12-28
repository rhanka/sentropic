import { readFile } from 'node:fs/promises';
import { parseConfig } from './config.ts';
import { serve } from './host.ts';

async function main(args: string[]) {
  if (args.length !== 3 || args[0] !== 'serve' || args[1] !== '--config' || !args[2])
    throw Error('usage: serve --config <file>');
  const text = await readFile(args[2], 'utf8').catch(() => { throw Error('cannot read config'); });
  const app = await serve(parseConfig(text));
  process.once('SIGTERM', () => void app.close().catch(() => { process.exitCode = 1; }));
}
main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
