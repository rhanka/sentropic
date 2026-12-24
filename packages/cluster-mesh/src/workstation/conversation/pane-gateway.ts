import { pane, PANE_SAMPLE_MS } from "./pane.js";

type State = 'off' | 'unknown' | 'unavailable' | 'active' | 'idle' | 'rate-limited';
type Reading = { gateway: State; served?: string };
const unknown: Reading = { gateway: 'unknown' };
const unavailable: Reading = { gateway: 'unavailable' };

export function localOrigin(base: string) {
  try {
    const url = new URL(base);
    if (['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname) &&
        !url.username && !url.password) return url.origin;
  } catch { /* Unusable launch context. */ }
}

function modelId(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 64) return;
  if (/^gpt-[1-9](?:\.\d{1,2})?(?:-codex)?(?:-mini|-nano|-pro)?(?:-\d{4}-\d{2}-\d{2})?$/.test(raw)) return raw;
  return pane({ model: raw }).model?.split('[')[0];
}

export async function gateway(client: string, base: string, startedAt: number, model: unknown,
  get: typeof fetch = fetch): Promise<Reading> {
  if (!base) return { gateway: 'off' };
  const origin = localOrigin(base);
  if (!origin) return unavailable;
  if (!client || client === '.' || client === '..' || !Number.isFinite(startedAt) || startedAt <= 0) return unknown;
  const signal = AbortSignal.timeout(400);
  try {
    const response = await get(origin + '/v1/status/client/' + encodeURIComponent(client), {
      signal, redirect: 'error', credentials: 'omit',
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return response.status === 404 ? unknown : unavailable;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let remaining = 16384;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      remaining -= chunk.value.length;
      if (remaining < 0) { await reader.cancel(); return unknown; }
      text += decoder.decode(chunk.value, { stream: true });
    }
    const entry = JSON.parse(text + decoder.decode());
    if (entry?.clientSessionId !== client || typeof entry.gatewaySessionId !== 'string' ||
        !entry.gatewaySessionId || typeof entry.updatedAt !== 'string') return unknown;
    const now = Date.now();
    const at = Date.parse(entry.updatedAt);
    if (!Number.isFinite(at) || at < startedAt || at > now) return unknown;
    const pending = entry.inFlightRequests;
    if (!Number.isSafeInteger(pending) || pending < 0 || (entry.state === 'active') !== (pending > 0)) return unknown;
    if (entry.state === 'active') return now - at <= 300000 ? { gateway: 'active' } : unknown;
    if (entry.state === 'rate-limited') {
      const limit = entry.lastRateLimit;
      const since = typeof limit?.at === 'string' ? Date.parse(limit.at) : NaN;
      if (!Number.isFinite(since) || since < startedAt || since > at) return unknown;
      const retry = limit.retryAfterMs;
      if (retry === undefined ? now - at > 60000 : !Number.isSafeInteger(retry) || retry <= now - since) return unknown;
      return { gateway: 'rate-limited' };
    }
    if (entry.state !== 'idle') return unknown;
    // During a request upstreamModel is just the planned route.
    const served = modelId(entry.upstreamModel);
    if (entry.detailsAmbiguous === false &&
        Number.isSafeInteger(entry.requestCount) && entry.requestCount > 0 && served &&
        typeof model === 'string' && modelId(entry.requestedModel) === model.split('[')[0] &&
        served !== model.split('[')[0]) return { gateway: 'idle', served };
    return { gateway: 'idle' };
  } catch (error) {
    return signal.aborted || (error instanceof Error && error.name === 'TimeoutError') ? unknown : unavailable;
  }
}

/** Per shared session. A route or model change immediately hides old evidence. */
export class GatewaySample {
  private next = -Infinity;
  private key?: string;
  private value?: Reading;

  async sample(client: string, base: string, startedAt: number, model: unknown) {
    const key = JSON.stringify([client, base, startedAt, model]);
    if (key !== this.key) this.value = undefined;
    if (!base) return { gateway: 'off' };
    const now = performance.now();
    if (now < this.next) return this.value ?? unknown;
    this.next = now + PANE_SAMPLE_MS;
    this.key = key;
    this.value = await gateway(client, base, startedAt, model);
    return this.value;
  }
}
