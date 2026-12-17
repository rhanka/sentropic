import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { credentialDirectory, type ClockWatcher } from '../config/startup.ts';

export type ClockProbe = (nonce: string, signal: AbortSignal) => Promise<unknown>;

export function localBootId(): string {
  const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(id)) {
    throw new Error('Missing kernel boot identity');
  }
  return id;
}

/** Dedicated mTLS credentials. No redirects, ambient CA roots or Kubernetes API token. */
export function createClockProbe(
  watcher: ClockWatcher, bootId: string, read: (path: string) => string,
): ClockProbe {
  return (nonce, signal) => new Promise((resolve, reject) => {
    // Kubelet replaces the projected files on renewal. Read inside the probe
    // so a missing file or mismatched pair rejects even the first poll.
    const credentials = {
      ca: read(credentialDirectory + '/REMOTE_CLOCK_CA'),
      cert: read(credentialDirectory + '/REMOTE_CLOCK_CERT'),
      key: read(credentialDirectory + '/REMOTE_CLOCK_KEY'),
    };
    if (Object.values(credentials).some(value => !value.trim())) throw new Error('Missing clock credentials');
    if (!new X509Certificate(credentials.ca).ca) throw new Error('Invalid clock CA');
    if (new X509Certificate(credentials.cert).toLegacyObject().subject.CN !== 'remote-broker') {
      throw new Error('Invalid clock client identity');
    }
    const { inventory, nodeName, revision } = watcher;
    const body = JSON.stringify({ nonce, nodeName, bootId, inventory, revision });
    if (Buffer.byteLength(body) > 4096) throw new Error('Clock request too large');
    const req = request(watcher.url, {
      ...credentials, rejectUnauthorized: true, agent: false, signal, method: 'POST',
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    }, response => {
      response.on('error', reject);
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('Clock probe refused'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8192) response.destroy(new Error('Clock response too large'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
