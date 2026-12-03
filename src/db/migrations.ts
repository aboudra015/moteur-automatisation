/**
 * Migrations SQL, appliquées dans l'ordre et une seule fois.
 * Ne jamais modifier une migration déjà publiée : en ajouter une nouvelle.
 */
export const migrations: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'schema-initial',
    sql: `
CREATE TABLE process_definitions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key         text NOT NULL,
  version     integer NOT NULL,
  name        text NOT NULL,
  definition  jsonb NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key, version)
);

CREATE TABLE instances (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  definition_id  uuid NOT NULL REFERENCES process_definitions(id),
  process_key    text NOT NULL,
  status         text NOT NULL CHECK (status IN ('running','waiting','completed','failed','cancelled')),
  current_step   text,
  seq            integer NOT NULL DEFAULT 0,
  input          jsonb NOT NULL DEFAULT '{}'::jsonb,
  vars           jsonb NOT NULL DEFAULT '{"steps":{}}'::jsonb,
  error          jsonb,
  started_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  ended_at       timestamptz
);
CREATE INDEX instances_process_status ON instances (process_key, status);

CREATE TABLE human_tasks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id   uuid NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  step_id       text NOT NULL,
  seq           integer NOT NULL,
  title         text NOT NULL,
  description   text,
  assignee      text NOT NULL,
  form          jsonb NOT NULL DEFAULT '[]'::jsonb,
  outcomes      text[] NOT NULL,
  status        text NOT NULL CHECK (status IN ('open','completed','expired','cancelled')),
  outcome       text,
  data          jsonb,
  completed_by  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  due_at        timestamptz,
  completed_at  timestamptz
);
CREATE INDEX human_tasks_assignee_open ON human_tasks (assignee) WHERE status = 'open';

CREATE TABLE jobs (
  id           bigserial PRIMARY KEY,
  instance_id  uuid NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('step','timeout')),
  step_id      text NOT NULL,
  seq          integer NOT NULL,
  task_id      uuid REFERENCES human_tasks(id) ON DELETE CASCADE,
  attempt      integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed','cancelled')),
  run_at       timestamptz NOT NULL DEFAULT now(),
  locked_at    timestamptz,
  locked_by    text,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at, id) WHERE status = 'pending';
CREATE INDEX jobs_running ON jobs (locked_at) WHERE status = 'running';
-- Une seule exécution d'étape par passage (seq) : garantit l'absence de doublon.
CREATE UNIQUE INDEX jobs_one_step_per_seq ON jobs (instance_id, seq) WHERE kind = 'step';

CREATE TABLE credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  type        text NOT NULL,
  iv          bytea NOT NULL,
  tag         bytea NOT NULL,
  ciphertext  bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE schedules (
  process_key       text PRIMARY KEY,
  interval_minutes  integer NOT NULL CHECK (interval_minutes >= 1),
  next_run_at       timestamptz NOT NULL,
  enabled           boolean NOT NULL DEFAULT true
);

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  instance_id  uuid,
  at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor        text NOT NULL,
  event        text NOT NULL,
  data         jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_instance ON audit_log (instance_id, id);

-- Le journal d'audit est en ajout seul : toute modification ou suppression est refusée.
CREATE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log est en ajout seul';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_immutable();
`,
  },
  {
    version: 2,
    name: 'definition-source-et-conception',
    sql: `
-- jsonb réordonne les clés des objets : on garde aussi le texte d'origine,
-- pour que les issues d'une tâche restent dans l'ordre écrit par le concepteur.
ALTER TABLE process_definitions ADD COLUMN source text;

-- Brouillons produits par l'outil de conception (analyse IA des procédures).
CREATE TABLE designs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title           text NOT NULL,
  source_name     text,
  source_text     text NOT NULL,
  anonymized      boolean NOT NULL,
  status          text NOT NULL CHECK (status IN ('draft','validated','deployed')),
  definition      text,
  problems        jsonb NOT NULL DEFAULT '[]'::jsonb,
  questions       jsonb NOT NULL DEFAULT '[]'::jsonb,
  assumptions     jsonb NOT NULL DEFAULT '[]'::jsonb,
  model           text,
  revision        integer NOT NULL DEFAULT 1,
  created_by      text NOT NULL,
  validated_by    text,
  validated_at    timestamptz,
  deployed_key    text,
  deployed_version integer,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
`,
  },
];
