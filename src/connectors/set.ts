import type { Connector } from './types.js';

/** Calcule des valeurs à partir des données de l'instance (les modèles {{ }} sont déjà résolus). */
export const setConnector: Connector = {
  name: 'set',
  description: 'Affecte des valeurs calculées à partir des données du processus',
  async run(config) {
    return (config.values as Record<string, unknown> | undefined) ?? {};
  },
};
