import { isAbsolute } from 'node:path';

export const gamesVariables = [
  'GAMES_PUBLIC_ORIGIN', 'GAMES_OIDC_ISSUER', 'GAMES_OIDC_CLIENT_ID', 'GAMES_OIDC_CLIENT_SECRET',
  'GAMES_SESSION_KEY', 'GAMES_MESH_ID', 'GAMES_TENANT_ID', 'GAMES_DATABASE_URL', 'GAMES_CATALOG_PATH',
  'GAMES_S3_ENDPOINT', 'GAMES_S3_REGION', 'GAMES_S3_BUCKET', 'GAMES_S3_ACCESS_KEY_ID',
  'GAMES_S3_SECRET_ACCESS_KEY', 'GAMES_MODERATOR_SUBJECTS',
] as const;

export function gamesSettings(env: NodeJS.ProcessEnv) {
  const required = (key: string) => {
    const value = env[key];
    if (!value || value.trim() !== value) throw new Error(`Missing or invalid ${key}`);
    return value;
  };
  const https = (key: string) => {
    const value = required(key);
    const url = new URL(value);
    if (url.protocol !== 'https:' || value !== url.origin) throw new Error(`Invalid ${key}`);
    return value;
  };
  const encoded = required('GAMES_SESSION_KEY');
  const sessionKey = Buffer.from(encoded, 'base64url');
  if (sessionKey.length !== 32 || sessionKey.toString('base64url') !== encoded) throw new Error('Invalid GAMES_SESSION_KEY');
  const catalogPath = required('GAMES_CATALOG_PATH');
  if (!isAbsolute(catalogPath)) throw new Error('Invalid GAMES_CATALOG_PATH');
  const dsn = required('GAMES_DATABASE_URL');
  const db = new URL(dsn);
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || db.username !== 'games_runtime' ||
      !db.password || !db.hostname || db.pathname !== '/remote') throw new Error('Invalid GAMES_DATABASE_URL');
  const port = Number(env.GAMES_PORT ?? 8082);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid GAMES_PORT');
  const publicOrigin = https('GAMES_PUBLIC_ORIGIN');
  return {
    publicOrigin, catalogPath, dsn, port,
    moderators: new Set((env.GAMES_MODERATOR_SUBJECTS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean)),
    login: {
      publicOrigin, sessionKey, issuer: https('GAMES_OIDC_ISSUER'), clientId: required('GAMES_OIDC_CLIENT_ID'),
      clientSecret: required('GAMES_OIDC_CLIENT_SECRET'), meshId: required('GAMES_MESH_ID'),
      tenantId: required('GAMES_TENANT_ID'),
    },
    bucket: required('GAMES_S3_BUCKET'),
    s3: {
      endpoint: https('GAMES_S3_ENDPOINT'), region: required('GAMES_S3_REGION'), forcePathStyle: true,
      credentials: {
        accessKeyId: required('GAMES_S3_ACCESS_KEY_ID'), secretAccessKey: required('GAMES_S3_SECRET_ACCESS_KEY'),
      },
    },
  };
}
