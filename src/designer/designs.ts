import type pg from 'pg';
import type { ConnectorRegistry } from '../connectors/index.js';
import { DefinitionError, validateDefinition } from '../definition/validate.js';
import { EngineError, type Engine } from '../engine/engine.js';
import { analyzeProcedure, reviewDefinition, type DesignQuestion } from './analyzer.js';
import { anonymize } from './anonymize.js';
import { extractProcedureText } from './extract.js';
import type { LlmProvider } from './llm.js';
import type { ProcessDefinition } from '../definition/schema.js';

export type DesignStatus = 'draft' | 'validated' | 'deployed';

export interface Design {
  id: string;
  title: string;
  source_name: string | null;
  source_text: string;
  anonymized: boolean;
  status: DesignStatus;
  definition: Record<string, unknown> | null;
  problems: string[];
  questions: DesignQuestion[];
  assumptions: string[];
  model: string | null;
  revision: number;
  created_by: string;
  validated_by: string | null;
  validated_at: Date | null;
  deployed_key: string | null;
  deployed_version: number | null;
  created_at: Date;
  updated_at: Date;
}

type DesignRow = Omit<Design, 'definition'> & { definition: string | null };

export interface CreateDesignInput {
  title: string;
  /** Soit un fichier (nom + contenu), soit du texte. */
  filename?: string;
  content?: Buffer;
  text?: string;
  /** Masquer les données personnelles avant l'envoi au modèle (par défaut : oui). */
  anonymize?: boolean;
}

/**
 * Cycle de conception d'un processus :
 *   procédure → analyse IA (brouillon + questions) → réponses du métier → révisions
 *   → validation signée par le responsable → déploiement sur le moteur.
 * Rien n'est déployé sans validation, et toute modification après validation
 * renvoie le brouillon à l'état « draft ».
 */
