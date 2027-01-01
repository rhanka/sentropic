import { request } from 'node:http';
import type { ControlTransport } from './control-server.js';

export class GatewayControlError extends Error {
  constructor(readonly code: string) { super('gateway control operation refused'); }
}

export const createSocketControlTransport = (controlSocket: string, timeoutMs = 5_000): ControlTransport => ({
  invoke(op, args, token, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const body = JSON.stringify({ op, args, token });
    if (Buffer.byteLength(body) > 65_536) return Promise.reject(new GatewayControlError('CONTROL-BAD-BODY'));
    return new Promise((resolve, reject) => {
      // Preserve the caller's abort reason; transport failures stay CONTROL-UNAVAILABLE.
      const fail = () => reject(signal?.aborted ? signal.reason : new GatewayControlError('CONTROL-UNAVAILABLE'));
      const req = request({ socketPath: controlSocket, path: '/control', method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 131_072) res.destroy(new GatewayControlError('CONTROL-BAD-BODY'));
          else chunks.push(chunk);
        });
        res.on('error', fail);
        res.on('end', () => {
          try {
            const envelope = JSON.parse(Buffer.concat(chunks).toString()) as { ok: boolean; result: unknown; code?: string };
            if (res.statusCode !== 200 || envelope.ok !== true) {
              reject(new GatewayControlError(typeof envelope.code === 'string' && /^[A-Z-]{1,64}$/.test(envelope.code) ? envelope.code : 'CONTROL-FAILURE'));
            } else resolve(envelope.result);
          } catch { reject(signal?.aborted ? signal.reason : new GatewayControlError('CONTROL-BAD-BODY')); }
        });
      });
      const deadline = setTimeout(() => req.destroy(), timeoutMs);
      req.once('close', () => clearTimeout(deadline));
      req.on('error', fail);
      req.end(body);
    });
  },
});
