import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Document, Packer, Paragraph } from 'docx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { defaultConnectors } from '../src/connectors/index.js';
import { reviewDefinition } from '../src/designer/analyzer.js';
import { anonymize } from '../src/designer/anonymize.js';
import { DesignService } from '../src/designer/designs.js';
import { extractProcedureText } from '../src/designer/extract.js';
import { AnthropicProvider, OpenAiCompatibleProvider, type LlmProvider, type LlmRequest } from '../src/designer/llm.js';
import { freshDatabase, makeEngine } from './helpers.js';

const PROCEDURE = `PROCÉDURE D'OUVERTURE DE COMPTE PARTICULIER
1. Le chargé de clientèle reçoit le dossier (pièce d'identité, justificatif de domicile, photo).
2. Le chef d'agence vérifie le dossier et valide l'ouverture sous 48 heures.
3. Si le dossier est incomplet, le client est informé par courriel (contact : ouverture@banque.ml, tél. +223 76 12 34 56).
4. Le compte est créé dans le système bancaire.`;

/** Définition que produirait un modèle pour cette procédure. */
function goodDefinition() {
  return {
    key: 'ouverture-compte',
    name: 'Ouverture de compte particulier',
    triggers: [{ type: 'manual' }],
    start: 'verification',
    steps: {
      verification: {
        type: 'human',
        title: 'Vérifier le dossier de {{ input.client }}',
        assignee: 'chef-agence',
        outcomes: { valider: 'creation', completer: 'relance' },
        deadlineHours: 48,
      },
      relance: {
        type: 'action',
        connector: 'log',
        config: { message: 'Dossier incomplet signalé à {{ input.email }}' },
        next: 'fin-incomplet',
      },
      creation: {
        type: 'action',
        connector: 'http',
        config: { method: 'POST', url: 'A_PRECISER', body: { client: '{{ input.client }}' } },
        next: 'fin-ouvert',
      },
      'fin-ouvert': { type: 'end', result: 'ouvert' },
      'fin-incomplet': { type: 'end', result: 'incomplet' },
    },
  };
}

/** Modèle simulé : renvoie les réponses prévues dans l'ordre et garde les requêtes reçues. */
class ScriptedProvider implements LlmProvider {
  readonly name = 'simule';
  readonly model = 'test';
  requests: LlmRequest[] = [];
  constructor(private readonly replies: Record<string, unknown>[]) {}
  async generate(req: LlmRequest) {
    this.requests.push(structuredClone(req));
    const next = this.replies.shift();
    if (!next) throw new Error('plus de réponse prévue');
    return structuredClone(next);
  }
}

let pool: pg.Pool;

beforeAll(async () => {
  pool = await freshDatabase();
});

afterAll(async () => {
  await pool.end();
});

describe('extraction et anonymisation', () => {
  it('lit un fichier Word (.docx)', async () => {
    const doc = new Document({ sections: [{ children: PROCEDURE.split('\n').map((l) => new Paragraph(l)) }] });
    const buffer = await Packer.toBuffer(doc);
    const text = await extractProcedureText('procedure.docx', buffer);
    expect(text).toContain('Le chef d\'agence vérifie le dossier');
  });

  it('lit un PDF texte', async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const page = pdf.addPage();
    page.drawText('Procedure de remboursement : le caissier verifie la quittance puis transmet au controleur.', { x: 30, y: 700, size: 10, font });
    const text = await extractProcedureText('procedure.pdf', Buffer.from(await pdf.save()));
    expect(text).toContain('le caissier verifie la quittance');
  });

  it('refuse les formats non pris en charge et les documents vides', async () => {
    await expect(extractProcedureText('vieux.doc', Buffer.from('x'))).rejects.toThrow(/docx/);
    await expect(extractProcedureText('vide.txt', Buffer.from('   '))).rejects.toThrow(/presque pas de texte/);
  });

  it('masque courriels, téléphones et comptes mais garde montants et délais', () => {
    const { text, counts } = anonymize(
      'Écrire à ouverture@banque.ml ou appeler le +223 76 12 34 56. Compte ML13 3010 0000 0012 3456 7890 12. Plafond 5 000 000 FCFA sous 48 heures.',
    );
    expect(text).not.toContain('banque.ml');
    expect(text).not.toContain('76 12 34 56');
    expect(text).not.toContain('ML13');
    expect(text).toContain('5 000 000 FCFA sous 48 heures');
    expect(counts).toEqual({ COURRIEL: 1, IBAN: 1, TELEPHONE: 1 });
  });
});

describe('contrôles automatiques', () => {
  it("signale délais manquants, absence de traitement d'erreur et adresses provisoires", () => {
    const def = goodDefinition() as any;
    delete def.steps.verification.deadlineHours;
    const ids = reviewDefinition(def).map((q) => q.id);
    expect(ids).toEqual([
      'controle-verification-delai',
      'controle-relance-erreur',
      'controle-creation-erreur',
      'controle-creation-adresse',
    ]);
  });
});

