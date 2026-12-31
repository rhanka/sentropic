import { normalizeEmail } from '../core/src/email.ts';

const separatePagesBase = (siteHost: string) => siteHost.replace('pages.', 'pages-');
const mailbox = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/u;
const labels = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function parsePagesPublicSettings(siteHost: string, env: Record<string, string | undefined>) {
  const publicBase = env.PAGES_PUBLIC_BASE;
  if (publicBase !== undefined && publicBase !== siteHost && publicBase !== separatePagesBase(siteHost)) {
    throw new Error('PAGES_PUBLIC_BASE');
  }
  const separateBase = publicBase === siteHost ? undefined : publicBase;
  const contact = env.PAGES_REPORT_CONTACT;
  const reportContact = contact === undefined ? undefined : normalizeEmail(contact);
  if (separateBase !== undefined || contact !== undefined) {
    const [local, domain] = reportContact?.split('@') ?? [];
    if (!local || local.length > 64 || !mailbox.test(local) || !domain?.split('.').every(label => labels.test(label))) {
      throw new Error('PAGES_REPORT_CONTACT');
    }
  }
  return { publicBase, separateBase, reportContact };
}

export function parsePagesOwnDomains(env: Record<string, string | undefined>, domainHost: boolean) {
  const namespace = env.PAGES_OWN_DOMAINS;
  if (domainHost !== (namespace !== undefined) ||
      (namespace !== undefined && (!labels.test(namespace) || env.PAGES_PUBLIC_BASE === undefined))) {
    throw new Error('PAGES_OWN_DOMAINS');
  }
  return namespace;
}

export function endpoint(name: string, value: string, kind: 's3' | 'mcp') {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//.test(value) || url.username || url.password || url.hash ||
    (url.protocol !== 'https:' && kind === 'mcp' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error(name);
  }
}

export function databaseUrl(name: string, value: string) {
  const url = URL.parse(value);
  if (!url || !/^postgres(?:ql)?:\/\//i.test(value) || (!url.hostname && url.pathname.length <= 1)) throw new Error(name);
  try {
    decodeURIComponent(value);
  } catch {
    throw new Error(name);
  }
  return value;
}

export function limit(name: string, value: string | undefined, fallback: number) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(name);
  return number;
}
