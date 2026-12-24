import { readFile } from 'node:fs/promises';

/** Sample the same suspend-aware clock as the native terminal without synchronous I/O. */
export async function bootTime(read?: () => number | null): Promise<number | null> {
  try {
    const ms = read ? read() : Number((await readFile('/proc/uptime', 'utf8')).split(' ')[0]) * 1000;
    return ms !== null && Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
  } catch { return null; }
}
