# Moteur d'automatisation des processus

Moteur d'exécution des processus métier, conçu pour être installé chez chaque client (banques, assurances, services informatiques, administrations). Il exécute des processus décrits en JSON : appels de systèmes, tâches de validation humaine, décisions, délais et escalades. Chaque étape est tracée dans un journal d'audit.

Cette première version contient le moteur, l'API HTTP et quatre connecteurs. L'outil de conception assisté par l'IA, qui produira les définitions à partir des procédures, viendra ensuite.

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

## Tests

```bash
createdb moteur_test   # base dédiée, entièrement vidée à chaque lancement
TEST_DATABASE_URL=postgres://moteur:moteur@localhost:5432/moteur_test npm test
```

Les tests couvrent le processus de crédit de bout en bout, les reprises, l'escalade sur délai, quatre workers en parallèle sans doublon, la reprise après panne, les versions, le planificateur, l'audit, le coffre et l'API.

## Structure

```
src/
  api/server.ts          API HTTP (Fastify)
  connectors/            http, email, set, log
  db/                    connexion, migrations
  definition/            format des processus et validation
  engine/engine.ts       exécuteur, file de travaux, tâches humaines, planificateur
  engine/expressions.ts  modèles {{ }} et conditions
  engine/vault.ts        coffre des identifiants chiffré
examples/                processus d'exemple
tests/                   tests automatisés
```
