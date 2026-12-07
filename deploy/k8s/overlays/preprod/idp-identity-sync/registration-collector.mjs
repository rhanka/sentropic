// Registration collector entrypoint, run as the FIRST init container of both
// import paths (design §4.1). It discovers app registration ConfigMaps in the
// registrations namespace only, validates the client-map contract, aggregates
// deterministically and writes the per-run snapshot (covered by its own
// SHA256SUMS) into the memory emptyDir mounted at /registration. Failures use
// the existing failure envelope {"outcome":"failed","code":...} on the
// termination log; success prints counts only — never identifiers.
import { realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RegistrationError, REGISTRATION_NAMESPACE, CLIENT_MAP_KEY, KUBE_ROOT_CA, MAX_REGISTRATIONS, validateRegistration, parseClientMapCsv, aggregateClientMaps } from './registration-validation.mjs';
import { listConfigMaps } from './registration-kube.mjs';
import { serializeClientMap, sourceSnapshotJson, writeSnapshot, sha256Hex } from './registration-snapshot.mjs';

export async function collectRegistrations({ namespace = REGISTRATION_NAMESPACE, dir = process.env.REGISTRATION_DIR || '/registration', list = listConfigMaps } = {}) {
  let items;
  try { items = await list({ namespace }); }
  catch (error) { throw error instanceof RegistrationError ? error : new RegistrationError('registration_source_unavailable', 'collection failed'); }
  const registrations = items.filter(cm => cm?.metadata?.name !== KUBE_ROOT_CA);
  if (registrations.length > MAX_REGISTRATIONS) throw new RegistrationError('registration_limit_exceeded', 'registration count limit exceeded');
  const entries = registrations.map(cm => {
    const identity = validateRegistration(cm, namespace);
    const data = cm.data[CLIENT_MAP_KEY];
    return { ...identity, rows: parseClientMapCsv(data), sha256: sha256Hex(data), bytes: Buffer.byteLength(data, 'utf8') };
  });
  const { rows, sources } = aggregateClientMaps(entries);
  writeSnapshot(dir, { 'client-map.csv': serializeClientMap(rows), 'source-snapshot.json': sourceSnapshotJson(sources, rows.length) });
  return { sources: sources.length, rows: rows.length };
}

function fail(code) {
  const envelope = JSON.stringify({ outcome: 'failed', code });
  try { writeFileSync(process.env.TERMINATION_LOG || '/dev/termination-log', `${envelope}\n`); } catch { /* termination log is best-effort */ }
  console.error(envelope);
  process.exit(1);
}

export async function main() {
  try {
    const { sources, rows } = await collectRegistrations();
    console.log(JSON.stringify({ outcome: 'collected', registration_sources: sources, client_map_rows: rows }));
  } catch (error) {
    fail(error instanceof RegistrationError ? error.code : 'registration_source_unavailable');
  }
}

// ConfigMap mounts expose the entrypoint as a symlink and Node resolves the
// main module to its realpath, so the entrypoint guard must compare realpaths
// (a plain resolve() would never match and main() would silently never run).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
