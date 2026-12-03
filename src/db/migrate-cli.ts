import { loadConfig } from '../config.js';
import { createPool } from './pool.js';
import { migrate } from './migrate.js';
import { ensureDatabase } from './ensure-database.js';

const config = loadConfig();
const pool = createPool(await ensureDatabase(config.databaseUrl, config.databaseName));
migrate(pool)
  .then((applied) => {
    console.log(applied.length ? `Migrations appliquées : ${applied.join(', ')}` : 'Base déjà à jour');
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
