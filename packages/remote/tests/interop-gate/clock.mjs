// Candidate test process only. Simulate losing the kernel boot-time
// reading without changing a node clock or adding a runtime fault switch.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const read = fs.readFileSync;
fs.readFileSync = function (path, ...options) {
  if (path === '/proc/uptime' && fs.existsSync('/gate/clock/lost')) throw new Error('clock unavailable');
  return read(path, ...options);
};
syncBuiltinESMExports();
