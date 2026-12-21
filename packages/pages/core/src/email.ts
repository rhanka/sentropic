export function normalizeEmail(value: string): string | undefined {
  const [local, domain, extra] = value.trim().toLowerCase().normalize('NFC').split('@');
  if (!local || !domain || extra !== undefined || /[\s\p{Cc}<>]/u.test(local) || /[\s<>%/\\?#:[\]]/u.test(domain)) return;
  // Keep URL host parsing from rewriting numeric labels as an IPv4 address.
  const suffix = '.invalid';
  let host: string;
  try {
    host = new URL(`http://${domain}${suffix}`).hostname;
  } catch {
    return;
  }
  if (!host.endsWith(suffix)) return;
  const asciiDomain = host.slice(0, -suffix.length);
  const email = `${local}@${asciiDomain}`;
  if (email.length <= 254 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(asciiDomain)) return email;
}
