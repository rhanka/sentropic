import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { env, folder, home } from './support.js';
import { localRows } from '../../../../src/workstation/agent-terminal/engines/index.js';

// Replace the outer executable in tests only. No launcher override in the production environment.
vi.mock(import('../../../../src/workstation/agent-terminal/engines/codex-box.js'), async original => ({
  ...await original(), get bwrap() { return join(home, 'bwrap'); },
}));

export const gpt = 'gpt-6.2-sol';
export const state = () => join(env.XDG_STATE_HOME || join(home, '.local/state'), 'sentropic/stp/codex');
export const row = () => localRows(env, folder).find(entry => entry.id === gpt)!;
export function installBox(scenario = '', signedIn = true) {
  env.CODEX_HOME = join(home, 'never');
  env.OPENAI_API_KEY = 'never';
  writeFileSync(join(home, 'codex'), '#!/bin/sh\nexit 9\n', { mode: 0o700 });
  // The discovery check needs only an exit code, even on a heavily loaded host.
  writeFileSync(join(home, 'bwrap'), `#!/bin/sh
for arg do
  if [ "$prev" = --bind ] && [ ! -d "$arg/tmp" ]; then exit 1; fi
  prev=$arg
done
if [ "$arg" = --version ]; then exit ${scenario === 'denied' ? 1 : 0}; fi
# Verify the original environment before removing shell additions (Bash exports SHLVL even after unset).
[ "$(/usr/bin/wc -c </proc/$$/environ)" -eq 0 ] || exit 1
unset PWD
exec /usr/bin/env -u SHLVL "${process.execPath}" "${fileURLToPath(new URL('./codex-fake.mjs', import.meta.url))}" "$0" "$@"
`, { mode: 0o700 });
  writeFileSync(join(home, 'scenario'), scenario);
  if (signedIn) {
    mkdirSync(state(), { mode: 0o700, recursive: true });
    writeFileSync(join(state(), 'auth.json'), 'unreadable', { mode: 0 });
  }
}
