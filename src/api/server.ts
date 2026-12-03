import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ConnectorRegistry } from '../connectors/index.js';
import { DefinitionError } from '../definition/validate.js';
import { Engine, EngineError } from '../engine/engine.js';
import type { Vault } from '../engine/vault.js';
import type { DesignService } from '../designer/designs.js';
import { ExtractionError } from '../designer/extract.js';
import { LlmError } from '../designer/llm.js';

export interface ServerOptions {
  engine: Engine;
  connectors: ConnectorRegistry;
  vault?: Vault;
  designs?: DesignService;
  apiKey?: string;
  logger?: boolean;
}

function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Auteur d'une action : en-tête x-actor (posé par l'interface ou la passerelle), sinon « api ». */
function actorOf(req: FastifyRequest): string {
  const h = req.headers['x-actor'];
  return (Array.isArray(h) ? h[0] : h)?.slice(0, 200) || 'api';
}

const uuid = z.string().uuid();
const objectBody = z.record(z.string(), z.unknown());

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 20 * 1024 * 1024 });
  const { engine } = opts;

  // Console web : fichiers publics (la console demande la clé d'API à la connexion).
  const consoleFiles: Record<string, { file: string; type: string }> = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/console/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
    '/console/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  };
  const publicDir = new URL('../../public/', import.meta.url);
  const csp = [
    "default-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  for (const [route, { file, type }] of Object.entries(consoleFiles)) {
    app.get(route, async (_req, reply) => {
      const body = readFileSync(new URL(file, publicDir));
      return reply
        .header('content-type', type)
        .header('content-security-policy', csp)
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-cache')
        .send(body);
    });
  }
  app.get('/favicon.ico', async (_req, reply) => reply.code(204).send());
  const publicPaths = new Set(['/health', '/favicon.ico', ...Object.keys(consoleFiles)]);

  app.addHook('onRequest', async (req, reply) => {
    if (!opts.apiKey || publicPaths.has(req.url.split('?')[0])) return;
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !sameSecret(key, opts.apiKey)) {
      return reply.code(401).send({ error: 'clé d\'API absente ou invalide' });
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof DefinitionError) return reply.code(400).send({ error: 'définition invalide', problems: err.problems });
    if (err instanceof EngineError || err instanceof ExtractionError || err instanceof LlmError) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'requête invalide', problems: err.issues.map((i) => `${i.path.join('.')} : ${i.message}`) });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.code(500).send({ error: 'erreur interne' });
  });

  app.get('/health', async () => ({ status: 'ok', worker: engine.workerId }));

  app.get('/connectors', async () =>
    [...opts.connectors.values()].map((c) => ({ name: c.name, description: c.description })),
  );

  // --- Processus
  app.post('/processes', async (req, reply) => {
    const result = await engine.deploy(req.body, actorOf(req));
    return reply.code(201).send(result);
  });

  app.get('/processes', async () => engine.listDefinitions());

  app.get('/processes/:key', async (req) => {
    const { key } = z.object({ key: z.string() }).parse(req.params);
    const { version } = z.object({ version: z.coerce.number().int().positive().optional() }).parse(req.query);
    return engine.getDefinition(key, version);
  });

  app.post('/processes/:key/start', async (req, reply) => {
    const { key } = z.object({ key: z.string() }).parse(req.params);
    const input = objectBody.parse(req.body ?? {});
    const inst = await engine.start(key, input, actorOf(req));
    return reply.code(201).send(inst);
  });

  // Déclenchement par un système externe (le processus doit déclarer un déclencheur webhook).
  app.post('/webhooks/:key', async (req, reply) => {
    const { key } = z.object({ key: z.string() }).parse(req.params);
    const input = objectBody.parse(req.body ?? {});
    const inst = await engine.start(key, input, `webhook:${req.ip}`, { trigger: 'webhook' });
    return reply.code(202).send({ instanceId: inst.id });
  });

  // --- Instances
  app.get('/instances', async (req) => {
    const q = z
      .object({ process: z.string().optional(), status: z.string().optional(), limit: z.coerce.number().int().positive().optional() })
      .parse(req.query);
    return engine.listInstances({ processKey: q.process, status: q.status, limit: q.limit });
  });

  app.get('/instances/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return engine.getInstance(id);
  });

  app.post('/instances/:id/cancel', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const { reason } = z.object({ reason: z.string().optional() }).parse(req.body ?? {});
    await engine.cancel(id, actorOf(req), reason);
    return { status: 'cancelled' };
  });

  // --- Tâches humaines
  app.get('/tasks', async (req) => {
    const q = z
      .object({ assignee: z.string().optional(), status: z.string().optional(), instance: uuid.optional() })
      .parse(req.query);
    return engine.listTasks({ assignee: q.assignee, status: q.status, instanceId: q.instance });
  });

  app.post('/tasks/:id/complete', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z.object({ outcome: z.string().min(1), data: objectBody.default({}) }).parse(req.body ?? {});
    const inst = await engine.completeTask(id, body.outcome, body.data, actorOf(req));
    return { instanceId: inst.id, status: inst.status, currentStep: inst.current_step };
  });

  // --- Coffre des identifiants (les secrets ne sont jamais renvoyés)
  app.get('/credentials', async (_req, reply) => {
    if (!opts.vault) return reply.code(503).send({ error: 'coffre non configuré (MASTER_KEY)' });
    return opts.vault.list();
  });

  app.put('/credentials/:name', async (req, reply) => {
    if (!opts.vault) return reply.code(503).send({ error: 'coffre non configuré (MASTER_KEY)' });
    const { name } = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/) }).parse(req.params);
    const body = z.object({ type: z.string().min(1), data: objectBody }).parse(req.body);
    await opts.vault.put(name, body.type, body.data);
    return reply.code(204).send();
  });

  app.delete('/credentials/:name', async (req, reply) => {
    if (!opts.vault) return reply.code(503).send({ error: 'coffre non configuré (MASTER_KEY)' });
    const { name } = z.object({ name: z.string() }).parse(req.params);
    const removed = await opts.vault.remove(name);
    return reply.code(removed ? 204 : 404).send();
  });

  // --- Conception assistée par l'IA : procédure → brouillon → réponses → validation → déploiement
  const designs = () => {
    if (!opts.designs) throw new EngineError('outil de conception non configuré', 503);
    return opts.designs;
  };

  app.post('/designs', async (req, reply) => {
    const body = z
      .object({
        title: z.string().min(1).max(200),
        filename: z.string().max(255).optional(),
        contentBase64: z.string().optional(),
        text: z.string().optional(),
        anonymize: z.boolean().default(true),
      })
      .refine((b) => (b.filename && b.contentBase64) || b.text, 'fournir filename + contentBase64, ou text')
      .parse(req.body);
    const design = await designs().create(
      {
        title: body.title,
        filename: body.filename,
        content: body.contentBase64 ? Buffer.from(body.contentBase64, 'base64') : undefined,
        text: body.text,
        anonymize: body.anonymize,
      },
      actorOf(req),
    );
    return reply.code(201).send(design);
  });

  app.get('/designs', async () => designs().list());

  app.get('/designs/:id', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return designs().get(id);
  });

  app.post('/designs/:id/answers', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    const body = z
      .object({ answers: z.record(z.string(), z.string()), instructions: z.string().max(5000).optional() })
      .parse(req.body);
    return designs().answer(id, body.answers, actorOf(req), body.instructions);
  });

  app.post('/designs/:id/questions/:questionId/dismiss', async (req) => {
    const { id, questionId } = z.object({ id: uuid, questionId: z.string() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().min(3) }).parse(req.body);
    return designs().dismiss(id, questionId, reason, actorOf(req));
  });

  app.put('/designs/:id/definition', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return designs().updateDefinition(id, objectBody.parse(req.body), actorOf(req));
  });

  app.post('/designs/:id/validate', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return designs().validate(id, actorOf(req));
  });

  app.post('/designs/:id/deploy', async (req) => {
    const { id } = z.object({ id: uuid }).parse(req.params);
    return designs().deploy(id, actorOf(req));
  });

  return app;
}
