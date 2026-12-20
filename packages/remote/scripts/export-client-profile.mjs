import { readFileSync } from 'node:fs';
import { exportClientProfile } from '../src/config/client-profile.ts';

try {
  const { bytes, sha256 } = exportClientProfile(JSON.parse(readFileSync(0, 'utf8')));
  process.stderr.write('Remote profile SHA-256 ' + sha256 + '\n');
  process.stdout.write(bytes);
} catch {
  process.stderr.write('Remote profile export refused. Check site configuration, client registration and expiry.\n');
  process.exitCode = 1;
}
