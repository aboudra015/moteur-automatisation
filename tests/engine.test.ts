import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Engine } from '../src/engine/engine.js';
import type { Vault } from '../src/engine/vault.js';
import { freshDatabase, loadExample, makeEngine, mockServer, sleep } from './helpers.js';

let pool: pg.Pool;
let engine: Engine;
let vault: Vault;
let sib: Awaited<ReturnType<typeof mockServer>>;
let sibResponder: (n: number) => { status: number; body?: unknown } = () => ({ status: 201, body: { id: 'CR-1' } });
let keyCounter = 0;

/** Exemple de crédit, branché sur le faux SIB ; le courriel est remplacé par un log. */
function creditDefinition(overrides: (d: any) => void = () => {}) {
  const d = loadExample('validation-credit');
  d.key = `credit-${++keyCounter}`;
  d.steps.enregistrer.config.url = `${sib.url}/api/credits`;
  d.steps.enregistrer.retry = { max: 2, backoffSeconds: 0 };
  d.steps['notifier-rejet'] = {
    type: 'action',
    connector: 'log',
    config: { message: 'Rejet notifié à {{ input.emailClient }}' },
    next: 'fin-rejete',
  };
  overrides(d);
  return d;
}

async function tasksFor(instanceId: string) {
  return (await engine.listTasks({ instanceId })) as any[];
}

beforeAll(async () => {
  pool = await freshDatabase();
  ({ engine, vault } = makeEngine(pool, 'worker-test'));
  sib = await mockServer((_req, n) => sibResponder(n));
  await vault.put('sib-api', 'bearer', { token: 'jeton-secret' });
});

afterAll(async () => {
  await sib.close();
  await pool.end();
});

beforeEach(() => {
  sib.calls.length = 0;
  sibResponder = () => ({ status: 201, body: { id: 'CR-1' } });
});

