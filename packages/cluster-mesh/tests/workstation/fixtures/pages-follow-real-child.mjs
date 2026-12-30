import { generateKeyPairSync } from 'node:crypto';
import './pages-follow-sources.mjs';

const [mode, origin, ...rest] = process.argv.slice(2);
const ARTIFACT = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const INSTANCE = 'claude:pages-fixture:0123456789ab';

if (mode === 'ask') {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { askFollow } = await import('../../../src/workstation/pages-follow/question.ts');
  const answer = await askFollow({
    origin, artifactId: ARTIFACT, instance: INSTANCE,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    stored: 0, timeoutMs: Number(rest[0])
  });
  process.stdout.write(`ANSWER ${JSON.stringify(answer)}\n`);
} else {
  const [root, instance, once] = rest;
  const { runLocalCli } = await import('../../../src/workstation/local/cli.ts');
  const argv = ['pages', 'follow', '--site', origin, '--page', ARTIFACT, '--as', instance, '--root', root];
  if (once === '1') argv.push('--once');
  process.exitCode = await runLocalCli(argv);
}
