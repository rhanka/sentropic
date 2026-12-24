// The workspace lane supplies esbuild for the independent writer process.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { readShareAllowlist } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { resolveShareRevocationSignalPath } from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { shared, until } from '../workstation/conversation/broker.js';
import { temporaryFolder } from '../workstation/conversation/fixtures.js';

it('signals closure and withholds the encoded prompt after revoke-all times out in another process', async () => {
  const writer = join(temporaryFolder(), 'revoke.mjs');
  const source = new URL('../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.ts', import.meta.url);
  await build({
    entryPoints: [fileURLToPath(source)], bundle: true, format: 'esm', platform: 'node', outfile: writer,
  });
  const { broker, where, root, watch, client } = await shared(true);
  let receipt: ReturnType<typeof spawnSync> | undefined;
  broker.beforeSend = record => {
    if (record.t !== 'sx.event' || record.cliSeq !== 2 || receipt) return;
    // Keep the real encoder on the stack until the writer returns without our confirmation.
    receipt = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const [writer, root, configDir] = process.argv.slice(1);
      const { revokeSessionShare } = await import(writer);
      console.log(JSON.stringify(await revokeSessionShare({ root, configDir, all: true })));
    `, writer, root, where.configDir], { env: where.env });
  };
  watch();
  await until(() => receipt !== undefined);
  expect(receipt!.status, String(receipt!.stderr)).toBe(0);
  expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
  expect(broker.of('sx.event').map(event => event.cliSeq)).toEqual([1]);
  broker.say({ t: 'ping', ch: 0, at: 123 });
  expect(broker.of('pong')).toHaveLength(1);
  expect(broker.heard.map(({ record }) => record.s)).toEqual(broker.heard.map((_, i) => i + 1));
  expect(client.getState()).toBe('ready');
  expect(JSON.parse(String(receipt!.stdout))).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
  expect(JSON.parse(readFileSync(resolveShareRevocationSignalPath({ root }), 'utf8')))
    .toMatchObject({ t: 'revoke', sys: 'sig', all: true });
});
