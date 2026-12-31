import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { createReadGate } from '../../packages/cluster-mesh/src/security/public-reads.ts';
import { matches, type Slot } from './config.ts';
import type { noteRead, ReadLog } from './read-log.ts';
import { readPolicyOption } from './uses/pages.ts';

function canonicalAddress(address: string): string | undefined {
  if (address.includes('%')) return;
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return;

  // The URL IPv6 serializer handles compressed, expanded and mixed notation.
  const canonical = new URL('http://[' + address + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
}

export function visitorDigest(wall = Date.now) {
  let day: number | undefined;
  let key: Buffer | undefined;
  return (addresses: string[] | undefined) => {
    const address = addresses?.length === 1 ? canonicalAddress(addresses[0]) : undefined;
    if (address === undefined) return null;
    const utcDay = Math.floor(wall() / 86_400_000);
    if (day !== utcDay || !key) {
      key?.fill(0);
      key = randomBytes(32);
      day = utcDay;
    }
    return createHmac('sha256', key).update('pages-public-content\0').update(address)
      .digest().subarray(0, 16).toString('hex');
  };
}

const invalidPage = 'invalid';
const unavailable = { status: 503, retryAfter: 5, reason: 'unavailable' } as const;

export function publicReads(slot: Pick<Slot, 'hosts' | 'options'>, log: ReadLog, note: typeof noteRead,
  digest: ReturnType<typeof visitorDigest>, mono = () => performance.now()) {
  const options = slot.options as Record<string, unknown>;
  const base = options.PAGES_PUBLIC_BASE;
  if (typeof base !== 'string' || base === options.PAGES_RAW_BASE || !slot.hosts.includes('{uuid}.' + base)) return;
  const suffix = '.' + base;
  const wildcard = '{uuid}' + suffix;
  const policy = readPolicyOption(options.PAGES_PUBLIC_READS_JSON);
  const reserve = policy && createReadGate(policy, mono);

  function match(host: string | undefined): string | null | undefined {
    if (!host?.toLowerCase().endsWith(suffix)) return;
    const label = host.slice(0, -suffix.length);
    if (!label || label.includes('.')) return;
    return matches(wildcard, host) ? label : null;
  }

  function refuse(req: IncomingMessage, res: ServerResponse, page: string | null, canReply = true) {
    const visitor = policy?.addressSource === 'traefik-real-ip' ? digest(req.headersDistinct['x-real-ip']) : null;
    const destination = req.headersDistinct['sec-fetch-dest'];
    const read = log.begin(res, {
      method: req.method, page, visitor,
      document: req.method === 'GET' && destination?.length === 1 &&
        destination[0] === 'document' && !req.headersDistinct.range,
    });
    const decision = reserve?.({ page: page ?? invalidPage, visitor: visitor ?? undefined }) ?? unavailable;
    if (!canReply) {
      if ('release' in decision) decision.release();
      res.emit('close');
      return true;
    }
    if ('release' in decision) {
      const release = () => {
        res.off('finish', release);
        res.off('close', release);
        decision.release();
      };
      res.once('finish', release);
      res.once('close', release);
      return false;
    }

    read.refuse(decision.reason);
    const body = req.method === 'HEAD' ? undefined : 'Public content temporarily unavailable.\n';
    note(res, { bytes: body?.length ?? 0 });
    res.writeHead(decision.status, {
      'Retry-After': decision.retryAfter,
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    }).end(body);
    return true;
  }
  return { match, refuse };
}
