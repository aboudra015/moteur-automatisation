import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { ConnectorRegistry } from '../connectors/index.js';
import { isPermanent } from '../connectors/index.js';
import { withTx } from '../db/pool.js';
import type { ActionStep, HumanStep, ProcessDefinition, Step } from '../definition/schema.js';
import { validateDefinition } from '../definition/validate.js';
import { evaluate, render, type ExpressionContext } from './expressions.js';
import type { Vault } from './vault.js';

export class EngineError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
  }
}

export type InstanceStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

export interface InstanceRow {
  id: string;
  definition_id: string;
  process_key: string;
  status: InstanceStatus;
  current_step: string | null;
  seq: number;
  input: Record<string, unknown>;
  vars: { steps: Record<string, unknown>; [k: string]: unknown };
  error: unknown;
  started_by: string;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
}

interface JobRow {
  id: string;
  instance_id: string;
  kind: 'step' | 'timeout';
  step_id: string;
  seq: number;
  task_id: string | null;
  attempt: number;
  status: string;
}

export interface EngineOptions {
  connectors: ConnectorRegistry;
  vault?: Vault;
  workerId?: string;
  /** Pause entre deux recherches de travail quand la file est vide. */
  pollMs?: number;
  /** Durée après laquelle une étape « en cours » sans nouvelles est remise en file (panne d'un worker). */
  leaseSeconds?: number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

const TERMINAL: InstanceStatus[] = ['completed', 'failed', 'cancelled'];

interface DefinitionRow {
  id: string;
  version: number;
  definition: ProcessDefinition;
  source: string | null;
}

/** Le texte d'origine conserve l'ordre des clés (issues des tâches), contrairement à jsonb. */
function parseDefinition(row: DefinitionRow): ProcessDefinition {
  return row.source ? (JSON.parse(row.source) as ProcessDefinition) : row.definition;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.name === 'AbortError' || err.name === 'TimeoutError' ? 'délai dépassé' : err.message;
  return String(err);
}

/**
 * Moteur d'exécution.
 *
 * Principes de fiabilité :
 *  - chaque passage sur une étape porte un numéro (seq) ; une seule tâche de file
 *    peut exister par passage, et seule la tâche du passage courant fait avancer l'instance ;
 *  - l'état est enregistré en base, dans une transaction, avant de planifier l'étape suivante ;
 *  - les workers prennent le travail avec FOR UPDATE SKIP LOCKED : plusieurs workers,
 *    sur une ou plusieurs machines, ne prennent jamais la même tâche ;
 *  - une tâche abandonnée par un worker en panne est reprise après le bail (leaseSeconds) ;
 *    les connecteurs reçoivent une clé d'idempotence stable pour éviter les doublons chez les tiers.
 */
export class Engine {
  readonly workerId: string;
  private readonly pollMs: number;
  private readonly leaseSeconds: number;
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  private running = false;
  private loops: Promise<void>[] = [];
  private definitionCache = new Map<string, ProcessDefinition>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: EngineOptions,
  ) {
    this.workerId = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.pollMs = opts.pollMs ?? 500;
    this.leaseSeconds = opts.leaseSeconds ?? 300;
    this.log = opts.logger ?? console;
  }

  // ---------------------------------------------------------------- Définitions

  async deploy(raw: unknown, actor: string): Promise<{ id: string; key: string; version: number; warnings: string[] }> {
    const { definition, warnings } = validateDefinition(raw, this.opts.connectors.keys());
    return withTx(this.pool, async (client) => {
      // Verrou par clé : deux déploiements simultanés n'obtiennent pas le même numéro de version.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`deploy:${definition.key}`]);
      const { rows } = await client.query<{ v: number }>(
        'SELECT COALESCE(MAX(version), 0) AS v FROM process_definitions WHERE key = $1',
        [definition.key],
      );
      const version = rows[0].v + 1;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO process_definitions (key, version, name, definition, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [definition.key, version, definition.name, definition, JSON.stringify(definition), actor],
      );
      const interval = definition.triggers.find((t) => t.type === 'interval');
      if (interval && interval.type === 'interval') {
        await client.query(
          `INSERT INTO schedules (process_key, interval_minutes, next_run_at)
           VALUES ($1, $2, now() + make_interval(mins => $2))
           ON CONFLICT (process_key) DO UPDATE SET interval_minutes = EXCLUDED.interval_minutes,
             next_run_at = LEAST(schedules.next_run_at, EXCLUDED.next_run_at), enabled = true`,
          [definition.key, interval.minutes],
        );
      } else {
        await client.query('DELETE FROM schedules WHERE process_key = $1', [definition.key]);
      }
      await this.audit(client, null, actor, 'process.deployed', { key: definition.key, version, warnings });
      return { id: inserted.rows[0].id, key: definition.key, version, warnings };
    });
  }

