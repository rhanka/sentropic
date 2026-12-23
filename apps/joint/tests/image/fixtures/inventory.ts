// Prints one JSON row for each file of the image it runs in. The gate runs it as
// root, once in the published Remote image and once in the joint image.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

// Not part of an image: kernel file systems, the files the container engine writes, this script.
const outside = new Set(['/proc', '/sys', '/dev', '/gate', '/.dockerenv', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/etc/mtab']);
const rows: string[] = [];

function visit(path: string) {
  if (outside.has(path)) return;
  const stat = lstatSync(path);
  const row = { path, mode: stat.mode & 0o7777, uid: stat.uid, gid: stat.gid };
  if (stat.isDirectory()) {
    rows.push(JSON.stringify({ ...row, type: 'directory' }));
    for (const name of readdirSync(path).sort()) visit(join(path, name));
  } else if (stat.isSymbolicLink()) {
    rows.push(JSON.stringify({ ...row, type: 'link', content: readlinkSync(path) }));
  } else {
    const bytes = readFileSync(path);
    rows.push(JSON.stringify({ ...row, type: 'file', size: stat.size, elf: bytes.subarray(0, 4).toString('latin1') === '\x7fELF',
      content: createHash('sha256').update(bytes).digest('hex') }));
  }
}

visit('/');
process.stdout.write(rows.join('\n') + '\n');
