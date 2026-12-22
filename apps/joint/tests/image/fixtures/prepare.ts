// Prepares an empty Pages database, then prints the environment of the pod.
import { randomBytes } from 'node:crypto';
import { fromPages, ports } from './stack.ts';

const { importEmptyPreprod } = await import(fromPages.resolve('/srv/pages/tests/fixtures/v0/empty-import.ts'));
const pg = fromPages('pg') as { Pool: new (options: object) => { end(): Promise<void> } };
const database = process.env.DATABASE_URL!;
const pool = new pg.Pool({ connectionString: database });
const approval = await importEmptyPreprod(pool);
await pool.end();

const key = () => randomBytes(32).toString('hex');
const environment = {
  JOINT_FUNCTIONS: process.env.JOINT_FUNCTIONS!,
  PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', PAGES_RAW_BASE: 'preprod.pages.sent-tech.ca',
  OIDC_ISSUER: `http://127.0.0.1:${ports.issuer}`, OIDC_CLIENT_ID: 'pages', SESSION_TTL_HOURS: '168',
  PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: database, ...approval,
  SESSION_ENCRYPTION_KEY: key(), READER_TICKET_HMAC_KEY: key(), COMMENTS_CURSOR_KEY: key(),
  PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${ports.storage}`, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
  PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: key(),
  PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: key(),
  // The traffic suite publishes far more than one person may in an hour.
  PAGES_MAX_PAGES_PER_USER: '1000000', PAGES_UPLOAD_ATTEMPTS_PER_HOUR: '1000000',
};
process.stdout.write(Object.entries(environment).map(([name, value]) => `${name}=${value}\n`).join(''));
