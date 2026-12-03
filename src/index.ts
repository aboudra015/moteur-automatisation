import { buildServer } from './api/server.js';
import { loadConfig } from './config.js';
import { defaultConnectors } from './connectors/index.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { ensureDatabase } from './db/ensure-database.js';
import { Engine } from './engine/engine.js';
import { Vault } from './engine/vault.js';
import { DesignService } from './designer/designs.js';
import { providerFromEnv } from './designer/llm.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const databaseUrl = await ensureDatabase(config.databaseUrl, config.databaseName);
  const pool = createPool(databaseUrl, config.workerConcurrency + 10);
  const applied = await migrate(pool);
  if (applied.length) console.info(`[moteur] migrations appliquées : ${applied.join(', ')}`);

  if (!config.apiKey) console.warn('[moteur] API_KEY absente : l\'API est ouverte. À réserver au développement.');
  if (!config.masterKey) console.warn('[moteur] MASTER_KEY absente : le coffre des identifiants est désactivé.');

  const connectors = defaultConnectors();
  const vault = config.masterKey ? new Vault(pool, config.masterKey) : undefined;
  const engine = new Engine(pool, { connectors, vault });
  const provider = providerFromEnv();
  if (provider) console.info(`[moteur] conception assistée : ${provider.name} (${provider.model})`);
  else console.warn('[moteur] AI_PROVIDER absent : l\'outil de conception assistée est désactivé.');
  const designs = new DesignService(pool, engine, connectors, provider);
  const app = buildServer({ engine, connectors, vault, designs, apiKey: config.apiKey, logger: true });

  engine.startWorkers(config.workerConcurrency);
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const shutdown = async (signal: string) => {
    console.info(`[moteur] arrêt (${signal})`);
    await app.close();
    await engine.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
