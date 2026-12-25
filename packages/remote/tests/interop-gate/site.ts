// The owner on the Remote site, over HTTPS through the tier edge: the sign-in of
// the identity provider, the passkey step before control, and the kill route.
import { randomUUID } from 'node:crypto';
import type { Tier } from '../browser-gate/tier.ts';

export interface KillAnswer {
  readonly fenced: boolean;
  readonly persisted: boolean;
  readonly enforced?: boolean;
  readonly workstationAcked?: boolean;
}

/** One owner session on the site: its cookies, as a browser keeps them. */
function session(tier: Tier) {
  const cookies = new Map<string, string>();
  const call = async (url: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const own = new URL(url).origin === tier.origin;
    if (own && cookies.size > 0) headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    if (own) {
      for (const cookie of response.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/u.exec(cookie)!;
        if (value === '') cookies.delete(name); else cookies.set(name, value);
      }
    }
    return response;
  };
  const location = (response: Response, from: string | URL) => {
    const target = response.headers.get('location');
    if (target === null) throw new Error(`sign-in: ${new URL(from).pathname} answered ${response.status} without a redirect`);
    return new URL(target, from);
  };
  /** Approves at the provider the request a site response leads to, then returns to the site. */
  const approved = async (response: Response, from: URL) => {
    const authorize = location(response, from);
    const id = /name="id" value="([^"]+)"/u.exec(await (await call(authorize)).text())?.[1] ?? '';
    const approve = new URL('/gate/approve', tier.issuer);
    const callback = location(await call(approve, { method: 'POST', body: new URLSearchParams({ id }) }), approve);
    return location(await call(callback), callback);
  };
  const signIn = async () => {
    const login = new URL('/auth/login', tier.origin);
    await approved(await call(login), login);
  };
  /** What the popup does with the ticket of the page: post it, confirm the passkey, land on the done page. */
  const stepUp = async (startTicket: string) => {
    const start = new URL('/auth/step-up/start', tier.origin);
    const body = new URLSearchParams({ startTicket });
    const end = await approved(await call(start, { method: 'POST', headers: { origin: tier.origin }, body }), start);
    if (end.href !== `${tier.origin}/auth/step-up/done`) throw new Error(`the passkey step ended on ${end.pathname}`);
  };
  return { call, signIn, stepUp, cookie: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') };
}

/** A signed-in owner: the cookie header of the page's socket, and the passkey step for its ticket. */
export async function ownerSession(tier: Tier) {
  const owner = session(tier);
  await owner.signIn();
  return { cookie: owner.cookie(), stepUp: owner.stepUp };
}

export async function ownerSignIn(tier: Tier): Promise<string> {
  return (await ownerSession(tier)).cookie;
}

export async function ownerKill(tier: Tier): Promise<KillAnswer> {
  const owner = session(tier);
  await owner.signIn();
  const orderId = randomUUID();
  const response = await owner.call(new URL('/api/v1/kill', tier.origin), {
    method: 'POST', headers: { origin: tier.origin, 'content-type': 'application/json', 'idempotency-key': orderId },
    body: JSON.stringify({ orderId, revokeKey: false }),
  });
  if (response.status !== 200) throw new Error(`the kill route answered ${response.status}`);
  return await response.json() as KillAnswer;
}
