/**
 * Fournisseurs de modèles d'IA. Deux familles :
 *  - Anthropic (Claude) par son API ;
 *  - tout service compatible avec l'API OpenAI (/chat/completions), ce qui couvre
 *    les modèles hébergés chez le client (Ollama, vLLM, LM Studio...).
 */
export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  /** Schéma JSON de la réponse attendue. */
  schema: Record<string, unknown>;
  toolName: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  /** Renvoie l'objet JSON produit par le modèle. */
  generate(req: LlmRequest): Promise<Record<string, unknown>>;
}

export class LlmError extends Error {
  readonly statusCode = 502;
}

const TIMEOUT_MS = 240_000;

export class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic';

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly baseUrl = 'https://api.anthropic.com',
  ) {}

  async generate(req: LlmRequest): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 16000,
        system: req.system,
        messages: req.messages,
        tools: [{ name: req.toolName, description: 'Enregistre le résultat de l\'analyse.', input_schema: req.schema }],
        tool_choice: { type: 'tool', name: req.toolName },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      content?: { type: string; name?: string; input?: Record<string, unknown> }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new LlmError(`API Anthropic ${res.status} : ${body.error?.message ?? 'erreur inconnue'}`);
    const block = body.content?.find((c) => c.type === 'tool_use' && c.name === req.toolName);
    if (!block?.input) throw new LlmError('le modèle n\'a pas renvoyé de résultat structuré');
    return block.input;
  }
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly name = 'openai-compatible';

  constructor(
    private readonly baseUrl: string,
    readonly model: string,
    private readonly apiKey?: string,
  ) {}

  async generate(req: LlmRequest): Promise<Record<string, unknown>> {
    const system = `${req.system}\n\nRéponds uniquement par un objet JSON conforme à ce schéma :\n${JSON.stringify(req.schema)}`;
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: 'system', content: system }, ...req.messages],
        response_format: { type: 'json_object' },
        temperature: 0.1,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      choices?: { message?: { content?: string } }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new LlmError(`API du modèle ${res.status} : ${body.error?.message ?? 'erreur inconnue'}`);
    const content = body.choices?.[0]?.message?.content ?? '';
    return parseJsonObject(content);
  }
}

/** Lit un objet JSON, y compris entouré d'un bloc ```json. */
export function parseJsonObject(text: string): Record<string, unknown> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new LlmError('la réponse du modèle ne contient pas d\'objet JSON');
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    throw new LlmError('la réponse du modèle n\'est pas un JSON valide');
  }
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): LlmProvider | undefined {
  const kind = env.AI_PROVIDER?.trim() || (env.ANTHROPIC_API_KEY ? 'anthropic' : '');
  if (kind === 'anthropic') {
    const key = env.ANTHROPIC_API_KEY?.trim();
    if (!key) throw new Error('AI_PROVIDER=anthropic exige ANTHROPIC_API_KEY');
    return new AnthropicProvider(key, env.AI_MODEL?.trim() || 'claude-sonnet-5-5', env.AI_BASE_URL?.trim() || undefined);
  }
  if (kind === 'openai-compatible') {
    const baseUrl = env.AI_BASE_URL?.trim();
    const model = env.AI_MODEL?.trim();
    if (!baseUrl || !model) throw new Error('AI_PROVIDER=openai-compatible exige AI_BASE_URL et AI_MODEL');
    return new OpenAiCompatibleProvider(baseUrl, model, env.AI_API_KEY?.trim() || undefined);
  }
  if (kind) throw new Error(`AI_PROVIDER inconnu : ${kind} (anthropic ou openai-compatible)`);
  return undefined;
}
