/** Workstation clients by configuration: the rows written at start, on PostgreSQL. */
import { eq, inArray, like, or } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { db, pool } from '../../../src/db/client';
import { oauthClients } from '../../../src/db/schema';
import {
  disabledWorkstationClientValues, startWorkstationClients, workstationClientValues,
} from '../../../src/services/auth/oauth-workstation-clients';

const first = { clientId: 'remote-workstation-sync', resource: 'https://remote.example.test/enrolment/v1' };
const second = { clientId: 'remote-workstation-other', resource: 'https://other.example.test/enrolment/v1' };
const ids = [first.clientId, second.clientId];
const start = (...clients: object[]) => startWorkstationClients(JSON.stringify(clients));
const startUnset = () => startWorkstationClients(undefined);
/** `xmin` changes with every write of a row, even one that stores the same values. */
const table = async () => (await pool.query('SELECT xmin::text AS version, * FROM oauth_clients ORDER BY client_id')).rows;
const row = async (clientId: string) => (await db.select().from(oauthClients)
  .where(inArray(oauthClients.clientId, [clientId])))[0];
const clean = () => db.delete(oauthClients)
  .where(or(like(oauthClients.id, 'config:%'), inArray(oauthClients.clientId, ids)));

describe('workstation clients at start', () => {
  beforeEach(clean);
  afterEach(clean);

  it('leaves the table as it is without the variable', async () => {
    const before = await table();
    await startUnset();
    expect(await table()).toEqual(before);
  });

  it('writes the row at the first start and nothing at the second', async () => {
    await start(first);
    expect(await row(first.clientId)).toMatchObject({ id: `config:${first.clientId}`, ...workstationClientValues(first) });
    const before = await table();
    await start(first);
    expect(await table()).toEqual(before);
  });

  it('restores a column changed by hand on a row it owns', async () => {
    await start(first);
    await db.update(oauthClients).set({ clientMetadataDocumentDigest: 'by-hand', refreshMaxSessionAgeSeconds: 28_800 })
      .where(eq(oauthClients.clientId, first.clientId));
    await start(first);
    expect(await row(first.clientId)).toMatchObject(workstationClientValues(first));
  });

  it('leaves a row whose id does not name its client, and names the clash of an id it needs', async () => {
    await db.insert(oauthClients).values({ id: `config:${first.clientId}`, ...workstationClientValues(second) });
    const before = await table();
    await startUnset();
    await start();
    expect(await table()).toEqual(before);
    await expect(start(first)).rejects.toThrow(`row config:${first.clientId} is already registered`);
    expect(await table()).toEqual(before);
  });

  it('updates the row it owns when the resource changes', async () => {
    await start(first, second);
    const untouched = (await table()).find((item) => item.client_id === second.clientId);
    await start({ ...first, resource: second.resource }, second);
    expect(await row(first.clientId)).toMatchObject({ id: `config:${first.clientId}`, resourceIndicators: [second.resource] });
    expect((await table()).find((item) => item.client_id === second.clientId)).toEqual(untouched);
  });

  it('refuses a client registered by hand and writes none of the other entries', async () => {
    await db.insert(oauthClients).values({ id: 'by-hand', ...workstationClientValues(second) });
    const before = await table();
    await expect(start(first, second)).rejects.toThrow(second.clientId);
    expect(await table()).toEqual(before);
  });

  it('disables a removed entry, with and without the variable, and enables it again', async () => {
    const disabled = disabledWorkstationClientValues(workstationClientValues(first));
    await start(first, second);
    await start(second);
    expect(await row(first.clientId)).toMatchObject({ id: `config:${first.clientId}`, ...disabled });
    expect(await row(second.clientId)).toMatchObject(workstationClientValues(second));
    await start(first, second);
    expect(await row(first.clientId)).toMatchObject(workstationClientValues(first));
    await startUnset();
    expect(await row(first.clientId)).toMatchObject(disabled);
    const before = await table();
    await startUnset();
    expect(await table()).toEqual(before);
  });

  it('starts two replicas together with one row', async () => {
    await Promise.all([start(first), start(first)]);
    expect((await table()).filter((item) => item.client_id === first.clientId)).toHaveLength(1);
    await Promise.all([start(), start()]);
    expect((await row(first.clientId))?.allowedScopes).toEqual(['disabled']);
  });
});
