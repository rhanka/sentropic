// The owner on the Remote site, over HTTPS through the tier edge: the sign-in of
// the identity provider, then the kill route.
import type { Tier } from '../browser-gate/tier.ts';

export interface KillAnswer { readonly fenced: boolean; readonly persisted: boolean; readonly workstationAcked: boolean }

export async function ownerKill(tier: Tier): Promise<KillAnswer> {
  const cookies = new Map<string, string>();
  const call = async (url: string | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const own = new URL(url).origin === tier.origin;
    if (own && cookies.size > 0) headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(url, { ...init, headers, redirect: 'manual' });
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
  const login = new URL('/auth/login', tier.origin);
  const authorize = location(await call(login), login);
  const id = /name="id" value="([^"]+)"/u.exec(await (await call(authorize)).text())?.[1] ?? '';
  const approve = new URL('/gate/approve', tier.issuer);
  const callback = location(await call(approve, { method: 'POST', body: new URLSearchParams({ id }) }), approve);
  await call(callback);
  const response = await call(new URL('/api/v1/kill', tier.origin), { method: 'POST', headers: { origin: tier.origin } });
  if (response.status !== 200) throw new Error(`the kill route answered ${response.status}`);
  return await response.json() as KillAnswer;
}
