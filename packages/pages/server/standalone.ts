import { createServer } from 'node:http';
import { createPagesService, type PagesDependencies } from './app.ts';
import { parsePagesOptions } from './options.ts';
import { stopOnClose } from './body-admission.ts';
import { artifactStorageEnv } from './v1/artifacts.ts';

const secretNames = [
  'SESSION_ENCRYPTION_KEY', 'PREVIOUS_SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS',
  'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET',
  'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY', 'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY',
  ...Object.values(artifactStorageEnv),
  'DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL', 'COMMENTS_CURSOR_KEY',
];

export type StandaloneOptions = PagesDependencies & { env?: Record<string, string | undefined> };

export function createPagesServer({ env = process.env, ...dependencies }: StandaloneOptions = {}) {
  try {
    const service = createPagesService(parsePagesOptions(env), dependencies);
    const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, service.handler);
    stopOnClose(server, { stop: service.stopAdmission });
    server.once('close', () => {
      void service.close().catch(() => console.error('Pages shutdown failed'));
    });
    return server;
  } finally {
    for (const name of secretNames) delete env[name];
  }
}
