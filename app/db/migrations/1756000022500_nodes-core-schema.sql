-- Up Migration
-- Core nodes feature unified schema: identity, pairing, live probes, work queue, attempts, artifacts, locks, and decisions.
-- Existing hc_* pilot tables are preserved during rollout for backwards compatibility.

CREATE TABLE IF NOT EXISTS node_registry_revisions (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  revision TEXT NOT NULL,
  base_revision TEXT,
  snapshot JSONB NOT NULL,
  applied_by TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, revision)
);

CREATE TABLE IF NOT EXISTS node_pairings (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  machine_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  poll_token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  approved_by TEXT,
  approved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS node_credentials (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  machine_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS node_host_probes (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  machine_id TEXT NOT NULL,
  registry_revision TEXT NOT NULL,
  tools JSONB NOT NULL DEFAULT '{}'::jsonb,
  credentials JSONB NOT NULL DEFAULT '{}'::jsonb,
  probed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, machine_id)
);

CREATE TABLE IF NOT EXISTS node_jobs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  type TEXT NOT NULL,
  subtype TEXT NOT NULL,
  schema_version INT NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_actor TEXT NOT NULL,
  source_host TEXT,
  card_id TEXT,
  target_machine TEXT,
  requirements JSONB NOT NULL,
  effect_class TEXT NOT NULL,
  payload JSONB NOT NULL,
  state TEXT NOT NULL,
  approval_mode TEXT NOT NULL DEFAULT 'auto',
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, source_actor, idempotency_key)
);

CREATE INDEX IF NOT EXISTS node_jobs_queued_idx
  ON node_jobs (workspace_id, created_at)
  WHERE state = 'queued';

CREATE TABLE IF NOT EXISTS node_attempts (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES node_jobs(id),
  workspace_id TEXT NOT NULL DEFAULT 'default',
  machine_id TEXT NOT NULL,
  generation INT NOT NULL,
  registry_revision TEXT NOT NULL,
  state TEXT NOT NULL,
  failure_phase TEXT,
  pid INT,
  runtime TEXT,
  native_session TEXT,
  policy_snapshot JSONB,
  result JSONB,
  deadline_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (item_id, generation)
);

CREATE TABLE IF NOT EXISTS node_attempt_events (
  id BIGSERIAL PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES node_attempts(id),
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  detail JSONB
);

CREATE TABLE IF NOT EXISTS node_artifacts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  item_id TEXT,
  attempt_id TEXT,
  slot TEXT,
  bytes INT NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS node_agent_tokens (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES node_attempts(id),
  token_hash TEXT NOT NULL UNIQUE,
  persona TEXT NOT NULL,
  host_id TEXT NOT NULL,
  scopes JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS node_write_locks (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  root_path TEXT NOT NULL,
  attempt_id TEXT NOT NULL REFERENCES node_attempts(id),
  PRIMARY KEY (workspace_id, root_path)
);

CREATE TABLE IF NOT EXISTS node_decisions (
  id BIGSERIAL PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES node_jobs(id),
  attempt_id TEXT NOT NULL REFERENCES node_attempts(id),
  decision TEXT NOT NULL,
  head TEXT,
  note TEXT,
  actor TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Down Migration
-- Forward only. Preserve all node execution evidence and schema additions.
