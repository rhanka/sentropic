import { readBindings, strings } from '../bindings.ts';
import type { Entry } from '../registry.ts';

export const files = {
  session: ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
  comments: ['COMMENTS_CURSOR_KEY'],
  admin: ['ADMIN_EMAILS'],
  database: ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
  storage: ['PAGES_V1_S3_ENDPOINT', 'PAGES_V1_S3_REGION', 'PAGES_V1_S3_BUCKET',
    'PAGES_V1_S3_WRITER_ACCESS_KEY', 'PAGES_V1_S3_WRITER_SECRET_KEY',
    'PAGES_V1_S3_READER_ACCESS_KEY', 'PAGES_V1_S3_READER_SECRET_KEY'],
};
export const pages: Entry = {
  namespace: '/pages', contract: 1, bindings: Object.keys(files), migration: true,
  parse(input, hosts, mount) {
    const env = strings(input, ['OIDC_ISSUER', 'PAGES_ARTIFACTS'],
      ['S3_PREFIX', 'PAGES_ARTIFACTS_BROWSER_UPLOAD', 'PAGES_MCP_ISSUER', 'PAGES_MCP_RESOURCE',
        'PAGES_MCP_JWKS_URI', 'PAGES_MAX_PAGES_PER_USER', 'PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 'PAGES_LOOKUP_ATTEMPTS_PER_HOUR',
        'PAGES_PUBLIC_BASE']);
    if (!['on', 'readonly'].includes(env.PAGES_ARTIFACTS)) throw Error();
    const site = hosts.find(h => !h.includes('{'));
    if (mount !== '/' || !site || hosts.length !== 2 || !hosts.includes('{uuid}.' + site) ||
      !['pages.sent-tech.ca', 'preprod.pages.sent-tech.ca'].includes(site)) throw Error();
    if (env.S3_PREFIX && env.S3_PREFIX !== (site.startsWith('preprod.') ? 'preprod' : 'prod')) throw Error();
    if (env.PAGES_PUBLIC_BASE !== undefined && env.PAGES_PUBLIC_BASE !== site) throw Error();
    return { ...env, PUBLIC_URL: 'https://' + site, PAGES_RAW_BASE: site, PAGES_COMMENTS: 'on' };
  },
  async load() { throw Error('worker required'); },
  async worker(slot, root, assets) {
    const values = await readBindings(slot, files, root);
    const { parsePagesOptions, createPagesService } = await import('../../../packages/pages/server/app.ts');
    const options = parsePagesOptions({ ...slot.options as Record<string, string>, ...Object.fromEntries(values),
      PAGES_SESSION_DATABASE_URL: values.get('DATABASE_URL') });
    return createPagesService(options, { assets, log() {} });
  }
};
