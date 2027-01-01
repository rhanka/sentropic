import { createHash } from 'node:crypto';
import { cleanDomainName, isDomainName, isDomainWithin } from '../../packages/cluster-mesh/src/domains/form.ts';
import { OptionError } from './bindings.ts';
import { registry, lookup, type Entry } from './registry.ts';

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw Error('invalid ' + field);
}
export function decode(text: string) {
  let value;
  try { value = JSON.parse(text); } catch { throw Error('invalid JSON'); }
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      check(!keys.has(key), 'duplicate JSON key');
      keys.add(key);
    }
  }
  return value;
}
function record(value: unknown, field: string, keys?: readonly string[]): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), field);
  if (keys) {
    for (const key of keys) check(Object.hasOwn(value, key), field + '.' + key);
    check(Object.keys(value).length === keys.length, field + ' fields');
  }
  return value as Record<string, unknown>;
}
function integer(value: unknown, field: string, min = 1, max = Number.MAX_SAFE_INTEGER) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, field);
  return value;
}
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function id(value: unknown, field: string) {
  check(typeof value === 'string' && label.test(value), field);
  return value;
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function matches(pattern: string, name: string) {
  const parts = name.split('.');
  const labels = pattern.split('.');
  return parts.length === labels.length && labels.every((p, i) => p === '{uuid}' ? uuid.test(parts[i]) : p === parts[i]);
}
export const anyDomain = '{domain}';
/** Whether {domain} may take a name. Fixed hosts are reserved on every port. */
export function isOwnDomain(name: string, { refusedDomains, ownDomainBase }: Pick<Slot, 'refusedDomains' | 'ownDomainBase'>): boolean {
  if (!isDomainName(name) || isDomainWithin(name, refusedDomains)) return false;
  if (!ownDomainBase || !isDomainWithin(name, [ownDomainBase])) return true;
  const suffix = '.' + ownDomainBase;
  if (!name.endsWith(suffix)) return false;
  const child = name.slice(0, -suffix.length);
  return !child.includes('.') && child !== 'preprod' && !uuid.test(child);
}
function overlaps(a: string, b: string) {
  const other = b.split('.');
  return a.split('.').length === other.length && a.split('.').every((p, i) =>
    p === other[i] || matches(p, other[i]) || matches(other[i], p));
}
function resources(data: Record<string, unknown>) {
  return { cpuMilli: integer(data.cpuMilli, 'cpuMilli'), memoryMi: integer(data.memoryMi, 'memoryMi') };
}
function requests(data: Record<string, unknown>, limits: ReturnType<typeof resources>) {
  if (!Object.hasOwn(data, 'requests')) return;
  const req = resources(record(data.requests, 'requests', ['cpuMilli', 'memoryMi']));
  check(req.cpuMilli <= limits.cpuMilli && req.memoryMi <= limits.memoryMi, 'requests');
  return req;
}
function optionalRequests(value: unknown, name: string, fields: string[]) {
  if (Object.hasOwn(record(value, name), 'requests')) fields.push('requests');
  return record(value, name, fields);
}
function list(value: unknown, field: string): unknown[] {
  check(Array.isArray(value), field);
  return value;
}
function parseSlot(value: unknown, catalog: ReadonlyMap<string, Entry>, replicas: number) {
  const open = list(record(value, 'modules').hosts, 'hosts').includes(anyDomain);
  const m = optionalRequests(value, 'modules', ['id', 'use', 'mode', 'port', 'hosts', 'mount', 'limits', 'options', 'bindings',
    ...(open ? ['refusedDomains'] : [])]);
  const use = id(m.use, 'use');
  check(m.mode === 'local' || m.mode === 'worker', 'mode');
  const hosts = list(m.hosts, 'hosts').map(name => {
    if (name === anyDomain) return anyDomain;
    check(typeof name === 'string' && name.replace('{uuid}', 'x'.repeat(36)).length <= 253 &&
      name.split('.').every(p => label.test(p) || p === '{uuid}') && name.split('{uuid}').length <= 2, 'hosts');
    return name;
  });
  check(hosts.length, 'hosts');
  // The one list of names that nobody may own: the host reads it here, and the module gives it to its register.
  const refusedDomains = open ? list(m.refusedDomains, 'refusedDomains').map(value => {
    const name = cleanDomainName(value);
    check(name, 'refusedDomains');
    return name;
  }) : [];
  const mount = m.mount;
  check(typeof mount === 'string' && /^(?:\/|(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+)$/.test(mount), 'mount');
  const fields = ['cpuMilli', 'memoryMi', 'oldMi'];
  if (m.mode === 'worker') fields.push('connections', 'bufferKiB');
  const limits = record(m.limits, 'limits', fields);
  const budget = resources(limits);
  const oldMi = integer(limits.oldMi, 'oldMi', 1, budget.memoryMi - 1);
  const entry = lookup(catalog, use);
  check((m.mode === 'worker') === !!entry.worker, 'mode');
  const relay = m.mode === 'worker' ? {
    socketPath: '/run/instance/slots/' + id(m.id, 'id') + '/http.sock',
    connections: integer(limits.connections, 'connections', 1, 96),
    bufferKiB: integer(limits.bufferKiB, 'bufferKiB', 1, 64)
  } : undefined;
  check(replicas <= (entry.maxReplicas ?? 1), 'replicas');
  const refs = record(m.bindings, 'bindings', entry.bindings);
  const bindings = Object.fromEntries(entry.bindings.map(k => [k, id(refs[k], 'bindings.' + k)]));
  let options;
  try { options = entry.parse(record(m.options, 'options'), hosts, mount); }
  catch (error) { throw error instanceof OptionError ? error : Error('invalid options'); }
  const ownDomainBase = open && use === 'pages'
    ? (options as { PAGES_PUBLIC_BASE?: string }).PAGES_PUBLIC_BASE?.replace(/^preprod\./, '') : undefined;
  return {
    id: id(m.id, 'id'), use, mode: m.mode, port: integer(m.port, 'port', 1024, 65535), hosts, refusedDomains, ownDomainBase, mount,
    relay, requests: requests(m, budget), limits: { ...budget, oldMi }, options, bindings, entry
  };
}
export type Slot = ReturnType<typeof parseSlot>;
export type Config = ReturnType<typeof parseConfig>;
export function parseConfig(text: string, catalog = registry) {
  const data = record(decode(text), 'config', ['version', 'instance', 'replicas', 'host', 'modules', 'migrations']);
  check(data.version === 1, 'version');
  const instance = id(data.instance, 'instance');
  const replicas = integer(data.replicas, 'replicas');
  const h = optionalRequests(data.host, 'host', ['health', 'cpuMilli', 'memoryMi']);
  const host = { ...resources(h), requests: requests(h, resources(h)), health: integer(h.health, 'health', 1024, 65535) };
  const modules: Slot[] = [];
  let signInSeen = false;
  for (const value of list(data.modules, 'modules')) {
    const m = record(value, 'modules');
    if (m.use === 'sign-in') {
      if (m.enabled !== false) throw Error('use sign-in not available yet');
      record(m, 'sign-in', ['use', 'enabled']);
      check(!signInSeen, 'duplicate sign-in');
      signInSeen = true;
    } else modules.push(parseSlot(m, catalog, replicas));
  }
  check(modules.length, 'modules');
  const ids = new Set<string>();
  const required = new Set<string>();
  const claims = new Map<string, Slot[]>();
  for (const m of modules) {
    check(!ids.has(m.id), 'id');
    ids.add(m.id);
    check(m.port !== host.health, 'port');
    if (m.entry.migration) required.add(m.id);
    for (const name of m.hosts) {
      for (const key of claims.keys()) check(key === name || !overlaps(key, name), 'hosts');
      const group = claims.get(name) ?? [];
      check(name !== anyDomain || !group.length, 'hosts');
      for (const s of group) {
        check(s.port === m.port && s !== m, 'hosts');
        const a = s.mount + '/', b = m.mount + '/';
        check(s.mount !== '/' && m.mount !== '/' && !a.startsWith(b) && !b.startsWith(a), 'mount');
        check(s.entry.namespace !== m.entry.namespace, 'namespace');
      }
      group.push(m);
      claims.set(name, group);
    }
  }
  const open = claims.get(anyDomain)?.[0];
  if (open) for (const pattern of claims.keys()) {
    const name = pattern.replace('{uuid}', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    // Only a fixed suffix can reserve every possible host of a UUID pattern.
    const refusedDomains = pattern.includes('{uuid}')
      ? open.refusedDomains.filter(domain => pattern.endsWith('.' + domain)) : open.refusedDomains;
    check(!isOwnDomain(name, { ...open, refusedDomains }), 'refusedDomains');
  }
  const migrations = list(data.migrations, 'migrations').map(item => {
    const m = record(item, 'migrations', ['id', 'target']);
    const key = id(m.id, 'migrations.id');
    check(required.delete(key), 'migrations.id');
    return { id: key, target: id(m.target, 'migrations.target') };
  });
  check(!required.size, 'migrations');
  const hash = createHash('sha256').update(text).digest('hex');
  return { version: data.version, instance, replicas, host, modules, migrations, claims, hash };
}