describe('processus de validation de crédit', () => {
  it("petit montant : tâche analyste, approbation, enregistrement dans le SIB avec l'identifiant", async () => {
    const { key } = await engine.deploy(creditDefinition(), 'test');
    const inst = await engine.start(key, { client: 'Awa Traoré', montant: 1_500_000 }, 'guichet');
    await engine.runUntilIdle();

    const [task] = await tasksFor(inst.id);
    expect(task.assignee).toBe('analyste-credit');
    expect(task.outcomes).toEqual(['approuver', 'rejeter']);
    expect(task.title).toBe('Valider le crédit de Awa Traoré (1500000 FCFA)');
    expect((await engine.getInstance(inst.id)).status).toBe('waiting');

    await engine.completeTask(task.id, 'approuver', { commentaire: 'Dossier complet' }, 'analyste.diallo');
    await engine.runUntilIdle();

    const done = await engine.getInstance(inst.id);
    expect(done.status).toBe('completed');
    expect(done.vars.result).toBe('approuve');
    expect(done.vars.enregistrementSib).toEqual({ status: 201, body: { id: 'CR-1' } });

    expect(sib.calls).toHaveLength(1);
    const call = sib.calls[0];
    expect(call.headers.authorization).toBe('Bearer jeton-secret');
    expect(call.headers['idempotency-key']).toMatch(new RegExp(`^${inst.id}:\\d+$`));
    expect(call.body).toEqual({ client: 'Awa Traoré', montant: 1_500_000, decision: 'approuve', reference: inst.id });

    const events = (done.audit as any[]).map((a) => a.event);
    expect(events).toContain('task.completed');
    expect(events.at(-1)).toBe('instance.completed');
    expect((done.audit as any[]).find((a) => a.event === 'task.completed').actor).toBe('analyste.diallo');
  });

  it('gros montant : directeur, motif obligatoire, rejet', async () => {
    const { key } = await engine.deploy(creditDefinition(), 'test');
    const inst = await engine.start(key, { client: 'SARL Kéné', montant: 12_000_000, emailClient: 'kene@example.com' }, 'guichet');
    await engine.runUntilIdle();
    const [task] = await tasksFor(inst.id);
    expect(task.assignee).toBe('directeur-credit');

    await expect(engine.completeTask(task.id, 'rejeter', {}, 'dg')).rejects.toThrow(/obligatoire/);
    await expect(engine.completeTask(task.id, 'peut-etre', { commentaire: 'x' }, 'dg')).rejects.toThrow(/issue/);
    await engine.completeTask(task.id, 'rejeter', { commentaire: 'Taux d\'endettement trop élevé' }, 'dg');
    await engine.runUntilIdle();

    const done = await engine.getInstance(inst.id);
    expect(done.status).toBe('completed');
    expect(done.vars.result).toBe('rejete');
    expect((done.vars.steps as any)['notifier-rejet'].output.message).toBe('Rejet notifié à kene@example.com');
    expect(sib.calls).toHaveLength(0);
    await expect(engine.completeTask(task.id, 'approuver', { commentaire: 'x' }, 'dg')).rejects.toThrow(/déjà/);
  });

  it("escalade au directeur quand l'analyste ne répond pas dans le délai", async () => {
    const { key } = await engine.deploy(
      creditDefinition((d) => (d.steps['validation-analyste'].deadlineHours = 0.0001)),
      'test',
    );
    const inst = await engine.start(key, { client: 'Moussa', montant: 300_000 }, 'guichet');
    await engine.runUntilIdle();
    await sleep(500);
    await engine.runUntilIdle();

    const tasks = await engine.listTasks({ instanceId: inst.id, status: 'expired' });
    expect(tasks).toHaveLength(1);
    const open = await tasksFor(inst.id);
    expect(open).toHaveLength(1);
    expect(open[0].assignee).toBe('directeur-credit');
  });

  it('relance après des erreurs 503 puis réussit, avec la même clé d\'idempotence', async () => {
    sibResponder = (n) => (n <= 2 ? { status: 503 } : { status: 201, body: { id: 'CR-9' } });
    const { key } = await engine.deploy(creditDefinition(), 'test');
    const inst = await engine.start(key, { client: 'Fanta', montant: 100_000 }, 'guichet');
    await engine.runUntilIdle();
    const [task] = await tasksFor(inst.id);
    await engine.completeTask(task.id, 'approuver', {}, 'analyste');
    await engine.runUntilIdle();

    const done = await engine.getInstance(inst.id);
    expect(done.status).toBe('completed');
    expect(sib.calls).toHaveLength(3);
    expect(new Set(sib.calls.map((c) => c.headers['idempotency-key'])).size).toBe(1);
    expect((done.audit as any[]).filter((a) => a.event === 'step.retry')).toHaveLength(2);
  });

  it("une erreur définitive (400) passe directement à l'étape onError", async () => {
    sibResponder = () => ({ status: 400, body: { error: 'compte inconnu' } });
    const { key } = await engine.deploy(creditDefinition(), 'test');
    const inst = await engine.start(key, { client: 'Issa', montant: 100_000 }, 'guichet');
    await engine.runUntilIdle();
    await engine.completeTask((await tasksFor(inst.id))[0].id, 'approuver', {}, 'analyste');
    await engine.runUntilIdle();

    expect(sib.calls).toHaveLength(1);
    const [manual] = await tasksFor(inst.id);
    expect(manual.assignee).toBe('support-si');
    expect(manual.description).toBe('Erreur : HTTP 400 sur POST ' + sib.url + '/api/credits');
  });

  it('sans onError, les reprises épuisées font échouer l\'instance', async () => {
    sibResponder = () => ({ status: 500 });
    const { key } = await engine.deploy(
      creditDefinition((d) => {
        delete d.steps.enregistrer.onError;
        delete d.steps['traitement-manuel'];
      }),
      'test',
    );
    const inst = await engine.start(key, { client: 'Oumou', montant: 100_000 }, 'guichet');
    await engine.runUntilIdle();
    await engine.completeTask((await tasksFor(inst.id))[0].id, 'approuver', {}, 'analyste');
    await engine.runUntilIdle();
    const failed = await engine.getInstance(inst.id);
    expect(failed.status).toBe('failed');
    expect(sib.calls).toHaveLength(3);
    expect((failed.error as any).message).toContain('HTTP 500');
  });
});