describe('cycle de conception', () => {
  it('analyse, corrige une définition refusée, intègre les réponses, valide et déploie', async () => {
    const broken = goodDefinition() as any;
    broken.steps.verification.outcomes.valider = 'creer-compte'; // étape inexistante
    const fixed = goodDefinition();
    const revised = goodDefinition() as any;
    revised.steps.creation.config.url = 'https://sib.banque.test/api/comptes';
    revised.steps.creation.onError = 'manuel';
    revised.steps.relance.onError = 'manuel';
    revised.steps.manuel = { type: 'human', title: 'Créer le compte à la main', assignee: 'back-office', outcomes: { fait: 'fin-ouvert' }, deadlineHours: 8 };

    const provider = new ScriptedProvider([
      { definition: broken, questions: [], assumptions: [] },
      {
        definition: fixed,
        inputs: [{ name: 'client', description: 'Nom du client' }],
        questions: [{ id: 'q1', question: 'Le justificatif de domicile peut-il dater de plus de 3 mois ?', why: 'Règle absente' }],
        assumptions: ['Adresse du SIB inconnue : A_PRECISER'],
      },
      { definition: revised, questions: [], assumptions: [] },
    ]);
    const { engine } = makeEngine(pool);
    const service = new DesignService(pool, engine, defaultConnectors(), provider);

    // 1. Analyse : premier essai refusé par le moteur, second accepté.
    const design = await service.create({ title: 'Ouverture de compte', text: PROCEDURE }, 'consultant');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].messages.at(-1)!.content).toContain('« creer-compte »');
    expect(design.problems).toEqual([]);
    expect(design.status).toBe('draft');

    // Rien de personnel n'est parti chez le modèle.
    const sent = provider.requests[0].messages[0].content;
    expect(sent).not.toContain('ouverture@banque.ml');
    expect(sent).not.toContain('76 12 34 56');
    expect(sent).toContain('[COURRIEL_1]');

    // Question du modèle + contrôles automatiques (adresse provisoire, erreurs non traitées).
    const ids = design.questions.map((q) => q.id);
    expect(ids).toContain('ia-1');
    expect(ids).toContain('controle-creation-adresse');
    expect(ids).toContain('controle-creation-erreur');

    // 2. Validation impossible tant que des questions sont ouvertes.
    await expect(service.validate(design.id, 'chef-agence.kone')).rejects.toThrow(/sans réponse/);
    await expect(service.deploy(design.id, 'chef-agence.kone')).rejects.toThrow(/validée/);

    // 3. Réponses du métier → révision par le modèle.
    const answers = Object.fromEntries(design.questions.map((q) => [q.id, `Réponse à ${q.id}`]));
    answers['controle-creation-adresse'] = 'https://sib.banque.test/api/comptes';
    const after = await service.answer(design.id, answers, 'chef-agence.kone');
    const revisionPrompt = provider.requests[2].messages[0].content;
    expect(revisionPrompt).toContain('RÉPONSES DU RESPONSABLE');
    expect(revisionPrompt).toContain('https://sib.banque.test/api/comptes');
    expect(after.revision).toBe(2);
    expect(after.questions.every((q) => q.answer)).toBe(true);
    expect((after.definition as any).steps.creation.config.url).toBe('https://sib.banque.test/api/comptes');

    // 4. Signature puis déploiement.
    const validated = await service.validate(design.id, 'chef-agence.kone');
    expect(validated.validated_by).toBe('chef-agence.kone');
    const deployed = await service.deploy(design.id, 'consultant');
    expect(deployed.status).toBe('deployed');
    expect(deployed.deployed_key).toBe('ouverture-compte');

    // 5. Le processus déployé tourne sur le moteur.
    const inst = await engine.start('ouverture-compte', { client: 'Awa', email: 'awa@x.ml' }, 'guichet');
    await engine.runUntilIdle();
    const [task] = (await engine.listTasks({ instanceId: inst.id })) as any[];
    expect(task.outcomes).toEqual(['valider', 'completer']);

    // Journal : chaque étape de conception est tracée avec son auteur.
    const { rows } = await pool.query(`SELECT actor, event FROM audit_log WHERE event LIKE 'design.%' ORDER BY id`);
    expect(rows.map((r) => r.event)).toEqual(['design.created', 'design.revised', 'design.validated', 'design.deployed']);
    expect(rows[2].actor).toBe('chef-agence.kone');

    await expect(service.answer(design.id, {}, 'x')).rejects.toThrow(/déjà déployée/);
  });

  it('garde la définition et ses problèmes quand le modèle échoue trois fois', async () => {
    const bad = { key: 'x', name: 'x', start: 'nulle-part', steps: { fin: { type: 'end' } } };
    const provider = new ScriptedProvider([1, 2, 3].map(() => ({ definition: bad, questions: [], assumptions: [] })));
    const service = new DesignService(pool, makeEngine(pool).engine, defaultConnectors(), provider);
    const design = await service.create({ title: 'Mauvais', text: PROCEDURE }, 'consultant');
    expect(provider.requests).toHaveLength(3);
    expect(design.problems[0]).toContain('nulle-part');
    await expect(service.validate(design.id, 'chef')).rejects.toThrow(/définition invalide/);

    // Une correction manuelle valide la définition ; les contrôles automatiques sont refaits.
    const edited = await service.updateDefinition(design.id, goodDefinition(), 'integrateur');
    expect(edited.problems).toEqual([]);
    expect(edited.questions.some((q) => q.id === 'controle-creation-adresse')).toBe(true);
  });

  it('une modification après validation annule la signature', async () => {
    const provider = new ScriptedProvider([{ definition: { ...goodDefinition(), key: 'resignature' }, questions: [], assumptions: [] }]);
    const service = new DesignService(pool, makeEngine(pool).engine, defaultConnectors(), provider);
    const design = await service.create({ title: 'Signature', text: PROCEDURE }, 'consultant');
    for (const q of design.questions) await service.dismiss(design.id, q.id, 'traité hors outil', 'chef');
    expect((await service.validate(design.id, 'chef')).status).toBe('validated');
    const edited = await service.updateDefinition(design.id, { ...goodDefinition(), key: 'resignature', name: 'Autre nom' }, 'integrateur');
    expect(edited.status).toBe('draft');
    expect(edited.validated_by).toBeNull();
  });

  it("l'API expose le cycle et renvoie 503 sans modèle configuré", async () => {
    const { engine } = makeEngine(pool);
    const noAi = buildServer({ engine, connectors: defaultConnectors(), designs: new DesignService(pool, engine, defaultConnectors()) });
    const res = await noAi.inject({ method: 'POST', url: '/designs', payload: { title: 'x', text: PROCEDURE } });
    expect(res.statusCode).toBe(503);

    const provider = new ScriptedProvider([{ definition: { ...goodDefinition(), key: 'via-api' }, questions: [], assumptions: [] }]);
    const app = buildServer({ engine, connectors: defaultConnectors(), designs: new DesignService(pool, engine, defaultConnectors(), provider) });
    const doc = new Document({ sections: [{ children: PROCEDURE.split('\n').map((l) => new Paragraph(l)) }] });
    const created = await app.inject({
      method: 'POST',
      url: '/designs',
      headers: { 'x-actor': 'consultant' },
      payload: { title: 'Depuis Word', filename: 'ouverture.docx', contentBase64: (await Packer.toBuffer(doc)).toString('base64') },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body.source_name).toBe('ouverture.docx');
    expect(body.source_text).toContain('[COURRIEL_1]');
    const validate = await app.inject({ method: 'POST', url: `/designs/${body.id}/validate` });
    expect(validate.statusCode).toBe(409);
  });
});

