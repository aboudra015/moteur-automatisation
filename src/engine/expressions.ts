import type { Condition } from '../definition/schema.js';

/**
 * Données visibles par les modèles et les conditions d'une instance :
 *  - input    : données de démarrage
 *  - vars     : variables de l'instance (dont les sorties nommées par saveAs)
 *  - steps    : sorties de chaque étape déjà exécutée, par identifiant
 *  - instance : { id, processKey }
 *
 * Aucune expression n'est évaluée comme du code : on ne lit que des chemins
 * (« input.montant », « steps.scoring.output.note ») et des opérateurs fixes.
 */
export type ExpressionContext = Record<string, unknown>;

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

export function getPath(ctx: unknown, path: string): unknown {
  let current: unknown = ctx;
  for (const part of path.split('.').map((p) => p.trim()).filter(Boolean)) {
    if (FORBIDDEN.has(part)) return undefined;
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      current = current[Number(part)];
    } else if (typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, part)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

const WHOLE = /^\s*\{\{\s*([^{}]+?)\s*\}\}\s*$/;
const ANY = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * Remplace les {{ chemin }} par leur valeur.
 * Une chaîne réduite à un seul modèle garde le type de la valeur (nombre, objet...).
 */
export function render<T = unknown>(value: T, ctx: ExpressionContext): T {
  if (typeof value === 'string') {
    const whole = WHOLE.exec(value);
    if (whole) return getPath(ctx, whole[1]) as T;
    return value.replace(ANY, (_m, path: string) => {
      const v = getPath(ctx, path);
      if (v === undefined || v === null) return '';
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => render(v, ctx)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = render(v, ctx);
    return out as T;
  }
  return value;
}

function compareValues(a: unknown, b: unknown): number | undefined {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const na = typeof a === 'string' && a.trim() !== '' ? Number(a) : a;
  const nb = typeof b === 'string' && b.trim() !== '' ? Number(b) : b;
  if (typeof na === 'number' && typeof nb === 'number' && !Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b);
  return undefined;
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const c = compareValues(a, b);
  if (c !== undefined && typeof a !== typeof b) return c === 0;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function evaluate(cond: Condition, ctx: ExpressionContext): boolean {
  if ('all' in cond) return cond.all.every((c) => evaluate(c, ctx));
  if ('any' in cond) return cond.any.some((c) => evaluate(c, ctx));
  if ('not' in cond) return !evaluate(cond.not, ctx);

  const left = getPath(ctx, cond.var);
  const right = render(cond.value, ctx);
  switch (cond.op) {
    case 'exists':
      return left !== undefined && left !== null && left !== '';
    case 'notExists':
      return left === undefined || left === null || left === '';
    case 'eq':
      return looseEqual(left, right);
    case 'neq':
      return !looseEqual(left, right);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const c = compareValues(left, right);
      if (c === undefined) return false;
      return cond.op === 'gt' ? c > 0 : cond.op === 'gte' ? c >= 0 : cond.op === 'lt' ? c < 0 : c <= 0;
    }
    case 'in':
      return Array.isArray(right) && right.some((r) => looseEqual(left, r));
    case 'contains':
      if (Array.isArray(left)) return left.some((l) => looseEqual(l, right));
      if (typeof left === 'string' && right !== undefined && right !== null) return left.includes(String(right));
      return false;
  }
}
