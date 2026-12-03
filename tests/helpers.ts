import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { defaultConnectors } from '../src/connectors/index.js';
import { migrate } from '../src/db/migrate.js';
import { Engine } from '../src/engine/engine.js';
import { Vault } from '../src/engine/vault.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://moteur:moteur@localhost:5432/moteur_test';
export const MASTER_KEY = 'a'.repeat(64);

/** Base de test vidée puis migrée. */
export async function freshDatabase(): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: TEST_DB, max: 20 });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  return pool;
}

export function makeEngine(pool: pg.Pool, workerId?: string): { engine: Engine; vault: Vault } {
  const vault = new Vault(pool, MASTER_KEY);
  const engine = new Engine(pool, {
    connectors: defaultConnectors(),
    vault,
    workerId,
    pollMs: 20,
    logger: { info() {}, warn() {}, error: console.error },
  });
  return { engine, vault };
}

export function loadExample(name: string): Record<string, any> {
  return JSON.parse(readFileSync(new URL(`../examples/${name}.json`, import.meta.url), 'utf8'));
}

export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: any;
}

/** Faux système tiers : enregistre les appels et répond selon `respond`. */
export async function mockServer(
  respond: (req: Received, callNumber: number) => { status: number; body?: unknown } = () => ({ status: 200, body: { ok: true } }),
) {
  const calls: Received[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const received: Received = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      calls.push(received);
      const { status, body } = respond(received, calls.length);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
