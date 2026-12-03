import { describe, expect, it } from 'vitest';
import { DefinitionError, validateDefinition } from '../src/definition/validate.js';
import { evaluate, getPath, render } from '../src/engine/expressions.js';
import { loadExample } from './helpers.js';

const connectors = ['log', 'set', 'http', 'email'];

describe('expressions', () => {
  const ctx = { input: { montant: 7_000_000, client: 'Awa', tags: ['pme'] }, steps: { a: { output: { note: '12' } } } };

  it('lit des chemins et refuse les propriétés dangereuses', () => {
    expect(getPath(ctx, 'input.client')).toBe('Awa');
    expect(getPath(ctx, 'input.tags.0')).toBe('pme');
    expect(getPath(ctx, 'input.__proto__')).toBeUndefined();
    expect(getPath(ctx, 'input.constructor')).toBeUndefined();
    expect(getPath(ctx, 'absent.chemin')).toBeUndefined();
  });

  it('garde le type quand le modèle occupe toute la chaîne', () => {
    expect(render('{{ input.montant }}', ctx)).toBe(7_000_000);
    expect(render('Client {{ input.client }} : {{ input.montant }} FCFA', ctx)).toBe('Client Awa : 7000000 FCFA');
    expect(render({ a: ['{{ input.client }}'] }, ctx)).toEqual({ a: ['Awa'] });
    expect(render('{{ absent }}x', ctx)).toBe('x');
  });

  it('évalue les conditions', () => {
    expect(evaluate({ var: 'input.montant', op: 'gt', value: 5_000_000 }, ctx)).toBe(true);
    expect(evaluate({ var: 'steps.a.output.note', op: 'gte', value: 12 }, ctx)).toBe(true);
    expect(evaluate({ var: 'input.client', op: 'in', value: ['Awa', 'Moussa'] }, ctx)).toBe(true);
    expect(evaluate({ var: 'input.tags', op: 'contains', value: 'pme' }, ctx)).toBe(true);
    expect(evaluate({ all: [{ var: 'input.client', op: 'exists' }, { not: { var: 'input.x', op: 'exists' } }] }, ctx)).toBe(true);
    expect(evaluate({ any: [{ var: 'input.montant', op: 'lt', value: 10 }, { var: 'input.client', op: 'eq', value: 'Awa' }] }, ctx)).toBe(true);
    expect(evaluate({ var: 'input.client', op: 'gt', value: 5 }, ctx)).toBe(false);
  });
});

describe('validation des définitions', () => {
  it("accepte l'exemple de validation de crédit", () => {
    const { definition, warnings } = validateDefinition(loadExample('validation-credit'), connectors);
    expect(definition.key).toBe('validation-credit');
    expect(warnings).toEqual([]);
  });

  it('signale les références cassées, connecteurs inconnus et fins inaccessibles', () => {
    const bad = {
      key: 'test',
      name: 'Test',
      start: 'a',
      steps: {
        a: { type: 'action', connector: 'sap', next: 'b' },
        b: { type: 'decision', branches: [{ when: { var: 'x', op: 'eq', value: 1 }, next: 'a' }], default: 'zzz' },
      },
    };
    try {
      validateDefinition(bad, connectors);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DefinitionError);
      const problems = (err as DefinitionError).problems.join('\n');
      expect(problems).toContain('« zzz »');
      expect(problems).toContain('connecteur inconnu « sap »');
    }
  });

  it('refuse un processus sans fin atteignable', () => {
    const loop = {
      key: 'boucle',
      name: 'Boucle',
      start: 'a',
      steps: { a: { type: 'wait', seconds: 1, next: 'a' }, fin: { type: 'end' } },
    };
    expect(() => validateDefinition(loop, connectors)).toThrow(/aucune étape de fin/);
  });

  it('refuse les champs inconnus et les clés invalides', () => {
    expect(() =>
      validateDefinition({ key: 'Majuscules', name: 'x', start: 'a', steps: { a: { type: 'end' } } }, connectors),
    ).toThrow(DefinitionError);
    expect(() =>
      validateDefinition({ key: 'ok', name: 'x', start: 'a', steps: { a: { type: 'end', inconnu: 1 } } }, connectors),
    ).toThrow(DefinitionError);
  });
});
