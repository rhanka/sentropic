import { workstationClientId } from '../../../packages/remote/src/config/startup.ts';
import { OptionError, readBindings, strings } from '../bindings.ts';
import type { Slot } from '../config.ts';
import type { Entry } from '../registry.ts';

export const files = {
  node: ['REMOTE_PINNED_NODE_PUBLIC_KEY'],
  session: ['REMOTE_SESSION_KEY'],
  refresh: ['REMOTE_REFRESH_NONCE_KEY'],
  oidc: ['REMOTE_OIDC_CLIENT_SECRET'],
  database: ['REMOTE_DB_URL'],
  audit: ['REMOTE_AUDIT_DB_URL']
};

export function remoteSettings(slot: Slot) {
  const env: Record<string, string> = { ...slot.options as Record<string, string> };
  for (const [key, names] of Object.entries(files)) {
    for (const name of names) env[name + '_REF'] = slot.bindings[key];
  }
  return env;
}

export const remote: Entry = {
  namespace: '/apps', contract: 1, bindings: Object.keys(files), migration: true,
  parse(input, hosts, mount) {
    const workstation = input.REMOTE_WORKSTATION_CLIENT_ID;
    if (workstation !== undefined && (typeof workstation !== 'string' || !workstationClientId.test(workstation) ||
      workstation === input.REMOTE_OIDC_CLIENT_ID)) throw new OptionError('REMOTE_WORKSTATION_CLIENT_ID');
    const env = strings(input, ['REMOTE_CLUSTER_PROFILE', 'REMOTE_MESH_ID', 'REMOTE_TENANT_ID',
      'REMOTE_OWNER_USER_ID', 'REMOTE_AUTH_ALLOWED_USER_IDS', 'REMOTE_PINNED_NODE_ID',
      'REMOTE_UTC_ERROR_BOUND_MS', 'REMOTE_OIDC_ISSUER', 'REMOTE_OIDC_CLIENT_ID'],
      ['REMOTE_MAX_ENROLMENT_AGE_DAYS', 'REMOTE_ENROLMENT_USAGES_ENABLED', 'REMOTE_MAX_STEP_UP_PROOF_AGE',
        'REMOTE_TRUNK_LINK_QUERY', 'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS', 'REMOTE_V1_EXPIRES_AT',
        'REMOTE_WORKSTATION_CLIENT_ID']);
    if (mount !== '/' || hosts.length !== 1 || hosts[0].includes('{') ||
      env.REMOTE_AUTH_ALLOWED_USER_IDS !== env.REMOTE_OWNER_USER_ID) throw Error();
    const origin = 'https://' + hosts[0];
    return { ...env, REMOTE_PUBLIC_ORIGIN: origin, REMOTE_OIDC_REDIRECT_URI: origin + '/auth/callback',
      REMOTE_AUDIT_BACKEND: 'postgres' };
  },
  async load() {
    const { parseRemoteOptions, createRemoteModule } = await import('../../../packages/remote/src/main.ts');
    return async ({ runtime, slot, root, assets, onSuperseded }) => {
      const values = await readBindings(slot, files, root);
      const env = remoteSettings(slot);
      env.REMOTE_PUBLIC_PORT = String(slot.port);
      if (assets) env.REMOTE_UI_DIST_DIR = assets + '/ui';
      const readCredential = (path: string) => {
        const value = values.get(path.slice(path.lastIndexOf('/') + 1));
        if (value === undefined) throw Error('missing credential');
        return value;
      };
      const options = parseRemoteOptions(env, { readCredential });
      return createRemoteModule(options, { runtime, readCredential, log() {}, onSuperseded });
    };
  }
};
