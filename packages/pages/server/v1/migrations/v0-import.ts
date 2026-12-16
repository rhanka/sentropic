import { readFileSync } from 'node:fs';
import { buildInstallScript } from './runner.ts';

export function v0ImportInstallScript() {
  return buildInstallScript('pages_app', ['0007_v0_import.sql', '0008_cutover.sql', '0009_cutover_identity.sql'].map((filename) => ({
    filename, sql: readFileSync(new URL(filename, import.meta.url), 'utf8'),
  })));
}
