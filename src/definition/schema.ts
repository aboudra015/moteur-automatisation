import { z } from 'zod';

/**
 * Format de définition d'un processus.
 *
 * Un processus est un graphe d'étapes nommées. Chaque étape désigne la suivante
 * par son identifiant. Types d'étapes :
 *  - action   : appelle un connecteur (HTTP, courriel, ...), avec reprises
 *  - human    : crée une tâche pour une personne ou un rôle, qui choisit une issue
 *  - decision : choisit la suite selon des conditions sur les données
 *  - wait     : attend une durée ou une date
 *  - end      : termine le processus
 */

const stepId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'identifiant d\'étape invalide');

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { var: string; op: ComparisonOp; value?: unknown };

export const comparisonOps = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'exists', 'notExists'] as const;
export type ComparisonOp = (typeof comparisonOps)[number];

export const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(conditionSchema).min(1) }).strict(),
    z.object({ any: z.array(conditionSchema).min(1) }).strict(),
    z.object({ not: conditionSchema }).strict(),
    z.object({ var: z.string().min(1), op: z.enum(comparisonOps), value: z.unknown().optional() }).strict(),
  ]),
);

const common = {
  name: z.string().optional(),
  description: z.string().optional(),
};

export const actionStepSchema = z
  .object({
    type: z.literal('action'),
    ...common,
    connector: z.string().min(1),
    config: z.record(z.string(), z.unknown()).default({}),
    credential: z.string().optional(),
    next: stepId,
    onError: stepId.optional(),
    saveAs: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional(),
    retry: z
      .object({
        max: z.number().int().min(0).max(20).default(3),
        backoffSeconds: z.number().min(0).max(3600).default(5),
      })
      .strict()
      .default({ max: 3, backoffSeconds: 5 }),
    timeoutSeconds: z.number().positive().max(3600).default(30),
  })
  .strict();

export const formFieldSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
    label: z.string(),
    type: z.enum(['text', 'number', 'boolean', 'date', 'select']).default('text'),
    required: z.boolean().default(false),
    options: z.array(z.string()).optional(),
  })
  .strict();

export const humanStepSchema = z
  .object({
    type: z.literal('human'),
    ...common,
    title: z.string().min(1),
    assignee: z.string().min(1),
    form: z.array(formFieldSchema).default([]),
    outcomes: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/), stepId),
    deadlineHours: z.number().positive().optional(),
    onTimeout: stepId.optional(),
  })
  .strict();

export const decisionStepSchema = z
  .object({
    type: z.literal('decision'),
    ...common,
    branches: z.array(z.object({ when: conditionSchema, next: stepId }).strict()).min(1),
    default: stepId,
  })
  .strict();

export const waitStepSchema = z
  .object({
    type: z.literal('wait'),
    ...common,
    seconds: z.number().min(0).optional(),
    until: z.string().optional(),
    next: stepId,
  })
  .strict();

export const endStepSchema = z
  .object({
    type: z.literal('end'),
    ...common,
    result: z.string().default('completed'),
  })
  .strict();

export const stepSchema = z.discriminatedUnion('type', [
  actionStepSchema,
  humanStepSchema,
  decisionStepSchema,
  waitStepSchema,
  endStepSchema,
]);

export const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual') }).strict(),
  z.object({ type: z.literal('webhook') }).strict(),
  z.object({ type: z.literal('interval'), minutes: z.number().int().min(1) }).strict(),
]);

export const processDefinitionSchema = z
  .object({
    key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'clé de processus invalide (minuscules, chiffres, - et _)'),
    name: z.string().min(1),
    description: z.string().optional(),
    start: stepId,
    steps: z.record(stepId, stepSchema),
    triggers: z.array(triggerSchema).default([{ type: 'manual' }]),
  })
  .strict();

export type ActionStep = z.infer<typeof actionStepSchema>;
export type HumanStep = z.infer<typeof humanStepSchema>;
export type DecisionStep = z.infer<typeof decisionStepSchema>;
export type WaitStep = z.infer<typeof waitStepSchema>;
export type EndStep = z.infer<typeof endStepSchema>;
export type Step = z.infer<typeof stepSchema>;
export type ProcessDefinition = z.infer<typeof processDefinitionSchema>;
