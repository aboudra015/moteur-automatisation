import { PermanentError, type Connector, type ConnectorContext } from './types.js';

function authHeaders(ctx: ConnectorContext): Record<string, string> {
  const cred = ctx.credential;
  if (!cred) return {};
  const d = cred.data;
  switch (cred.type) {
    case 'bearer':
      return { authorization: `Bearer ${String(d.token)}` };
    case 'basic':
      return {
        authorization: `Basic ${Buffer.from(`${String(d.username)}:${String(d.password)}`).toString('base64')}`,
      };
    case 'header':
      return { [String(d.name).toLowerCase()]: String(d.value) };
    default:
      throw new PermanentError(`type d'identifiant « ${cred.type} » non pris en charge par le connecteur http`);
  }
}

/**
 * Appel HTTP vers une API.
 * config : { method, url, headers?, query?, body?, okStatus? }
 * Les réponses 5xx et 429 sont relancées ; les autres erreurs 4xx sont définitives.
 */
export const httpConnector: Connector = {
  name: 'http',
  description: 'Appelle une API HTTP (REST)',
  async run(config, ctx) {
    const method = String(config.method ?? 'GET').toUpperCase();
    if (typeof config.url !== 'string' || !/^https?:\/\//.test(config.url)) {
      throw new PermanentError('config.url doit être une adresse http(s)');
    }
    const url = new URL(config.url);
    const query = (config.query ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      'idempotency-key': ctx.idempotencyKey,
      ...Object.fromEntries(
        Object.entries((config.headers ?? {}) as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ),
      ...authHeaders(ctx),
    };
    let body: string | undefined;
    if (config.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (typeof config.body === 'string') {
        body = config.body;
      } else {
        body = JSON.stringify(config.body);
        headers['content-type'] ??= 'application/json';
      }
    }

    const res = await fetch(url, { method, headers, body, signal: ctx.signal });
    const text = await res.text();
    let parsed: unknown = text;
    if ((res.headers.get('content-type') ?? '').includes('json') && text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const okStatus = Array.isArray(config.okStatus) ? (config.okStatus as number[]) : undefined;
    const ok = okStatus ? okStatus.includes(res.status) : res.ok;
    if (!ok) {
      const message = `HTTP ${res.status} sur ${method} ${url.origin}${url.pathname}`;
      if (res.status >= 500 || res.status === 429 || res.status === 408) throw new Error(message);
      throw new PermanentError(message);
    }
    return { status: res.status, body: parsed };
  },
};
