# Moteur d'automatisation des processus

Moteur d'exécution des processus métier, conçu pour être installé chez chaque client (banques, assurances, services informatiques, administrations). Il exécute des processus décrits en JSON : appels de systèmes, tâches de validation humaine, décisions, délais et escalades. Chaque étape est tracée dans un journal d'audit.

Le dépôt contient le moteur, l'API HTTP, quatre connecteurs et l'outil de conception assistée par l'IA, qui transforme une procédure écrite (Word, PDF, texte) en processus exécutable.

## Démarrage rapide

```bash
cp .env.example .env          # renseigner API_KEY et MASTER_KEY
docker compose up -d --build
curl -H "x-api-key: $API_KEY" -H "content-type: application/json" \
     -X POST localhost:3000/processes --data @examples/validation-credit.json
```

En développement, sans Docker (Node.js 20 ou plus et PostgreSQL 14 ou plus) :

```bash
npm install
export DATABASE_URL=postgres://moteur:moteur@localhost:5432/moteur
npm run dev
```

Les migrations s'appliquent automatiquement au démarrage.

Pour partager une instance PostgreSQL existante sans mélanger les tables, il suffit de faire pointer `DATABASE_URL` vers la base existante et de renseigner `DATABASE_NAME`. Le moteur crée alors sa propre base sur la même instance et l'utilise (l'utilisateur doit avoir le droit `CREATEDB`).

### Déploiement sur Render

Le service est un web service en runtime Docker, avec `/health` comme contrôle de santé, sur une instance Starter au minimum : une instance gratuite s'endort, et les échéances et escalades ne seraient plus traitées. Variables à définir : `DATABASE_URL` (adresse interne de la base), `DATABASE_NAME` si l'instance est partagée, `API_KEY` et `MASTER_KEY`. Render fournit `PORT`.

## Principes de fiabilité

- **Une étape, un passage** : chaque passage sur une étape porte un numéro. Une seule tâche de file peut exister par passage, et seule celle du passage courant fait avancer l'instance.
- **État enregistré avant d'avancer** : la sortie d'une étape et la planification de la suivante sont écrites dans la même transaction. Une panne ne perd aucune instance.
- **Plusieurs workers sans conflit** : la file utilise `FOR UPDATE SKIP LOCKED`. On peut lancer plusieurs processus du moteur sur une ou plusieurs machines.
- **Reprise après panne** : une étape restée « en cours » au-delà du bail (5 minutes par défaut) est remise en file.
- **Pas de doublon chez les tiers** : chaque appel porte un en-tête `Idempotency-Key` identique d'une reprise à l'autre.
- **Reprises progressives** : les erreurs temporaires (5xx, 429, délai dépassé) sont relancées avec un délai qui double. Les erreurs définitives (4xx) passent directement à `onError`.
- **Versions figées** : une instance garde jusqu'au bout la version du processus avec laquelle elle a démarré.
- **Journal d'audit en ajout seul** : la base refuse toute modification ou suppression.
- **Coffre des identifiants** : les secrets sont chiffrés en AES-256-GCM avec la clé `MASTER_KEY` et ne sont jamais renvoyés par l'API.

## Console web

La console est servie par le moteur lui-même, à la racine du service (par exemple `https://moteur-automatisation.onrender.com`). On s'y connecte avec la clé `API_KEY` et son nom, qui est inscrit au journal pour chaque décision. Elle couvre :

- **Tâches à traiter** : les décisions attendues, filtrées par rôle, avec le formulaire et un bouton par issue ;
- **Dossiers** : chaque exécution, avec le parcours (étapes franchies et étape en cours), les données et le journal complet ;
- **Processus en service** : le parcours de chaque processus, et l'ouverture d'un dossier à partir des champs qu'il attend ;
- **Conception** : l'import d'une procédure Word ou PDF, les questions de l'analyse, la validation et la mise en service.

La console est écrite en JavaScript sans dépendance (`public/`). Elle n'utilise jamais `innerHTML` avec des données, et une politique de sécurité de contenu (CSP) stricte s'applique. La clé est conservée dans l'onglet seulement, et effacée à sa fermeture.

## Conception assistée par l'IA

Le cycle va de la procédure au processus en service, et rien n'est déployé sans la signature du responsable :

1. **Import** : `POST /designs` avec un fichier `.docx`, `.pdf`, `.txt` ou `.md` (`filename` + `contentBase64`) ou du texte (`text`).
2. **Anonymisation** : courriels, téléphones, IBAN, numéros de carte et numéros longs (comptes, NINA) sont masqués avant l'envoi au modèle. Les montants et les délais restent lisibles. Pour désactiver ce masquage, passer `anonymize: false`.
3. **Analyse** : le modèle propose une définition, que le moteur valide. Si elle est refusée, les erreurs sont renvoyées au modèle pour correction (trois essais au plus).
4. **Questions** : le modèle signale ce que la procédure ne dit pas. Des contrôles automatiques ajoutent les points bloquants : tâche sans délai, action sans traitement d'erreur, adresse d'API provisoire, courriel sans serveur SMTP.
5. **Réponses** : `POST /designs/:id/answers` enregistre les réponses du métier et fait réviser la définition. On peut aussi écarter une question avec un motif, ou corriger la définition à la main (`PUT /designs/:id/definition`).
6. **Validation** : `POST /designs/:id/validate` exige une définition valide et aucune question ouverte. L'auteur de la signature (`x-actor`) est inscrit au journal. Toute modification ultérieure annule la signature.
7. **Déploiement** : `POST /designs/:id/deploy` publie le processus sur le moteur.

Modèles pris en charge (`.env`) :