describe('fiabilité', () => {
  it('quatre workers en parallèle : chaque instance appelle le tiers une seule fois', async () => {
    const def = {
      key: 'parallele',
      name: 'Parallèle',
      start: 'appel',
      steps: {
        appel: {
          type: 'action',
          connector: 'http',
          config: { method: 'POST', url: `${sib.url}/x`, body: { n: '{{ input.n }}' } },
          next: 'calcul',
        },
        calcul: { type: 'action', connector: 'set', config: { values: { double: '{{ input.n }}' } }, next: 'fin' },
        fin: { type: 'end' },
      },
    };
    await engine.deploy(def, 'test');
    const ids: string[] = [];
    for (let n = 0; n < 40; n++) ids.push((await engine.start('parallele', { n }, 'test')).id);

    const workers = ['w1', 'w2', 'w3', 'w4'].map((w) => makeEngine(pool, w).engine);
    await Promise.all(workers.map((w) => w.runUntilIdle()));

    expect(sib.calls).toHaveLength(40);
    expect(new Set(sib.calls.map((c) => c.body.n)).size).toBe(40);
    const { rows } = await pool.query(`SELECT status, count(*)::int AS n FROM instances WHERE id = ANY($1) GROUP BY status`, [ids]);
    expect(rows).toEqual([{ status: 'completed', n: 40 }]);
  });

  it("reprend une étape abandonnée par un worker en panne", async () => {
    const def = {
      key: 'reprise',
      name: 'Reprise',
      start: 'appel',
      steps: {
        appel: { type: 'action', connector: 'http', config: { url: `${sib.url}/ping` }, next: 'fin' },
        fin: { type: 'end' },
      },
    };
    await engine.deploy(def, 'test');
    const inst = await engine.start('reprise', {}, 'test');
    // Un worker a pris la tâche puis s'est arrêté il y a 10 minutes.
    await pool.query(
      `UPDATE jobs SET status = 'running', locked_by = 'worker-mort', locked_at = now() - interval '10 minutes' WHERE instance_id = $1`,
      [inst.id],
    );
    expect(await engine.runUntilIdle()).toBe(0);
    expect(await engine.recoverStuck()).toBe(1);
    await engine.runUntilIdle();
    expect((await engine.getInstance(inst.id)).status).toBe('completed');
  });

  it('une instance en cours garde la version du processus avec laquelle elle a démarré', async () => {
    const v1 = {
      key: 'versions',
      name: 'Versions',
      start: 'validation',
      steps: {
        validation: { type: 'human', title: 'Valider', assignee: 'chef', outcomes: { ok: 'trace' } },
        trace: { type: 'action', connector: 'set', config: { values: { version: 1 } }, next: 'fin' },
        fin: { type: 'end' },
      },
    };
    await engine.deploy(v1, 'test');
    const old = await engine.start('versions', {}, 'test');
    await engine.runUntilIdle();

    const v2 = structuredClone(v1);
    v2.steps.trace.config.values.version = 2;
    expect((await engine.deploy(v2, 'test')).version).toBe(2);

    await engine.completeTask((await tasksFor(old.id))[0].id, 'ok', {}, 'chef');
    await engine.runUntilIdle();
    expect(((await engine.getInstance(old.id)).vars.steps as any).trace.output).toEqual({ version: 1 });
  });

  it("attend la durée demandée avant l'étape suivante", async () => {
    await engine.deploy(
      { key: 'attente', name: 'Attente', start: 'pause', steps: { pause: { type: 'wait', seconds: 0.4, next: 'fin' }, fin: { type: 'end' } } },
      'test',
    );
    const inst = await engine.start('attente', {}, 'test');
    await engine.runUntilIdle();
    expect((await engine.getInstance(inst.id)).status).toBe('running');
    await sleep(500);
    await engine.runUntilIdle();
    expect((await engine.getInstance(inst.id)).status).toBe('completed');
  });

  it('lance les processus périodiques arrivés à échéance', async () => {
    await engine.deploy(
      { key: 'periodique', name: 'Périodique', start: 'fin', steps: { fin: { type: 'end' } }, triggers: [{ type: 'interval', minutes: 60 }] },
      'test',
    );
    expect(await engine.tickSchedules()).toBe(0);
    await pool.query(`UPDATE schedules SET next_run_at = now() - interval '1 second' WHERE process_key = 'periodique'`);
    expect(await engine.tickSchedules()).toBe(1);
    expect(await engine.tickSchedules()).toBe(0);
    const { rows } = await pool.query(`SELECT next_run_at > now() + interval '59 minutes' AS ok FROM schedules`);
    expect(rows[0].ok).toBe(true);
    expect(await engine.listInstances({ processKey: 'periodique' })).toHaveLength(1);
  });

  it("l'annulation ferme les tâches et arrête l'instance", async () => {
    const { key } = await engine.deploy(creditDefinition(), 'test');
    const inst = await engine.start(key, { client: 'X', montant: 10 }, 'guichet');
    await engine.runUntilIdle();
    await engine.cancel(inst.id, 'superviseur', 'doublon');
    expect((await engine.getInstance(inst.id)).status).toBe('cancelled');
    expect(await tasksFor(inst.id)).toHaveLength(0);
    await expect(engine.cancel(inst.id, 'superviseur')).rejects.toThrow(/déjà/);
  });
});

describe('sécurité', () => {
  it("le journal d'audit refuse toute modification", async () => {
    await expect(pool.query(`UPDATE audit_log SET actor = 'pirate'`)).rejects.toThrow(/ajout seul/);
    await expect(pool.query(`DELETE FROM audit_log`)).rejects.toThrow(/ajout seul/);
  });

  it('les identifiants sont chiffrés en base', async () => {
    await vault.put('test-secret', 'basic', { username: 'admin', password: 'MotDePasse!2026' });
    const { rows } = await pool.query(`SELECT ciphertext FROM credentials WHERE name = 'test-secret'`);
    expect(rows[0].ciphertext.toString('utf8')).not.toContain('MotDePasse');
    expect((await vault.get('test-secret'))?.data.password).toBe('MotDePasse!2026');
  });
});
