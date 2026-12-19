import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { pool } from '../../src/db/client';
import { H2A_CLI_PRESET } from '../../src/scripts/oauth-register-client';

it('upgrades each known audience set without expanding subjects or crossing tiers', async () => {
  const migration = await readFile(new URL('../../drizzle/control/0025_product_cli_resources.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TEMP TABLE cli_fixture (client_id text, resource_indicators text[],
      allowed_scopes text[], allowed_user_ids text[]) ON COMMIT DROP`);
    for (const tier of ['preprod.', '']) {
      const api = `https://${tier}sentropic.sent-tech.ca/api/v1`;
      const pages = `https://${tier}pages.sent-tech.ca/api/v1/mcp/apps/pages`;
      const existing = tier ? api + '/mcp' : pages;
      await client.query(`INSERT INTO cli_fixture VALUES
        ('h2a-cli', ARRAY[$1::text], '{}', '{alice}'), ('h2a-cli', ARRAY[$1::text], '{}', '{}'),
        ('h2a-cli', '{https://other.example}', '{}', '{alice}'), ('other', ARRAY[$1::text], '{}', '{alice}')`,
      [existing]);
      const upgrade = migration.replace('public.oauth_clients', 'cli_fixture');
      expect((await client.query(upgrade)).rowCount).toBe(1);
      const { rows } = await client.query('SELECT * FROM cli_fixture WHERE cardinality(allowed_scopes) > 0');
      expect(rows).toEqual([{ client_id: 'h2a-cli', allowed_user_ids: ['alice'],
        allowed_scopes: H2A_CLI_PRESET.OAUTH_CLIENT_SCOPES!.split(','),
        resource_indicators: tier ? [api, api + '/mcp', pages] : [pages, api, api + '/mcp'] }]);
      await client.query('DELETE FROM cli_fixture');
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
