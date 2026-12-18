import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

it('imports every Node entry without Svelte, chat-ui or browser globals', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('./node-imports.mjs', import.meta.url))]);
});
