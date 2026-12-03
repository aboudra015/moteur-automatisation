import type { Connector } from './types.js';

/** Écrit un message dans le journal de l'instance. Utile pour tracer et tester. */
export const logConnector: Connector = {
  name: 'log',
  description: 'Enregistre un message dans la sortie de l\'étape',
  async run(config) {
    return { message: config.message ?? null, data: config.data ?? null };
  },
};
