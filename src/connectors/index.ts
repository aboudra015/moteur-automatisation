import { emailConnector } from './email.js';
import { httpConnector } from './http.js';
import { logConnector } from './log.js';
import { setConnector } from './set.js';
import type { Connector } from './types.js';

export type ConnectorRegistry = Map<string, Connector>;

export function defaultConnectors(): ConnectorRegistry {
  const registry: ConnectorRegistry = new Map();
  for (const c of [logConnector, setConnector, httpConnector, emailConnector]) registry.set(c.name, c);
  return registry;
}

export * from './types.js';
