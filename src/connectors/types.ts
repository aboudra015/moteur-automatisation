export interface ConnectorContext {
  /** Identifiants déchiffrés, si l'étape en désigne un. */
  credential?: { type: string; data: Record<string, unknown> };
  /** Clé unique de cette exécution d'étape : à transmettre au système appelé pour éviter les doublons. */
  idempotencyKey: string;
  /** Interrompu quand le délai maximal de l'étape est dépassé. */
  signal: AbortSignal;
  instanceId: string;
  stepId: string;
}

export interface Connector {
  name: string;
  description: string;
  run(config: Record<string, unknown>, ctx: ConnectorContext): Promise<unknown>;
}

/** Erreur définitive : le moteur ne relance pas l'étape. */
export class PermanentError extends Error {
  readonly permanent = true;
}

export function isPermanent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { permanent?: boolean }).permanent === true;
}
