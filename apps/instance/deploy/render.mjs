import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRemoteConfig } from '../../../packages/remote/src/config/startup.ts';
import { parsePagesPublicSettings } from '../../../packages/pages/server/validation.ts';
import { parseReadPolicy } from '../../../packages/cluster-mesh/src/security/read-policy.ts';
import { OptionError } from '../bindings.ts';
import { anyDomain, decode, parseConfig } from '../config.ts';
import { remoteSettings } from '../uses/remote.ts';
import { filesPart, readNginxFiles } from './files.mjs';
import { migration } from './migration.mjs';
import { rollout } from './rollout.mjs';

class Invalid extends Error {}
function check(ok, field) {
  if (!ok) throw new Invalid(field);
}

function flags(args) {
  const result = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    check(/^--[a-z][a-z0-9-]*$/i.test(args[i]), 'arguments');
    check(['tier', 'digest', 'values', 'out', 'rehearsal'].includes(key) && !(key in result), key);
    if (key === 'rehearsal') result[key] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), key);
      result[key] = value;
    }
  }
  check(['preprod', 'prod'].includes(result.tier), 'tier');
  check(/^sha256:(?!0{64}$)[a-f0-9]{64}$/.test(result.digest), 'digest');
  check(result.values, 'values');
  check(result.out, 'out');
  return result;
}

const fields = ['REMOTE_OWNER_USER_ID', 'REMOTE_AUTH_ALLOWED_USER_IDS', 'REMOTE_PINNED_NODE_ID',
  'REMOTE_V1_EXPIRES_AT', 'REMOTE_UTC_ERROR_BOUND_MS', 'REMOTE_WORKSTATION_CLIENT_ID'];
const optional = ['REMOTE_V1_EXPIRES_AT', 'REMOTE_WORKSTATION_CLIENT_ID'];
const reportField = 'PAGES_REPORT_CONTACT';
const policyField = 'PAGES_PUBLIC_READS_JSON';
const domainsField = 'PAGES_OWN_DOMAINS';
const placeholder = /(?:^|[._@-])(?:staged|gate|example|placeholder|dummy|change[-_]?me|replace[-_]?me|todo|tbd|from-the-receipt)(?:$|[._@-])|^0[-0]*$/i;

function activation({ values, tier, rehearsal }) {
  let input;
  try { input = decode(readFileSync(values, 'utf8')); } catch { throw new Invalid('values'); }
  check(input && typeof input === 'object' && !Array.isArray(input), 'values');
  for (const key of Object.keys(input)) check(fields.includes(key) || key === reportField || key === domainsField,
    /^[A-Za-z_]\w*$/.test(key) ? key : 'values');
  const active = fields.filter(key => !optional.includes(key) || Object.hasOwn(input, key));
  for (const key of active) {
    check(typeof input[key] === 'string' && input[key].trim(), key);
    if (!rehearsal) check(!placeholder.test(input[key]), key);
  }
  check(input.REMOTE_AUTH_ALLOWED_USER_IDS === input.REMOTE_OWNER_USER_ID, 'REMOTE_AUTH_ALLOWED_USER_IDS');
  if (tier === 'preprod') check(input.REMOTE_UTC_ERROR_BOUND_MS === '100', 'REMOTE_UTC_ERROR_BOUND_MS');
  const contact = input[reportField];
  if (contact !== undefined) {
    check(typeof contact === 'string' && contact.trim(), reportField);
    if (!rehearsal) check(!placeholder.test(contact), reportField);
  }
  const ownDomains = input[domainsField];
  check(ownDomains === undefined || ownDomains === 'pages-domains-' + tier, domainsField);
  return { controlValues: Object.fromEntries(active.map(key => [key, input[key]])), contact, ownDomains };
}

function bundle(options) {
  const { tier, digest } = options;
  const { controlValues, contact, ownDomains } = activation(options);
  const preprod = tier === 'preprod';
  const example = preprod ? 'preproduction' : 'production';
  const data = decode(readFileSync(new URL('../examples/' + example + '.json', import.meta.url), 'utf8'));
  const [control, site] = data.modules;
  const prefix = preprod ? 'preprod.' : '';
  const issuer = 'https://' + prefix + 'auth.sent-tech.ca';
  control.hosts = [prefix + 'remote.sent-tech.ca'];
  delete control.options.REMOTE_V1_EXPIRES_AT;
  Object.assign(control.options, {
    REMOTE_MESH_ID: 'remote-' + tier, REMOTE_TENANT_ID: 'sentropic',
    REMOTE_OIDC_ISSUER: issuer, REMOTE_OIDC_CLIENT_ID: 'remote', ...controlValues,
  });
  site.options.OIDC_ISSUER = issuer;
  try {
    const policyFile = new URL('./public-reads/pages-public-content.v1.json', import.meta.url);
    site.options[policyField] = JSON.stringify(parseReadPolicy(decode(readFileSync(policyFile, 'utf8'))));
  } catch { throw new Invalid(policyField); }
  if (site.options.PAGES_PUBLIC_BASE && site.options.PAGES_PUBLIC_BASE !== site.hosts[0]) {
    site.options[reportField] = contact;
    try { parsePagesPublicSettings(site.hosts[0], site.options); }
    catch { throw new Invalid(reportField); }
  }
  if (ownDomains) {
    site.options[domainsField] = ownDomains;
    site.hosts.push(anyDomain);
    site.refusedDomains = ['sent-tech.ca'];
  }
  const text = JSON.stringify(data);
  let config;
  try { config = parseConfig(text); }
  catch (error) { throw error instanceof OptionError ? new Invalid(error.option) : error; }
  // Use the same identifier, UTC and 14-day activation checks as the SQL-backed broker.
  try {
    const remote = readRemoteConfig(remoteSettings(config.modules[0]));
    if (remote.v1ExpiresAt !== undefined) {
      const iso = new Date(remote.v1ExpiresAtMs).toISOString();
      check(remote.v1ExpiresAt === iso || remote.v1ExpiresAt === iso.replace('.000Z', 'Z'), 'REMOTE_V1_EXPIRES_AT');
    }
  } catch (error) {
    if (error instanceof Invalid) throw error;
    const field = fields.find(key => error.message.startsWith('Invalid Remote configuration: ' + key + ' '));
    throw new Invalid(field ?? 'config');
  }
  const namespace = 'sentropic-apps-remote-' + tier;
  let files;
  try {
    const texts = readNginxFiles(tier);
    files = texts ? filesPart(namespace, texts, dirname(config.modules[1].relay.socketPath)) : undefined;
  } catch { throw new Invalid('files'); }
  return {
    'migration.yaml': migration(namespace, config.migrations, Boolean(ownDomains)),
    'rollout.yaml': rollout(namespace, digest, text, config, files),
  };
}

function write(out, documents) {
  try {
    const dir = lstatSync(out, { throwIfNoEntry: false });
    if (dir) {
      check(dir.isDirectory() && dir.uid === process.getuid() && !readdirSync(out).length, 'out');
      chmodSync(out, 0o700);
    } else mkdirSync(out, { mode: 0o700 });
    for (const [name, text] of Object.entries(documents)) {
      if (text) writeFileSync(join(out, name), text, { flag: 'wx', mode: 0o600 });
    }
  } catch { throw new Invalid('out'); }
}

try {
  const options = flags(process.argv.slice(2));
  write(options.out, bundle(options));
} catch (error) {
  console.error(error instanceof Invalid ? error.message : 'config');
  process.exitCode = 1;
}
