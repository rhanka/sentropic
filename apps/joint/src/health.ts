import { createServer, request, type Server } from 'node:http';
import type { CheckResult, CheckTarget } from './protocol.ts';
import type { Supervisor } from './supervisor.ts';

export const checkTimeoutMs = 5_000;
const maxAnswerBytes = 65_536;

interface Answer { readonly status: number; readonly body: string }

/** One local request. `undefined` when nothing answered in time. */
function ask({ port, host }: CheckTarget, path: string, timeoutMs: number): Promise<Answer | undefined> {
  return new Promise((resolve) => {
    const call = request({
      host: '127.0.0.1', port, path, agent: false, signal: AbortSignal.timeout(timeoutMs),
      ...(host ? { headers: { Host: host } } : {}),
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { if (body.length < maxAnswerBytes) body += chunk; });
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, body }); });
      response.on('error', () => { resolve(undefined); });
    });
    call.on('error', () => { resolve(undefined); });
    call.end();
  });
}

/**
 * `/healthz` tells whether the function answers (always 200); it touches no backend. A failed or
 * silent `/readyz` marks the function unavailable without restarting it.
 */
async function checkHealthAndReadiness(target: CheckTarget, timeoutMs = checkTimeoutMs): Promise<CheckResult | undefined> {
  if ((await ask(target, '/healthz', timeoutMs))?.status !== 200) return undefined;
  const ready = (await ask(target, '/readyz', timeoutMs))?.status === 200;
  return { state: ready ? 'serving' : 'unavailable', ready };
}

export const checkPages = checkHealthAndReadiness;
export const checkGames = checkHealthAndReadiness;

/** Remote stays ready while locked or without PostgreSQL, so that its emergency pages stay reachable. */
export async function checkRemote(target: CheckTarget, timeoutMs = checkTimeoutMs): Promise<CheckResult | undefined> {
  if ((await ask(target, '/livez', timeoutMs))?.status !== 200) return undefined;
  const ready = (await ask(target, '/readyz', timeoutMs))?.status === 200;
  const control = await ask(target, '/healthz/control', timeoutMs);
  let status: { pg?: unknown; audit?: unknown; brokerGeneration?: unknown; latches?: unknown } = {};
  try { status = JSON.parse(control?.body ?? '{}') as typeof status; } catch { /* Not a status: not serving. */ }
  if (!ready) return { state: 'unavailable', ready };
  if (Array.isArray(status.latches) && status.latches.length > 0) return { state: 'locked', ready };
  const serving = status.pg === true && status.audit === true && typeof status.brokerGeneration === 'string';
  return { state: serving ? 'serving' : 'unavailable', ready };
}

export function createHealthServer(supervisor: Pick<Supervisor, 'started' | 'ready' | 'status' | 'heap'>): Server {
  return createServer((req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method !== 'GET') { send(405); return; }
    switch (req.url) {
      case '/livez': send(200); return;
      case '/startupz': send(supervisor.started() ? 200 : 503); return;
      case '/readyz': send(supervisor.ready() ? 200 : 503); return;
      case '/functions': send(200, { functions: supervisor.status() }); return;
      case '/heap': send(200, { functions: supervisor.heap() }); return;
      default: send(404);
    }
  });
}
