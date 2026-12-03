import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureDatabase } from '../src/db/ensure-database.js';
import { TEST_DB } from './helpers.js';

const NAME = 'moteur_test_bootstrap';

afterAll(async () => {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${NAME}`);
  await c.end();
});

describe('base propre sur une instance partagée', () => {
  it('crée la base au premier démarrage puis la réutilise', async () => {
    const url = await ensureDatabase(TEST_DB, NAME);
    expect(new URL(url).pathname).toBe(`/${NAME}`);
    expect(await ensureDatabase(TEST_DB, NAME)).toBe(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    expect((await c.query('SELECT current_database() AS db')).rows[0].db).toBe(NAME);
    await c.end();
  });

  it('refuse un nom dangereux', async () => {
    await expect(ensureDatabase(TEST_DB, 'x"; DROP DATABASE y; --')).rejects.toThrow(/DATABASE_NAME/);
  });
});
