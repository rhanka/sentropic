import { readBindings, strings } from '../bindings.ts';
import { anyDomain, decode, isOwnDomain } from '../config.ts';
import type { Entry } from '../registry.ts';
import { parseReadPolicy } from '../../../packages/cluster-mesh/src/security/read-policy.ts';
import type { FilesReport } from '../../../packages/pages/server/app.ts';
import { parsePagesOwnDomains, parsePagesPublicSettings } from '../../../packages/pages/server/validation.ts';

export function readPolicyOption(option: unknown) {
  if (typeof option !== 'string') return;
  try { return parseReadPolicy(decode(option)); } catch { return; }
}

export const files = {
  session: ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
  comments: ['COMMENTS_CURSOR_KEY'],
  admin: ['ADMIN_EMAILS'],
  database: ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
  storage: ['PAGES_V1_S3_ENDPOINT', 'PAGES_V1_S3_REGION', 'PAGES_V1_S3_BUCKET',
    'PAGES_V1_S3_WRITER_ACCESS_KEY', 'PAGES_V1_S3_WRITER_SECRET_KEY',
    'PAGES_V1_S3_READER_ACCESS_KEY', 'PAGES_V1_S3_READER_SECRET_KEY'],
};
const headerName = /^[a-z0-9-]{1,64}$/;
const pageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isName = (value: unknown): value is string =>
  typeof value === 'string' && (headerName.test(value) || value === 'other');
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One fixed JSON line on stdout per accepted shape (DESIGN section 7); anything else writes nothing. */
function report(event: FilesReport) {
  const line = event as unknown as Record<string, unknown>;
  if (!line || typeof line !== 'object' || Array.isArray(line)) return;
  const exact = (...keys: string[]) =>
    Object.keys(line).length === keys.length && keys.every(key => Object.hasOwn(line, key));
  let fields: Record<string, unknown> | undefined;
  if (line.kind === 'survey' && exact('kind', 'files', 'ok', 'utf16', 'no_text', 'unread', 'names') &&
      ['files', 'ok', 'utf16', 'no_text', 'unread'].every(key => isCount(line[key])) &&
      Array.isArray(line.names) && line.names.length <= 256 && line.names.every(isName))
    fields = { files: line.files, ok: line.ok, utf16: line.utf16, no_text: line.no_text, unread: line.unread, names: line.names };
  else if (line.kind === 'no-place' && exact('kind', 'pageId', 'reason', 'current') &&
      typeof line.pageId === 'string' && pageId.test(line.pageId) &&
      (line.reason === 'utf-16' || line.reason === 'no-text') && typeof line.current === 'boolean')
    fields = { pageId: line.pageId, reason: line.reason, current: line.current };
  else if (line.kind === 'digest' && exact('kind', 'digest') &&
      typeof line.digest === 'string' && /^[0-9a-f]{12}$/.test(line.digest))
    fields = { digest: line.digest };
  else if (line.kind === 'store-header' && exact('kind', 'name') && isName(line.name))
    fields = { name: line.name };
  if (fields) process.stdout.write(JSON.stringify({ event: 'files', kind: line.kind, ...fields }) + '\n');
}

export const pages: Entry = {
  namespace: '/pages', contract: 1, bindings: Object.keys(files), migration: true,
  parse(input, hosts, mount) {
    const env = strings(input, ['OIDC_ISSUER', 'PAGES_ARTIFACTS'],
      ['S3_PREFIX', 'PAGES_ARTIFACTS_BROWSER_UPLOAD', 'PAGES_MCP_ISSUER', 'PAGES_MCP_RESOURCE',
        'PAGES_MCP_JWKS_URI', 'PAGES_MAX_PAGES_PER_USER', 'PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 'PAGES_LOOKUP_ATTEMPTS_PER_HOUR',
        'PAGES_PUBLIC_BASE', 'PAGES_OWN_DOMAINS', 'PAGES_REPORT_CONTACT', 'PAGES_FOLLOW_SENDING', 'PAGES_CONFIRM_LINKS',
        'PAGES_PUBLIC_READS_JSON']);
    if (!['on', 'readonly'].includes(env.PAGES_ARTIFACTS)) throw Error();
    const site = hosts.find(h => !h.includes('{'));
    if (mount !== '/' || !site ||
      !['pages.sent-tech.ca', 'preprod.pages.sent-tech.ca'].includes(site)) throw Error();
    if (env.S3_PREFIX && env.S3_PREFIX !== (site.startsWith('preprod.') ? 'preprod' : 'prod')) throw Error();
    const { separateBase } = parsePagesPublicSettings(site, env);
    const expected = [site, '{uuid}.' + site];
    if (separateBase) expected.push(separateBase, '{uuid}.' + separateBase);
    if (parsePagesOwnDomains(env, hosts.includes(anyDomain))) expected.push(anyDomain);
    if (hosts.length !== expected.length || !expected.every(host => hosts.includes(host))) throw Error();
    return { ...env, PUBLIC_URL: 'https://' + site, PAGES_RAW_BASE: site, PAGES_COMMENTS: 'on' };
  },
  async load() { throw Error('worker required'); },
  async worker(slot, root, assets) {
    const values = await readBindings(slot, files, root);
    const { parsePagesOptions, createPagesService } = await import('../../../packages/pages/server/app.ts');
    const env = slot.options as Record<string, string>;
    const policy = readPolicyOption(env.PAGES_PUBLIC_READS_JSON);
    const ownDomains = slot.hosts.includes(anyDomain) ? {
      refusedDomains: slot.refusedDomains, accepts: (name: string) => isOwnDomain(name, slot),
    } : undefined;
    const options = {
      ...parsePagesOptions({ ...env, ...Object.fromEntries(values),
        PAGES_SESSION_DATABASE_URL: values.get('DATABASE_URL') }, ownDomains),
      ...(policy && { publicReadTimeoutMs: policy.lookupTimeoutMs, reportRead: true }),
    };
    return createPagesService(options, { assets, log() {}, report });
  }
};
