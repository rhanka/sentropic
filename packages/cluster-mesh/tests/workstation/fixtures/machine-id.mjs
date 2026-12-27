import { createRequire, syncBuiltinESMExports } from 'node:module';
const fs = createRequire(import.meta.url)('node:fs');
const { readFileSync } = fs;

export function readWithMachineId(path, ...options) {
  return path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id'
    ? 'c5'.repeat(16) : readFileSync(path, ...options);
}

export function installMachineId() {
  fs.readFileSync = readWithMachineId;
  syncBuiltinESMExports();
}