export class DesignService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly engine: Engine,
    private readonly connectors: ConnectorRegistry,
    private readonly provider?: LlmProvider,
  ) {}

  private connectorList() {
    return [...this.connectors.values()].map((c) => ({ name: c.name, description: c.description }));
  }

  private requireProvider(): LlmProvider {
    if (!this.provider) throw new EngineError('aucun modèle d\'IA configuré (AI_PROVIDER)', 503);
    return this.provider;
  }

  async create(input: CreateDesignInput, actor: string): Promise<Design> {
    const provider = this.requireProvider();
    let text: string;
    if (input.content && input.filename) text = await extractProcedureText(input.filename, input.content);
    else if (input.text && input.text.trim().length >= 40) text = input.text.trim();
    else throw new EngineError('fournir un fichier (filename + contenu) ou un texte de procédure d\'au moins 40 caractères');

    const masked = input.anonymize === false ? { text, counts: {} } : anonymize(text);
    const result = await analyzeProcedure({ provider, procedure: masked.text, connectors: this.connectorList() });

    const { rows } = await this.pool.query<DesignRow>(
      `INSERT INTO designs (title, source_name, source_text, anonymized, status, definition, problems, questions, assumptions, model, created_by)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        input.title,
        input.filename ?? null,
        masked.text,
        input.anonymize !== false,
        JSON.stringify(result.definition),
        JSON.stringify(result.problems),
        JSON.stringify(result.questions),
        JSON.stringify(result.assumptions),
        `${provider.name}:${provider.model}`,
        actor,
      ],
    );
    await this.audit(actor, 'design.created', {
      designId: rows[0].id,
      title: input.title,
      masked: masked.counts,
      questions: result.questions.length,
      problems: result.problems.length,
      attempts: result.attempts,
    });
    return toDesign(rows[0]);
  }

  async list(): Promise<Omit<Design, 'source_text' | 'definition'>[]> {
    const { rows } = await this.pool.query(
      `SELECT id, title, source_name, anonymized, status, problems, questions, assumptions, model, revision,
              created_by, validated_by, validated_at, deployed_key, deployed_version, created_at, updated_at
       FROM designs ORDER BY updated_at DESC LIMIT 200`,
    );
    return rows;
  }

  async get(id: string): Promise<Design> {
    const { rows } = await this.pool.query<DesignRow>('SELECT * FROM designs WHERE id = $1', [id]);
    if (!rows[0]) throw new EngineError('conception introuvable', 404);
    return toDesign(rows[0]);
  }

  /**
   * Enregistre les réponses du responsable métier puis fait réviser la définition par le modèle.
   * Les questions répondues restent dans l'historique ; les nouvelles questions s'y ajoutent.
   */
  async answer(id: string, answers: Record<string, string>, actor: string, instructions?: string): Promise<Design> {
    const provider = this.requireProvider();
    const design = await this.get(id);
    if (design.status === 'deployed') throw new EngineError('conception déjà déployée : en créer une nouvelle', 409);

    const unknown = Object.keys(answers).filter((k) => !design.questions.some((q) => q.id === k));
    if (unknown.length) throw new EngineError(`questions inconnues : ${unknown.join(', ')}`);
    const questions = design.questions.map((q) =>
      answers[q.id]?.trim() ? { ...q, answer: answers[q.id].trim(), answeredBy: actor } : q,
    );
    const answered = questions.filter((q) => q.answer);

    const result = await analyzeProcedure({
      provider,
      procedure: design.source_text,
      connectors: this.connectorList(),
      previous: { definition: design.definition ?? {}, answered, instructions },
    });

    const revision = design.revision + 1;
    const fresh = result.questions
      .filter((q) => !answered.some((a) => a.question === q.question))
      .map((q) => ({ ...q, id: `r${revision}-${q.id}` }));
    return this.save(id, {
      definition: result.definition,
      problems: result.problems,
      questions: [...answered, ...fresh],
      assumptions: result.assumptions,
      revision,
      actor,
      event: 'design.revised',
      details: { answered: Object.keys(answers).length, newQuestions: fresh.length, attempts: result.attempts },
    });
  }

  /** Modification manuelle de la définition (par un intégrateur), contrôlée par le moteur. */
  async updateDefinition(id: string, definition: Record<string, unknown>, actor: string): Promise<Design> {
    const design = await this.get(id);
    if (design.status === 'deployed') throw new EngineError('conception déjà déployée : en créer une nouvelle', 409);
    let problems: string[] = [];
    try {
      validateDefinition(definition, this.connectors.keys());
    } catch (err) {
      if (!(err instanceof DefinitionError)) throw err;
      problems = err.problems;
    }
    // Les contrôles automatiques sont refaits ; les réponses déjà données sont gardées.
    const checks = problems.length ? [] : reviewDefinition(definition as unknown as ProcessDefinition);
    const kept = design.questions.filter((q) => q.source === 'ia' || q.answer);
    const added = checks.filter((c) => !design.questions.some((q) => q.id === c.id));
    return this.save(id, {
      definition,
      problems,
      questions: [...kept, ...added.filter((c) => !kept.some((k) => k.id === c.id))],
      assumptions: design.assumptions,
      revision: design.revision + 1,
      actor,
      event: 'design.edited',
      details: { problems: problems.length },
    });
  }

  /** Écarte une question sans réponse (hors sujet, déjà traitée ailleurs), avec un motif. */
  async dismiss(id: string, questionId: string, reason: string, actor: string): Promise<Design> {
    const design = await this.get(id);
    if (design.status === 'deployed') throw new EngineError('conception déjà déployée', 409);
    if (!design.questions.some((q) => q.id === questionId)) throw new EngineError('question inconnue', 404);
    const questions = design.questions.map((q) =>
      q.id === questionId ? { ...q, answer: `(écartée) ${reason}`, answeredBy: actor } : q,
    );
    return this.save(id, {
      definition: design.definition ?? {},
      problems: design.problems,
      questions,
      assumptions: design.assumptions,
      revision: design.revision,
      actor,
      event: 'design.question_dismissed',
      details: { questionId, reason },
    });
  }

  /** Signature du responsable du processus : exige une définition valide et aucune question ouverte. */
  async validate(id: string, actor: string): Promise<Design> {
    const design = await this.get(id);
    if (design.status !== 'draft') throw new EngineError(`conception déjà ${design.status}`, 409);
    if (design.problems.length) throw new EngineError(`définition invalide : ${design.problems.join(' ; ')}`, 409);
    const open = design.questions.filter((q) => !q.answer);
    if (open.length) {
      throw new EngineError(`${open.length} question(s) sans réponse : ${open.map((q) => q.id).join(', ')}`, 409);
    }
    const { rows } = await this.pool.query<DesignRow>(
      `UPDATE designs SET status = 'validated', validated_by = $2, validated_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'draft' AND revision = $3 RETURNING *`,
      [id, actor, design.revision],
    );
    if (!rows[0]) throw new EngineError('la conception a changé pendant la validation : relire et recommencer', 409);
    await this.audit(actor, 'design.validated', { designId: id, revision: design.revision });
    return toDesign(rows[0]);
  }

  async deploy(id: string, actor: string): Promise<Design & { warnings: string[] }> {
    const design = await this.get(id);
    if (design.status !== 'validated') throw new EngineError('seule une conception validée peut être déployée', 409);
    const deployed = await this.engine.deploy(design.definition, actor);
    const { rows } = await this.pool.query<DesignRow>(
      `UPDATE designs SET status = 'deployed', deployed_key = $2, deployed_version = $3, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, deployed.key, deployed.version],
    );
    await this.audit(actor, 'design.deployed', { designId: id, key: deployed.key, version: deployed.version });
    return { ...toDesign(rows[0]), warnings: deployed.warnings };
  }

  private async save(
    id: string,
    s: {
      definition: Record<string, unknown>;
      problems: string[];
      questions: DesignQuestion[];
      assumptions: string[];
      revision: number;
      actor: string;
      event: string;
      details: Record<string, unknown>;
    },
  ): Promise<Design> {
    const { rows } = await this.pool.query<DesignRow>(
      `UPDATE designs SET definition = $2, problems = $3, questions = $4, assumptions = $5, revision = $6,
         status = 'draft', validated_by = NULL, validated_at = NULL, updated_at = now()
       WHERE id = $1 AND status <> 'deployed' RETURNING *`,
      [id, JSON.stringify(s.definition), JSON.stringify(s.problems), JSON.stringify(s.questions), JSON.stringify(s.assumptions), s.revision],
    );
    if (!rows[0]) throw new EngineError('conception introuvable ou déjà déployée', 409);
    await this.audit(s.actor, s.event, { designId: id, revision: s.revision, ...s.details });
    return toDesign(rows[0]);
  }

  private async audit(actor: string, event: string, data: Record<string, unknown>): Promise<void> {
    await this.pool.query('INSERT INTO audit_log (instance_id, actor, event, data) VALUES (NULL, $1, $2, $3)', [actor, event, data]);
  }
}

function toDesign(row: DesignRow): Design {
  return { ...row, definition: row.definition ? (JSON.parse(row.definition) as Record<string, unknown>) : null };
}
