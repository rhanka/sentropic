import { createPagesServer } from '../../server/app.ts';

try {
  const server = createPagesServer().listen(8080, '0.0.0.0');
  process.once('SIGTERM', () => server.close());
} catch {
  // Startup errors can carry env values from client constructors.
  console.error('Pages could not start with the supplied configuration');
  process.exitCode = 1;
}
