import type { ProcessDefinition } from '../definition/schema.js';
import { DefinitionError, validateDefinition } from '../definition/validate.js';
import type { LlmMessage, LlmProvider } from './llm.js';
import { ANALYSIS_TOOL, analysisSchema, systemPrompt } from './prompt.js';

export interface DesignQuestion {
  id: string;
  question: string;
  why: string;
  step?: string;
  /** « ia » : posée par le modèle ; « controle » : produite par les contrôles automatiques. */
  source: 'ia' | 'controle';
  answer?: string;
  answeredBy?: string;
}

export interface AnalysisResult {
  definition: Record<string, unknown>;
  /** Vide si la définition est exécutable. */
  problems: string[];
  warnings: string[];
  inputs: { name: string; description: string }[];
  questions: DesignQuestion[];
  assumptions: string[];
  attempts: number;
}

export interface AnalyzeOptions {
  provider: LlmProvider;
  procedure: string;
  connectors: { name: string; description: string }[];
  /** Pour une révision : définition précédente et réponses du responsable métier. */
  previous?: { definition: Record<string, unknown>; answered: DesignQuestion[]; instructions?: string };
  maxAttempts?: number;
}

const PLACEHOLDER = /A_PRECISER|example\.com|exemple\.com/i;

/**
 * Analyse une procédure : le modèle propose une définition, le moteur la valide,
 * et les erreurs sont renvoyées au modèle pour correction (au plus maxAttempts essais).
 */
export async function analyzeProcedure(opts: AnalyzeOptions): Promise<AnalysisResult> {
  const names = opts.connectors.map((c) => c.name);
  const messages: LlmMessage[] = [{ role: 'user', content: firstMessage(opts) }];
  const maxAttempts = opts.maxAttempts ?? 3;

  let raw: Record<string, unknown> = {};
  let problems: string[] = [];
  let warnings: string[] = [];
  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts++;
    raw = await opts.provider.generate({
      system: systemPrompt(opts.connectors),
      messages,
      schema: analysisSchema,
      toolName: ANALYSIS_TOOL,
    });
    try {
      warnings = validateDefinition(raw.definition, names).warnings;
      problems = [];
      break;
    } catch (err) {
      if (!(err instanceof DefinitionError)) throw err;
      problems = err.problems;
      messages.push({ role: 'assistant', content: JSON.stringify(raw) });
      messages.push({
        role: 'user',
        content: `Le moteur refuse cette définition :\n- ${problems.join('\n- ')}\nCorrige-la et renvoie le résultat complet.`,
      });
    }
  }

  const definition = (raw.definition ?? {}) as Record<string, unknown>;
  const aiQuestions = asArray(raw.questions).map((q, i) => ({
    id: `ia-${i + 1}`,
    question: String(q.question ?? ''),
    why: String(q.why ?? ''),
    step: q.step ? String(q.step) : undefined,
    source: 'ia' as const,
  }));
  const checks = problems.length ? [] : reviewDefinition(definition as unknown as ProcessDefinition);
  // Une question de contrôle déjà posée par le modèle sur la même étape n'est pas répétée.
  const covered = new Set(aiQuestions.filter((q) => q.step).map((q) => q.step));
  const questions = [...aiQuestions, ...checks.filter((c) => !c.step || !covered.has(c.step))];

  return {
    definition,
    problems,
    warnings,
    inputs: asArray(raw.inputs).map((i) => ({ name: String(i.name ?? ''), description: String(i.description ?? '') })),
    questions,
    assumptions: Array.isArray(raw.assumptions) ? raw.assumptions.map(String) : [],
    attempts,
  };
}

/**
 * Contrôles automatiques, indépendants du modèle : ce qu'un processus en production
 * ne peut pas laisser dans le flou.
 */
export function reviewDefinition(def: ProcessDefinition): DesignQuestion[] {
  const out: DesignQuestion[] = [];
  for (const [id, step] of Object.entries(def.steps ?? {})) {
    const label = step.name ?? (step.type === 'human' ? step.title : id);
    if (step.type === 'human' && !step.deadlineHours) {
      out.push({
        id: `controle-${id}-delai`,
        step: id,
        source: 'controle',
        question: `Quel est le délai maximal pour « ${label} », et que faire s'il est dépassé ?`,
        why: 'Sans délai, une tâche oubliée bloque le dossier sans alerte.',
      });
    }
    if (step.type === 'action') {
      if (!step.onError) {
        out.push({
          id: `controle-${id}-erreur`,
          step: id,
          source: 'controle',
          question: `Que faire si « ${label} » échoue après plusieurs tentatives ?`,
          why: 'Sans traitement d\'erreur, le dossier passe en échec et doit être repris par un administrateur.',
        });
      }
      if (step.connector === 'http' && PLACEHOLDER.test(String((step.config as { url?: unknown })?.url ?? ''))) {
        out.push({
          id: `controle-${id}-adresse`,
          step: id,
          source: 'controle',
          question: `Quelle est l'adresse de l'API à appeler pour « ${label} », et qui fournit l'accès ?`,
          why: 'L\'adresse est provisoire : l\'étape ne peut pas fonctionner en l\'état.',
        });
      }
      if (step.connector === 'email' && !step.credential) {
        out.push({
          id: `controle-${id}-smtp`,
          step: id,
          source: 'controle',
          question: `Quel serveur de messagerie utiliser pour « ${label} » ?`,
          why: 'L\'envoi de courriel exige un identifiant SMTP dans le coffre.',
        });
      }
    }
  }
  return out;
}

function firstMessage(opts: AnalyzeOptions): string {
  const parts = [`PROCÉDURE À ANALYSER\n"""\n${opts.procedure}\n"""`];
  if (opts.previous) {
    parts.push(`DÉFINITION PRÉCÉDENTE\n${JSON.stringify(opts.previous.definition, null, 2)}`);
    if (opts.previous.answered.length) {
      parts.push(
        'RÉPONSES DU RESPONSABLE DU PROCESSUS (elles priment sur la procédure)\n' +
          opts.previous.answered.map((q) => `- Q : ${q.question}\n  R : ${q.answer}`).join('\n'),
      );
    }
    if (opts.previous.instructions) parts.push(`CONSIGNES COMPLÉMENTAIRES\n${opts.previous.instructions}`);
    parts.push('Mets à jour la définition en tenant compte de ces réponses. Ne repose pas une question déjà répondue.');
  }
  return parts.join('\n\n');
}

function asArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
}
