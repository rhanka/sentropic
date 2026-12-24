import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { readRemoteControlKillFlag, runRemoteControlVerb } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { clearShareOptIn, readShareAllowlist } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { resolveShareRevocationSignalPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { disableRemoteControlServing } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { setSessionExcluded } from '../../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { wireInstanceId } from '../../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { shared, until } from './broker.js';
import { temporaryFolder, user } from './fixtures.js';
import { host, piece } from './plugin-host.js';
import { wait } from './reader.js';

describe('withdrawal between the last asynchronous check and socket handoff', () => {
  it('fences the plugin delta at the real encoder and removes the request on withdrawal', async () => {
    const { broker, claude, watch, sid, where } = await shared(true);
    const root = join(claude.env.HOME, '.config');
    expect(existsSync(join(root, 'sentropic', 'live-text'))).toBe(false);
    claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
    watch();
    await until(() => broker.of('sx.event').length === 5);
    const plugin = host(-1, false, root);
    expect(existsSync(plugin.file('want'))).toBe(true);
    let revoked = false;
    broker.beforeSend = record => {
      if (record.t === 'sx.event' && record.payload.data.delta === 'PRIVATE ') {
        revoked = clearShareOptIn(sid, where).ok;
      }
    };
    await plugin.advance(500);
    await plugin.run([piece('PRIVATE tail')]);
    expect(plugin.calls).toContain('rename');
    await until(() => revoked && readdirSync(plugin.dir).length === 0);
    expect(broker.of('sx.event').map(event => event.cliSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(JSON.stringify(broker.heard.map(({ record }) => record))).not.toContain('PRIVATE');
  });

  it('signals closure and withholds the encoded prompt after revoke-all times out in another process', async () => {
    const writer = join(temporaryFolder(), 'revoke.mjs');
    const source = new URL('../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.ts', import.meta.url);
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

  it.each([['revoked', 'revoked'], ['kill', 'killed'], ['bye', 'stopped']])(
    'honors a site %s while a record is being encoded', async (t, expected) => {
      const { broker, client, watch, where, root } = await shared(true);
      broker.beforeSend = record => {
        if (record.t === 'sx.event' && record.cliSeq === 2) broker.say({ t, ch: 0 });
      };
      watch();
      await until(() => client.getState() === expected);
      expect(broker.of('sx.event').map(record => record.cliSeq)).toEqual([1]);
      if (t === 'kill') {
        expect(readRemoteControlKillFlag(root).kill).toBe(true);
        expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
        expect(broker.of('bye')).toEqual([]); // The encoder still holds the cancelled pin.
      }
    });

  it('withholds both events and summaries after the session instance is revoked', async () => {
    const { broker, client, watch, catalogue, presences, claude } = await shared(true);
    const instance = 'synthetic';
    presences.push({ instance, sessionId: 'main', state: 'running', heartbeatAt: new Date().toISOString(),
      launchContext: { nativePty: { session: 'demo' } } });
    const instanceId = wireInstanceId(instance);
    await until(() => catalogue.getProjection()?.rows[0]?.instanceId === instanceId);
    watch();
    await until(() => broker.of('sx.event').length === 4);
    broker.say({ t: 'instance.revoked', instanceId, stateRevision: 1, ch: 0,
      revokedBy: 'user', revokedAt: new Date().toISOString() });
    presences.length = 0;
    await until(() => catalogue.getProjection()?.rows[0]?.instanceId === undefined);
    claude.append(user('q2', 'AFTER_REVOCATION'));
    await wait(100);
    expect(client.getState()).toBe('ready');
    expect(JSON.stringify(broker.heard.map(({ record }) => record))).not.toContain('AFTER_REVOCATION');
  });

  it.each(['off', 'down', 'revoke', 'kill', 'exclude', 'latch'])('drops the encoded event on %s', async verb => {
    const { broker, where, root, sid, watch } = await shared(true);
    const options = { ...where, root, confirm: verb, isInteractive: true };
    let outcome: boolean | string | undefined;
    broker.beforeSend = record => {
      if (record.t !== 'sx.event' || record.cliSeq !== 2) return;
      broker.beforeSend = undefined;
      if (verb === 'off') outcome = clearShareOptIn(sid, options).ok;
      else if (verb === 'exclude') outcome = setSessionExcluded(sid, options).ok;
      else if (verb === 'latch') outcome = !disableRemoteControlServing(root).serving;
      else {
        const result = runRemoteControlVerb(verb, options);
        outcome = result.ok || result.reason;
      }
    };
    watch();
    await until(() => outcome !== undefined);
    expect(outcome).toBe(verb === 'kill' ? 'deny-unconfirmed' : true);
    await wait(30);
    expect(broker.of('sx.event').map(record => record.cliSeq)).toEqual([1]);
    expect(broker.heard.map(({ record }) => record.s)).toEqual(broker.heard.map((_, i) => i + 1));
    if (verb === 'kill') expect(runRemoteControlVerb(verb, options).ok).toBe(true);
  });

  it.each(['x-sx-summary', 'x-sx-page'])('also fences %s', async type => {
    const { broker, where, sid, watch, claude } = await shared(true);
    await until(() => broker.of('x-sx-summary').length === 1);
    const before = broker.of(type).length;
    let accepted = false;
    broker.beforeSend = record => {
      if (record.t === type) accepted = clearShareOptIn(sid, where).ok;
    };
    if (type === 'x-sx-summary') claude.append(user('q2', 'PRIVATE'));
    else {
      watch();
      await until(() => broker.of('sx.event').length === 4);
      broker.say({ t: 'x-sx-history', ch: 2, sid, producer: broker.of('sx.event')[0]!.producer,
        requestId: 'older', before: null });
    }
    await until(() => accepted);
    expect(broker.of(type)).toHaveLength(before);
  });
});
