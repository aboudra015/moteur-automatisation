import { processDefinitionSchema, type ProcessDefinition, type Step } from './schema.js';

export class DefinitionError extends Error {
  readonly statusCode = 400;
  constructor(public readonly problems: string[]) {
    super(`Définition de processus invalide : ${problems.join(' ; ')}`);
  }
}

export interface ValidationResult {
  definition: ProcessDefinition;
  warnings: string[];
}

/** Étapes suivantes possibles d'une étape. */
export function successors(step: Step): string[] {
  switch (step.type) {
    case 'action':
      return [step.next, ...(step.onError ? [step.onError] : [])];
    case 'human':
      return [...Object.values(step.outcomes), ...(step.onTimeout ? [step.onTimeout] : [])];
    case 'decision':
      return [...step.branches.map((b) => b.next), step.default];
    case 'wait':
      return [step.next];
    case 'end':
      return [];
  }
}

/**
 * Valide la forme puis la cohérence d'une définition :
 * références d'étapes, connecteurs connus, présence d'une fin atteignable.
 */
export function validateDefinition(raw: unknown, knownConnectors: Iterable<string>): ValidationResult {
  const parsed = processDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DefinitionError(parsed.error.issues.map((i) => `${i.path.join('.') || '(racine)'} : ${i.message}`));
  }
  const def = parsed.data;
  const problems: string[] = [];
  const warnings: string[] = [];
  const ids = new Set(Object.keys(def.steps));
  const connectors = new Set(knownConnectors);

  if (!ids.has(def.start)) problems.push(`l'étape de départ « ${def.start} » n'existe pas`);

  for (const [id, step] of Object.entries(def.steps)) {
    for (const target of successors(step)) {
      if (!ids.has(target)) problems.push(`l'étape « ${id} » renvoie vers « ${target} », qui n'existe pas`);
    }
    if (step.type === 'action' && !connectors.has(step.connector)) {
      problems.push(`l'étape « ${id} » utilise le connecteur inconnu « ${step.connector} »`);
    }
    if (step.type === 'human') {
      if (Object.keys(step.outcomes).length === 0) problems.push(`l'étape « ${id} » n'a aucune issue`);
      if (step.onTimeout && !step.deadlineHours) {
        problems.push(`l'étape « ${id} » a un onTimeout sans deadlineHours`);
      }
      for (const field of step.form) {
        if (field.type === 'select' && !field.options?.length) {
          problems.push(`le champ « ${field.name} » de l'étape « ${id} » est une liste sans options`);
        }
      }
    }
    if (step.type === 'wait' && step.seconds === undefined && !step.until) {
      problems.push(`l'étape « ${id} » doit préciser seconds ou until`);
    }
  }

  const intervalTriggers = def.triggers.filter((t) => t.type === 'interval');
  if (intervalTriggers.length > 1) problems.push('un seul déclencheur périodique est autorisé par processus');

  if (problems.length === 0) {
    // Parcours du graphe depuis le départ.
    const seen = new Set<string>();
    const stack = [def.start];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...successors(def.steps[id]));
    }
    const reachableEnd = [...seen].some((id) => def.steps[id].type === 'end');
    if (!reachableEnd) problems.push('aucune étape de fin n\'est atteignable depuis le départ');
    for (const id of ids) {
      if (!seen.has(id)) warnings.push(`l'étape « ${id} » n'est jamais atteinte`);
    }
  }

  if (problems.length) throw new DefinitionError(problems);
  return { definition: def, warnings };
}