  async listDefinitions(): Promise<{ key: string; name: string; version: number; created_at: Date }[]> {
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (key) key, name, version, created_at FROM process_definitions ORDER BY key, version DESC`,
    );
    return rows;
  }

  async getDefinition(key: string, version?: number): Promise<{ id: string; version: number; definition: ProcessDefinition }> {
    const { rows } = await this.pool.query<DefinitionRow>(
      version
        ? 'SELECT id, version, definition, source FROM process_definitions WHERE key = $1 AND version = $2'
        : 'SELECT id, version, definition, source FROM process_definitions WHERE key = $1 ORDER BY version DESC LIMIT 1',
      version ? [key, version] : [key],
    );
    if (!rows[0]) throw new EngineError(`processus « ${key} » introuvable`, 404);
    return { id: rows[0].id, version: rows[0].version, definition: parseDefinition(rows[0]) };
  }

  private async definitionById(client: pg.PoolClient | pg.Pool, id: string): Promise<ProcessDefinition> {
    const cached = this.definitionCache.get(id);
    if (cached) return cached;
    const { rows } = await client.query<DefinitionRow>(
      'SELECT id, version, definition, source FROM process_definitions WHERE id = $1',
      [id],
    );
    if (!rows[0]) throw new EngineError(`définition ${id} introuvable`, 500);
    // Une version publiée ne change jamais : on peut la garder en cache.
    const definition = parseDefinition(rows[0]);
    this.definitionCache.set(id, definition);
    return definition;
  }

  // ---------------------------------------------------------------- Instances

  async start(
    key: string,
    input: Record<string, unknown>,
    actor: string,
    opts: { trigger?: 'manual' | 'webhook' | 'interval' } = {},
  ): Promise<InstanceRow> {
    return withTx(this.pool, (client) => this.startWith(client, key, input, actor, opts.trigger ?? 'manual'));
  }

  private async startWith(
    client: pg.PoolClient,
    key: string,
    input: Record<string, unknown>,
    actor: string,
    trigger: 'manual' | 'webhook' | 'interval',
  ): Promise<InstanceRow> {
    const { rows: defs } = await client.query<{ id: string; version: number; definition: ProcessDefinition }>(
      'SELECT id, version, definition FROM process_definitions WHERE key = $1 ORDER BY version DESC LIMIT 1',
      [key],
    );
    const def = defs[0];
    if (!def) throw new EngineError(`processus « ${key} » introuvable`, 404);
    if (trigger === 'webhook' && !def.definition.triggers.some((t) => t.type === 'webhook')) {
      throw new EngineError(`le processus « ${key} » n'accepte pas de déclenchement par webhook`, 403);
    }
    const { rows } = await client.query<InstanceRow>(
      `INSERT INTO instances (definition_id, process_key, status, input, started_by)
       VALUES ($1, $2, 'running', $3, $4) RETURNING *`,
      [def.id, key, input ?? {}, actor],
    );
    const inst = rows[0];
    await this.audit(client, inst.id, actor, 'instance.started', { key, version: def.version, trigger });
    return this.advance(client, inst, def.definition.start, actor);
  }

  async getInstance(
    id: string,
  ): Promise<InstanceRow & { audit: unknown[]; tasks: unknown[]; version: number; definition: ProcessDefinition }> {
    const { rows } = await this.pool.query<InstanceRow & { version: number }>(
      'SELECT i.*, d.version FROM instances i JOIN process_definitions d ON d.id = i.definition_id WHERE i.id = $1',
      [id],
    );
    if (!rows[0]) throw new EngineError('instance introuvable', 404);
    const definition = await this.definitionById(this.pool, rows[0].definition_id);
    const audit = await this.pool.query(
      'SELECT at, actor, event, data FROM audit_log WHERE instance_id = $1 ORDER BY id',
      [id],
    );
    const tasks = await this.pool.query('SELECT * FROM human_tasks WHERE instance_id = $1 ORDER BY created_at', [id]);
    return { ...rows[0], definition, audit: audit.rows, tasks: tasks.rows };
  }

  async listInstances(filter: { processKey?: string; status?: string; limit?: number } = {}): Promise<InstanceRow[]> {
    const { rows } = await this.pool.query<InstanceRow>(
      `SELECT * FROM instances
       WHERE ($1::text IS NULL OR process_key = $1) AND ($2::text IS NULL OR status = $2)
       ORDER BY created_at DESC LIMIT $3`,
      [filter.processKey ?? null, filter.status ?? null, Math.min(filter.limit ?? 50, 500)],
    );
    return rows;
  }

  async cancel(id: string, actor: string, reason?: string): Promise<void> {
    await withTx(this.pool, async (client) => {
      const inst = await this.lockInstance(client, id);
      if (TERMINAL.includes(inst.status)) throw new EngineError(`instance déjà ${inst.status}`, 409);
      await client.query(`UPDATE instances SET status = 'cancelled', ended_at = now(), updated_at = now() WHERE id = $1`, [id]);
      await client.query(`UPDATE jobs SET status = 'cancelled' WHERE instance_id = $1 AND status IN ('pending','running')`, [id]);
      await client.query(`UPDATE human_tasks SET status = 'cancelled' WHERE instance_id = $1 AND status = 'open'`, [id]);
      await this.audit(client, id, actor, 'instance.cancelled', { reason: reason ?? null });
    });
  }

  // ---------------------------------------------------------------- Tâches humaines

  async listTasks(filter: { assignee?: string; status?: string; instanceId?: string } = {}): Promise<unknown[]> {
    const { rows } = await this.pool.query(
      `SELECT t.*, i.process_key FROM human_tasks t JOIN instances i ON i.id = t.instance_id
       WHERE ($1::text IS NULL OR t.assignee = $1)
         AND t.status = COALESCE($2::text, 'open')
         AND ($3::uuid IS NULL OR t.instance_id = $3)
       ORDER BY t.due_at NULLS LAST, t.created_at LIMIT 200`,
      [filter.assignee ?? null, filter.status ?? null, filter.instanceId ?? null],
    );
    return rows;
  }

  async completeTask(
    taskId: string,
    outcome: string,
    data: Record<string, unknown>,
    actor: string,
  ): Promise<InstanceRow> {
    return withTx(this.pool, async (client) => {
      const { rows } = await client.query<{
        id: string;
        instance_id: string;
        step_id: string;
        seq: number;
        status: string;
        outcomes: string[];
        form: HumanStep['form'];
      }>('SELECT * FROM human_tasks WHERE id = $1 FOR UPDATE', [taskId]);
      const task = rows[0];
      if (!task) throw new EngineError('tâche introuvable', 404);
      if (task.status !== 'open') throw new EngineError(`tâche déjà ${task.status}`, 409);
      if (!task.outcomes.includes(outcome)) {
        throw new EngineError(`issue « ${outcome} » invalide ; issues possibles : ${task.outcomes.join(', ')}`);
      }
      const clean = this.checkForm(task.form, data ?? {});

      const inst = await this.lockInstance(client, task.instance_id);
      if (inst.seq !== task.seq || inst.status !== 'waiting') {
        throw new EngineError('cette tâche ne correspond plus à l\'état de l\'instance', 409);
      }
      const def = await this.definitionById(client, inst.definition_id);
      const step = def.steps[task.step_id] as HumanStep;

      await client.query(
        `UPDATE human_tasks SET status = 'completed', outcome = $2, data = $3, completed_by = $4, completed_at = now()
         WHERE id = $1`,
        [taskId, outcome, clean, actor],
      );
      await client.query(`UPDATE jobs SET status = 'cancelled' WHERE task_id = $1 AND status = 'pending'`, [taskId]);
      inst.vars.steps[task.step_id] = { outcome, data: clean, completedBy: actor };
      await this.audit(client, inst.id, actor, 'task.completed', { taskId, step: task.step_id, outcome });
      return this.advance(client, inst, step.outcomes[outcome], actor);
    });
  }

  private checkForm(form: HumanStep['form'], data: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const f of form) {
      const v = data[f.name];
      const empty = v === undefined || v === null || v === '';
      if (empty) {
        if (f.required) problems.push(`le champ « ${f.label} » est obligatoire`);
        continue;
      }
      if (f.type === 'number' && (typeof v !== 'number' || Number.isNaN(v))) problems.push(`« ${f.label} » doit être un nombre`);
      else if (f.type === 'boolean' && typeof v !== 'boolean') problems.push(`« ${f.label} » doit être vrai ou faux`);
      else if (f.type === 'date' && (typeof v !== 'string' || Number.isNaN(Date.parse(v)))) problems.push(`« ${f.label} » doit être une date`);
      else if (f.type === 'select' && !f.options?.includes(String(v))) problems.push(`« ${f.label} » doit être l'une des valeurs : ${f.options?.join(', ')}`);
      else if (f.type === 'text' && typeof v !== 'string') problems.push(`« ${f.label} » doit être un texte`);
      out[f.name] = v;
    }
    if (problems.length) throw new EngineError(problems.join(' ; '));
    return out;
  }

  // ---------------------------------------------------------------- File de travaux

  /** Démarre `concurrency` boucles d'exécution et la boucle du planificateur. */
  startWorkers(concurrency = 1): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < concurrency; i++) this.loops.push(this.loop());
    this.loops.push(this.scheduleLoop());
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  private async loop(): Promise<void> {
    while (this.running) {
      try {
        const worked = await this.runOnce();
        if (!worked) await sleep(this.pollMs);
      } catch (err) {
        this.log.error('[moteur] erreur de boucle', err);
        await sleep(this.pollMs);
      }
    }
  }

  private async scheduleLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.recoverStuck();
        await this.tickSchedules();
      } catch (err) {
        this.log.error('[moteur] erreur du planificateur', err);
      }
      await sleep(Math.max(this.pollMs, 1000));
    }
  }

  /** Exécute les tâches prêtes jusqu'à ce que la file soit vide (utile pour les tests et les scripts). */
  async runUntilIdle(maxJobs = 10_000): Promise<number> {
    let n = 0;
    while (n < maxJobs && (await this.runOnce())) n++;
    return n;
  }

  /** Remet en file les tâches dont le worker ne donne plus signe de vie. */
  async recoverStuck(): Promise<number> {
    const res = await this.pool.query(
      `UPDATE jobs SET status = 'pending', locked_at = NULL, locked_by = NULL,
         last_error = 'reprise après abandon par ' || COALESCE(locked_by, '?')
       WHERE status = 'running' AND locked_at < now() - make_interval(secs => $1)`,
      [this.leaseSeconds],
    );
    return res.rowCount ?? 0;
  }

  /** Lance les processus périodiques arrivés à échéance. */
  async tickSchedules(): Promise<number> {
    return withTx(this.pool, async (client) => {
      const { rows } = await client.query<{ process_key: string; interval_minutes: number }>(
        `SELECT process_key, interval_minutes FROM schedules
         WHERE enabled AND next_run_at <= now() FOR UPDATE SKIP LOCKED`,
      );
      for (const s of rows) {
        await this.startWith(client, s.process_key, {}, 'planificateur', 'interval');
        await client.query(
          `UPDATE schedules SET next_run_at = GREATEST(next_run_at + make_interval(mins => $2), now())
           WHERE process_key = $1`,
          [s.process_key, s.interval_minutes],
        );
      }
      return rows.length;
    });
  }

  /** Prend une tâche prête et l'exécute. Renvoie false si la file est vide. */
  async runOnce(): Promise<boolean> {
    const { rows } = await this.pool.query<JobRow>(
      `UPDATE jobs SET status = 'running', locked_at = now(), locked_by = $1
       WHERE id = (
         SELECT id FROM jobs WHERE status = 'pending' AND run_at <= now()
         ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING id, instance_id, kind, step_id, seq, task_id, attempt, status`,
      [this.workerId],
    );
    const job = rows[0];
    if (!job) return false;
    try {
      if (job.kind === 'timeout') await this.handleTimeout(job);
      else await this.handleStep(job);
    } catch (err) {
      // Erreur du moteur lui-même (base indisponible...) : la tâche sera reprise après le bail.
      this.log.error(`[moteur] tâche ${job.id} interrompue`, err);
    }
    return true;
  }

  private async handleTimeout(job: JobRow): Promise<void> {
    await withTx(this.pool, async (client) => {
      if (!(await this.ownsJob(client, job))) return;
      const { rows } = await client.query<{ status: string; step_id: string }>(
        'SELECT status, step_id FROM human_tasks WHERE id = $1 FOR UPDATE',
        [job.task_id],
      );
      const inst = await this.lockInstance(client, job.instance_id);
      if (rows[0]?.status !== 'open' || inst.seq !== job.seq || inst.status !== 'waiting') {
        await this.finishJob(client, job, 'cancelled');
        return;
      }
      const def = await this.definitionById(client, inst.definition_id);
      const step = def.steps[job.step_id] as HumanStep;
      await client.query(`UPDATE human_tasks SET status = 'expired', completed_at = now() WHERE id = $1`, [job.task_id]);
      inst.vars.steps[job.step_id] = { outcome: null, expired: true };
      await this.audit(client, inst.id, 'moteur', 'task.expired', { taskId: job.task_id, step: job.step_id });
      await this.finishJob(client, job, 'done');
      await this.advance(client, inst, step.onTimeout!, 'moteur');
    });
  }

  private async handleStep(job: JobRow): Promise<void> {
    const { rows } = await this.pool.query<InstanceRow>('SELECT * FROM instances WHERE id = $1', [job.instance_id]);
    const snapshot = rows[0];
    if (!snapshot || snapshot.seq !== job.seq || TERMINAL.includes(snapshot.status)) {
      await this.pool.query(`UPDATE jobs SET status = 'cancelled' WHERE id = $1 AND locked_by = $2`, [job.id, this.workerId]);
      return;
    }
    const def = await this.definitionById(this.pool, snapshot.definition_id);
    const step = def.steps[job.step_id];
    if (!step) {
      await this.failInstance(job, `étape « ${job.step_id} » absente de la définition`);
      return;
    }

    if (step.type === 'action') {
      await this.runAction(job, snapshot, step);
      return;
    }

    await withTx(this.pool, async (client) => {
      if (!(await this.ownsJob(client, job))) return;
      const inst = await this.lockInstance(client, job.instance_id);
      if (inst.seq !== job.seq || TERMINAL.includes(inst.status)) {
        await this.finishJob(client, job, 'cancelled');
        return;
      }
      const ctx = this.context(inst);
      await this.finishJob(client, job, 'done');
      await this.runControlStep(client, inst, step, job, ctx);
    });
  }

  private async runControlStep(
    client: pg.PoolClient,
    inst: InstanceRow,
    step: Exclude<Step, ActionStep>,
    job: JobRow,
    ctx: ExpressionContext,
  ): Promise<void> {
    switch (step.type) {
      case 'decision': {
        const branch = step.branches.find((b) => evaluate(b.when, ctx));
        const next = branch?.next ?? step.default;
        inst.vars.steps[job.step_id] = { next };
        await this.audit(client, inst.id, 'moteur', 'decision.taken', { step: job.step_id, next });
        await this.advance(client, inst, next, 'moteur');
        return;
      }
      case 'wait': {
        let runAt = new Date(Date.now() + (step.seconds ?? 0) * 1000);
        if (step.until) {
          const target = new Date(String(render(step.until, ctx)));
          if (Number.isNaN(target.getTime())) {
            await this.markFailed(client, inst, job.step_id, `date d'attente invalide : ${String(render(step.until, ctx))}`);
            return;
          }
          runAt = target;
        }
        await this.audit(client, inst.id, 'moteur', 'wait.scheduled', { step: job.step_id, until: runAt.toISOString() });
        await this.advance(client, inst, step.next, 'moteur', runAt);
        return;
      }
      case 'human': {
        const title = String(render(step.title, ctx));
        const description = step.description ? String(render(step.description, ctx)) : null;
        const assignee = String(render(step.assignee, ctx));
        const dueAt = step.deadlineHours ? new Date(Date.now() + step.deadlineHours * 3_600_000) : null;
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO human_tasks (instance_id, step_id, seq, title, description, assignee, form, outcomes, status, due_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9) RETURNING id`,
          [inst.id, job.step_id, inst.seq, title, description, assignee, JSON.stringify(step.form), Object.keys(step.outcomes), dueAt],
        );
        const taskId = rows[0].id;
        if (dueAt && step.onTimeout) {
          await client.query(
            `INSERT INTO jobs (instance_id, kind, step_id, seq, task_id, run_at) VALUES ($1, 'timeout', $2, $3, $4, $5)`,
            [inst.id, job.step_id, inst.seq, taskId, dueAt],
          );
        }
        await client.query(`UPDATE instances SET status = 'waiting', vars = $2, updated_at = now() WHERE id = $1`, [inst.id, inst.vars]);
        await this.audit(client, inst.id, 'moteur', 'task.created', { taskId, step: job.step_id, assignee, dueAt });
        return;
      }
      case 'end': {
        inst.vars.result = step.result;
        await client.query(
          `UPDATE instances SET status = 'completed', current_step = $2, vars = $3, ended_at = now(), updated_at = now() WHERE id = $1`,
          [inst.id, job.step_id, inst.vars],
        );
        await this.audit(client, inst.id, 'moteur', 'instance.completed', { step: job.step_id, result: step.result });
        return;
      }
    }
  }

  private async runAction(job: JobRow, snapshot: InstanceRow, step: ActionStep): Promise<void> {
    const connector = this.opts.connectors.get(step.connector)!;
    const ctx = this.context(snapshot);
    const started = Date.now();
    let output: unknown;
    let failure: unknown;
    try {
      const config = render(step.config, ctx);
      let credential: { type: string; data: Record<string, unknown> } | undefined;
      if (step.credential) {
        if (!this.opts.vault) throw Object.assign(new Error('aucun coffre configuré (MASTER_KEY)'), { permanent: true });
        credential = await this.opts.vault.get(step.credential);
        if (!credential) throw Object.assign(new Error(`identifiant « ${step.credential} » introuvable`), { permanent: true });
      }
      output = await connector.run(config, {
        credential,
        // Identique d'une reprise à l'autre pour le même passage : le tiers peut dédoublonner.
        idempotencyKey: `${snapshot.id}:${job.seq}`,
        signal: AbortSignal.timeout(step.timeoutSeconds * 1000),
        instanceId: snapshot.id,
        stepId: job.step_id,
      });
    } catch (err) {
      failure = err;
    }
    const durationMs = Date.now() - started;

    await withTx(this.pool, async (client) => {
      if (!(await this.ownsJob(client, job))) return;
      const inst = await this.lockInstance(client, job.instance_id);
      if (inst.seq !== job.seq || TERMINAL.includes(inst.status)) {
        await this.finishJob(client, job, 'cancelled');
        return;
      }

      if (failure === undefined) {
        inst.vars.steps[job.step_id] = { output };
        if (step.saveAs) inst.vars[step.saveAs] = output;
        await this.audit(client, inst.id, 'moteur', 'step.succeeded', {
          step: job.step_id,
          connector: step.connector,
          attempt: job.attempt + 1,
          durationMs,
        });
        await this.finishJob(client, job, 'done');
        await this.advance(client, inst, step.next, 'moteur');
        return;
      }

      const message = errorMessage(failure);
      const canRetry = !isPermanent(failure) && job.attempt < step.retry.max;
      if (canRetry) {
        const delay = step.retry.backoffSeconds * 2 ** job.attempt;
        await client.query(
          `UPDATE jobs SET status = 'pending', attempt = attempt + 1, locked_at = NULL, locked_by = NULL,
             last_error = $2, run_at = now() + make_interval(secs => $3) WHERE id = $1`,
          [job.id, message, delay],
        );
        await this.audit(client, inst.id, 'moteur', 'step.retry', {
          step: job.step_id,
          attempt: job.attempt + 1,
          error: message,
          nextInSeconds: delay,
        });
        return;
      }

      await client.query(`UPDATE jobs SET status = 'failed', last_error = $2 WHERE id = $1`, [job.id, message]);
      await this.audit(client, inst.id, 'moteur', 'step.failed', { step: job.step_id, attempt: job.attempt + 1, error: message });
      if (step.onError) {
        inst.vars.steps[job.step_id] = { error: message };
        inst.vars.lastError = { step: job.step_id, message };
        await this.advance(client, inst, step.onError, 'moteur');
      } else {
        await this.markFailed(client, inst, job.step_id, message);
      }
    });
  }

  // ---------------------------------------------------------------- Outils internes

  /** Fait passer l'instance à l'étape suivante et met cette étape en file. */
  private async advance(
    client: pg.PoolClient,
    inst: InstanceRow,
    nextStep: string,
    actor: string,
    runAt?: Date,
  ): Promise<InstanceRow> {
    const seq = inst.seq + 1;
    const { rows } = await client.query<InstanceRow>(
      `UPDATE instances SET seq = $2, current_step = $3, status = 'running', vars = $4, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [inst.id, seq, nextStep, inst.vars],
    );
    await client.query(
      `INSERT INTO jobs (instance_id, kind, step_id, seq, run_at) VALUES ($1, 'step', $2, $3, COALESCE($4, now()))`,
      [inst.id, nextStep, seq, runAt ?? null],
    );
    await this.audit(client, inst.id, actor, 'step.scheduled', { step: nextStep, seq, runAt: runAt?.toISOString() ?? null });
    return rows[0];
  }

  private async markFailed(client: pg.PoolClient, inst: InstanceRow, stepId: string, message: string): Promise<void> {
    await client.query(
      `UPDATE instances SET status = 'failed', error = $2, vars = $3, ended_at = now(), updated_at = now() WHERE id = $1`,
      [inst.id, { step: stepId, message }, inst.vars],
    );
    await this.audit(client, inst.id, 'moteur', 'instance.failed', { step: stepId, error: message });
  }

  private async failInstance(job: JobRow, message: string): Promise<void> {
    await withTx(this.pool, async (client) => {
      if (!(await this.ownsJob(client, job))) return;
      const inst = await this.lockInstance(client, job.instance_id);
      await client.query(`UPDATE jobs SET status = 'failed', last_error = $2 WHERE id = $1`, [job.id, message]);
      await this.markFailed(client, inst, job.step_id, message);
    });
  }

  /** Vérifie, sous verrou, que la tâche est toujours la nôtre (elle a pu être reprise après le bail). */
  private async ownsJob(client: pg.PoolClient, job: JobRow): Promise<boolean> {
    const { rows } = await client.query<{ status: string; locked_by: string | null }>(
      'SELECT status, locked_by FROM jobs WHERE id = $1 FOR UPDATE',
      [job.id],
    );
    return rows[0]?.status === 'running' && rows[0].locked_by === this.workerId;
  }

  private async finishJob(client: pg.PoolClient, job: JobRow, status: 'done' | 'cancelled'): Promise<void> {
    await client.query('UPDATE jobs SET status = $2 WHERE id = $1', [job.id, status]);
  }

  private async lockInstance(client: pg.PoolClient, id: string): Promise<InstanceRow> {
    const { rows } = await client.query<InstanceRow>('SELECT * FROM instances WHERE id = $1 FOR UPDATE', [id]);
    if (!rows[0]) throw new EngineError('instance introuvable', 404);
    rows[0].vars ??= { steps: {} };
    rows[0].vars.steps ??= {};
    return rows[0];
  }

  private context(inst: InstanceRow): ExpressionContext {
    return {
      input: inst.input,
      vars: inst.vars,
      steps: inst.vars.steps ?? {},
      instance: { id: inst.id, processKey: inst.process_key },
    };
  }

  private async audit(
    client: pg.PoolClient,
    instanceId: string | null,
    actor: string,
    event: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await client.query('INSERT INTO audit_log (instance_id, actor, event, data) VALUES ($1, $2, $3, $4)', [
      instanceId,
      actor,
      event,
      data,
    ]);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
