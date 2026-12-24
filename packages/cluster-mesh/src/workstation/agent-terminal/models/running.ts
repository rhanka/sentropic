import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';

/** A gateway that wrote its process and its address in a file. */
export interface Running { readonly pid: number; readonly endpoint: string }

const READY_MS = 1_500;
export const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** Process and address that a gateway wrote about itself. */
export function readRunning(file: string): Running | null {
  try {
    const { pid, baseUrl } = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; baseUrl?: unknown };
    if (!Number.isSafeInteger(pid) || (pid as number) < 1 || typeof baseUrl !== 'string') return null;
    // The gateway names localhost and listens on IPv4 only.
    const port = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/?$/.exec(baseUrl)?.[1];
    return port && isAlive(pid as number) ? { pid: pid as number, endpoint: `http://127.0.0.1:${port}` } : null;
  } catch { return null; }
}

export async function answers(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/readyz`, { signal: AbortSignal.timeout(READY_MS), redirect: 'error' });
    return response.ok && ((await response.json()) as { ready?: unknown }).ready === true;
  } catch { return false; }
}

export const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer().once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});
