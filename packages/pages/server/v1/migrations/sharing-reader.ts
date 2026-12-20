import { readFileSync } from 'node:fs';
import { ACTIVATION_SQL_ASSET, ACTIVATION_SQL_ASSET_SHA256 } from '@sentropic/artifacts/adapters/postgres-activation';
import { buildInstallScript, sha256Hex } from './runner.ts';

export function sharingReaderInstallScripts() {
  const activation = readFileSync(new URL(import.meta.resolve(ACTIVATION_SQL_ASSET)), 'utf8');
  if (sha256Hex(activation) !== ACTIVATION_SQL_ASSET_SHA256) throw new Error('Unexpected artifacts activation SQL');
  return [
    buildInstallScript('artifact_host', [{ filename: '0001_activation.sql', sql: activation }]),
    buildInstallScript('pages_app', [{ filename: '0006_sharing_reader.sql',
      sql: readFileSync(new URL('./0006_sharing_reader.sql', import.meta.url), 'utf8') }]),
  ];
}