| `AI_PROVIDER` | Usage | Variables |
| --- | --- | --- |
| `anthropic` | Claude par API | `ANTHROPIC_API_KEY`, `AI_MODEL` (par défaut `claude-sonnet-5-5`) |
| `openai-compatible` | Modèle hébergé chez le client (Ollama, vLLM, LM Studio) ou service compatible | `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` |

Pour les clients qui refusent toute sortie de données, la seconde option garde la procédure dans leur réseau.

## Format d'un processus

```json
{
  "key": "validation-credit",
  "name": "Validation d'une demande de crédit",
  "triggers": [{ "type": "manual" }, { "type": "webhook" }],
  "start": "verifier-montant",
  "steps": {
    "verifier-montant": {
      "type": "decision",
      "branches": [{ "when": { "var": "input.montant", "op": "gt", "value": 5000000 }, "next": "validation-directeur" }],
      "default": "validation-analyste"
    }
  }
}
```

Exemple complet : [`examples/validation-credit.json`](examples/validation-credit.json).

| Type | Rôle | Champs principaux |
| --- | --- | --- |
| `action` | Appelle un connecteur | `connector`, `config`, `credential`, `next`, `onError`, `retry`, `timeoutSeconds`, `saveAs` |
| `human` | Crée une tâche pour un rôle ou une personne | `title`, `assignee`, `form`, `outcomes`, `deadlineHours`, `onTimeout` |
| `decision` | Choisit la suite selon les données | `branches` (`when`, `next`), `default` |
| `wait` | Attend une durée ou une date | `seconds` ou `until`, `next` |
| `end` | Termine le processus | `result` |

Déclencheurs : `manual` (API), `webhook` (`POST /webhooks/:key`), `interval` (toutes les N minutes).

### Modèles et conditions

Les textes et la configuration acceptent des modèles `{{ chemin }}` :

- `input.*` : données de démarrage ;
- `steps.<étape>.output` : sortie d'une action ;
- `steps.<étape>.outcome` et `steps.<étape>.data` : décision et formulaire d'une tâche humaine ;
- `vars.<nom>` : sortie enregistrée avec `saveAs` ;
- `vars.lastError` : dernière erreur, utile après `onError` ;
- `instance.id`.

Une chaîne réduite à un seul modèle garde le type de la valeur (nombre, objet).

Opérateurs de condition : `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `exists`, `notExists`, combinables avec `all`, `any` et `not`. Aucune expression n'est exécutée comme du code.

## Connecteurs

| Nom | Usage | Identifiant |
| --- | --- | --- |
| `http` | Appel d'API REST | `bearer` (`token`), `basic` (`username`, `password`), `header` (`name`, `value`) |
| `email` | Courriel SMTP | `smtp` (`host`, `port`, `secure`, `user`, `password`, `from`) |
| `set` | Calcul de valeurs à partir des données | — |
| `log` | Trace dans la sortie de l'étape | — |

Pour ajouter un connecteur, il faut implémenter l'interface `Connector` (`src/connectors/types.ts`) puis l'enregistrer dans `src/connectors/index.ts`. Lancer une `PermanentError` empêche les reprises.

## API

Toutes les routes, sauf `/health`, exigent l'en-tête `x-api-key`. L'en-tête `x-actor` indique l'auteur, qui est inscrit au journal d'audit.

| Méthode | Route | Rôle |
| --- | --- | --- |
| GET | `/health` | État du service |
| GET | `/connectors` | Connecteurs disponibles |
| POST | `/processes` | Déployer une définition (nouvelle version) |
| GET | `/processes`, `/processes/:key` | Lister, lire une définition |
| POST | `/processes/:key/start` | Démarrer une instance |
| POST | `/webhooks/:key` | Démarrer depuis un système externe |
| GET | `/instances`, `/instances/:id` | Suivre les instances (avec audit et tâches) |
| POST | `/instances/:id/cancel` | Annuler |
| GET | `/tasks?assignee=…` | Boîte de tâches d'un rôle |
| POST | `/tasks/:id/complete` | Choisir une issue (`outcome`, `data`) |
| GET, PUT, DELETE | `/credentials/:name` | Gérer le coffre |
| POST | `/designs` | Analyser une procédure (brouillon + questions) |
| GET | `/designs`, `/designs/:id` | Lister, lire une conception |
| POST | `/designs/:id/answers` | Répondre aux questions et faire réviser |
| POST | `/designs/:id/questions/:qid/dismiss` | Écarter une question (`reason`) |
| PUT | `/designs/:id/definition` | Corriger la définition à la main |
| POST | `/designs/:id/validate` | Signature du responsable |
| POST | `/designs/:id/deploy` | Publier sur le moteur |

## Tests

```bash
createdb moteur_test   # base dédiée, entièrement vidée à chaque lancement
TEST_DATABASE_URL=postgres://moteur:moteur@localhost:5432/moteur_test npm test
```

Les tests couvrent le processus de crédit de bout en bout, les reprises, l'escalade sur délai, quatre workers en parallèle sans doublon, la reprise après panne, les versions, le planificateur, l'audit, le coffre et l'API. Pour la conception, ils couvrent la lecture de vrais fichiers Word et PDF, l'anonymisation, la boucle de correction, les contrôles automatiques, le cycle réponses, validation et déploiement, et les deux fournisseurs de modèles (avec un modèle simulé).

## Structure

```
src/
  api/server.ts          API HTTP (Fastify)
  connectors/            http, email, set, log
  designer/              conception assistée : extraction, anonymisation, analyse IA, cycle de validation
  db/                    connexion, migrations
  definition/            format des processus et validation
  engine/engine.ts       exécuteur, file de travaux, tâches humaines, planificateur
  engine/expressions.ts  modèles {{ }} et conditions
  engine/vault.ts        coffre des identifiants chiffré
examples/                processus d'exemple
tests/                   tests automatisés
```
