// Release A lot A14: exact-origin checks for invitation cookie writes and reads.
// Admit only the exact receiving origin with `Sec-Fetch-Site: same-origin`,
// or an absent Origin with `Sec-Fetch-Site: same-origin`. Reject opaque
// `null`, foreign origins, non-same-origin fetch sites and conflicting signals.

export const admitsInviteBrowserOrigin = (input: {
  readonly origin: string | null | undefined;
  readonly fetchSite: string | null | undefined;
  readonly forwardedProto: string | null | undefined;
  readonly host: string | null | undefined;
}): boolean => {
  const site = input.fetchSite?.trim().toLowerCase() ?? null;
  const origin = input.origin?.trim() ?? null;
  if (origin === null && site === null) return false;
  if (origin === 'null') return false;
  const proto = (input.forwardedProto?.split(',')[0]?.trim() || 'http').toLowerCase();
  const host = (input.host ?? '').trim().toLowerCase();
  if (host.length === 0) return false;
  if (origin !== null && origin.toLowerCase() !== `${proto}://${host}`) return false;
  if (site !== null && site !== 'same-origin') return false;
  return true;
};
