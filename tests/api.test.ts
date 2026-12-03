import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { defaultConnectors } from '../src/connectors/index.js';
import { freshDatabase, makeEngine } from './helpers.js';

let pool: pg.Pool;
let app: FastifyInstance;
const headers = { 'x-api-key': 'cle-test', 'x-actor': 'awa.traore' };

const demande = {
  key: 'demande-conge',
  name: 'Demande de congé',
  triggers: [{ type: 'manual' }],
  start: 'validation',
  steps: {
    validation: {
      type: 'human',
      title: 'Congé de {{ input.agent }}',
      assignee: 'rh',
      form: [{ name: 'jours', label: 'Jours accordés', type: 'number', required: true }],
      outcomes: { accorder: 'fin', refuser: 'fin' },
    },
    fin: { type: 'end' },
  },
};

beforeAll(async () => {
  pool = await freshDatabase();
  const { engine, vault } = makeEngine(pool);
  app = buildServer({ engine, vault, connectors: defaultConnectors(), apiKey: 'cle-test' });
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('API', () => {
  it('exige la clé d\'API sauf pour /health', async () => {
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/processes' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/processes', headers: { 'x-api-key': 'mauvaise' } })).statusCode).toBe(401);
  });

  it('sert la console sans clé, avec une politique de sécurité stricte', async () => {
    for (const url of ['/', '/console/app.js', '/console/app.css']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
    expect((await app.inject({ url: '/' })).body).toContain('/console/app.js');
    expect((await app.inject({ url: '/console/autre.js' })).statusCode).toBe(401);
  });

  it('refuse une définition invalide avec la liste des problèmes', async () => {
    const res = await app.inject({ method: 'POST', url: '/processes', headers, payload: { key: 'x', name: 'x', start: 'a', steps: {} } });
    expect(res.statusCode).toBe(400);
    expect(res.json().problems.join(' ')).toContain('« a »');
  });

  it('déploie, démarre, liste les tâches et les termine', async () => {
    const dep = await app.inject({ method: 'POST', url: '/processes', headers, payload: demande });
    expect(dep.statusCode).toBe(201);
    expect(dep.json().version).toBe(1);

    const started = await app.inject({ method: 'POST', url: '/processes/demande-conge/start', headers, payload: { agent: 'Moussa' } });
    expect(started.statusCode).toBe(201);
    const instanceId = started.json().id;

    const { engine } = makeEngine(pool);
    await engine.runUntilIdle();

    const tasks = (await app.inject({ url: '/tasks?assignee=rh', headers })).json();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe('Congé de Moussa');

    const bad = await app.inject({ method: 'POST', url: `/tasks/${tasks[0].id}/complete`, headers, payload: { outcome: 'accorder', data: { jours: 'dix' } } });
    expect(bad.statusCode).toBe(400);

    const ok = await app.inject({ method: 'POST', url: `/tasks/${tasks[0].id}/complete`, headers, payload: { outcome: 'accorder', data: { jours: 10 } } });
    expect(ok.statusCode).toBe(200);
    await engine.runUntilIdle();

    const inst = (await app.inject({ url: `/instances/${instanceId}`, headers })).json();
    expect(inst.status).toBe('completed');
    expect(inst.audit.find((a: any) => a.event === 'task.completed').actor).toBe('awa.traore');
  });

  it('refuse le webhook si le processus ne le déclare pas', async () => {
    const res = await app.inject({ method: 'POST', url: '/webhooks/demande-conge', headers, payload: {} });
    expect(res.statusCode).toBe(403);
  });

  it('enregistre un identifiant sans jamais le renvoyer', async () => {
    const put = await app.inject({ method: 'PUT', url: '/credentials/sib-api', headers, payload: { type: 'bearer', data: { token: 'secret' } } });
    expect(put.statusCode).toBe(204);
    const list = await app.inject({ url: '/credentials', headers });
    expect(list.body).not.toContain('secret');
    expect(list.json()[0].name).toBe('sib-api');
  });

  it('renvoie 404 pour un processus inconnu', async () => {
    const res = await app.inject({ method: 'POST', url: '/processes/inconnu/start', headers, payload: {} });
    expect(res.statusCode).toBe(404);
  });
});