describe('fournisseurs de modèles', () => {
  async function fakeApi(reply: unknown) {
    const seen: { url?: string; headers?: any; body?: any } = {};
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        Object.assign(seen, { url: req.url, headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
  }

  const req: LlmRequest = { system: 'sys', messages: [{ role: 'user', content: 'procédure' }], schema: { type: 'object' }, toolName: 'proposer_processus' };

  it("Anthropic : impose l'outil et lit son résultat", async () => {
    const api = await fakeApi({ content: [{ type: 'tool_use', name: 'proposer_processus', input: { definition: { key: 'a' } } }] });
    const out = await new AnthropicProvider('cle', 'claude-sonnet-5-5', api.url).generate(req);
    api.close();
    expect(out).toEqual({ definition: { key: 'a' } });
    expect(api.seen.url).toBe('/v1/messages');
    expect(api.seen.headers['x-api-key']).toBe('cle');
    expect(api.seen.body.tool_choice).toEqual({ type: 'tool', name: 'proposer_processus' });
  });

  it('compatible OpenAI (modèle local) : lit un JSON même entouré de ```', async () => {
    const api = await fakeApi({ choices: [{ message: { content: 'Voici :\n```json\n{"definition":{"key":"b"}}\n```' } }] });
    const out = await new OpenAiCompatibleProvider(`${api.url}/v1`, 'qwen').generate(req);
    api.close();
    expect(out).toEqual({ definition: { key: 'b' } });
    expect(api.seen.url).toBe('/v1/chat/completions');
    expect(api.seen.body.messages[0].content).toContain('schéma');
  });
});
