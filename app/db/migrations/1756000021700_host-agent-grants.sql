-- Up Migration
ALTER TABLE hc_tokens ADD COLUMN last_seen_at timestamptz;
CREATE TABLE hc_agent_grants (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  board_token_id bigint REFERENCES board_tokens(id) ON DELETE CASCADE,
  machine_token_hash text REFERENCES hc_tokens(token_hash) ON DELETE CASCADE,
  CHECK (num_nonnulls(board_token_id,machine_token_hash)=1),
  card_run_id bigint NOT NULL REFERENCES card_runs(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX hc_grant_run ON hc_agent_grants(card_run_id);
CREATE TABLE hc_ticket_hosts (
  card_run_id bigint PRIMARY KEY REFERENCES card_runs(id) ON DELETE CASCADE,
  machine text NOT NULL
);
CREATE INDEX hc_ticket_host_machine ON hc_ticket_hosts(machine);
-- Keep ticket and attempt provenance even after the grant expires or is revoked.
ALTER TABLE hc_requests ADD COLUMN grant_id uuid, ADD COLUMN parent_ticket text,
  ADD COLUMN parent_run_id bigint, ADD COLUMN requester text NOT NULL DEFAULT 'owner',
  ADD COLUMN failure_before_claim text, ADD COLUMN started_at timestamptz, ADD COLUMN finished_at timestamptz;
CREATE INDEX hc_request_ticket ON hc_requests(parent_ticket,created_at);
ALTER TABLE hc_artifacts ADD COLUMN caller_id text NOT NULL DEFAULT 'owner';
CREATE VIEW hc_live_agent_grants AS
  SELECT g.id,g.token_hash,g.expires_at,r.id AS run_id,r.card_id AS ticket,r.agent_name AS agent
  FROM hc_agent_grants g
  JOIN card_runs r ON r.id=g.card_run_id
  JOIN cards c ON c.id=r.card_id AND c.assignee=r.agent_name AND c.status='running'
  JOIN org_agents a ON a.name=r.agent_name AND a.retired_at IS NULL
  WHERE r.finished_at IS NULL AND r.lease_until>now() AND g.expires_at>now()
  AND (EXISTS (SELECT 1 FROM board_tokens b WHERE b.id=g.board_token_id
               AND b.revoked_at IS NULL AND b.agent_name=r.agent_name FOR SHARE OF b)
       OR EXISTS (SELECT 1 FROM hc_tokens t JOIN hc_ticket_hosts h ON t.machine=h.machine
                  WHERE h.card_run_id=r.id AND t.token_hash=g.machine_token_hash FOR SHARE OF h));
-- Down Migration
DROP VIEW hc_live_agent_grants;
ALTER TABLE hc_artifacts DROP COLUMN caller_id;
ALTER TABLE hc_requests DROP COLUMN grant_id,DROP COLUMN parent_ticket,DROP COLUMN parent_run_id,
  DROP COLUMN requester,DROP COLUMN failure_before_claim,DROP COLUMN started_at,DROP COLUMN finished_at;
DROP TABLE hc_ticket_hosts,hc_agent_grants;
ALTER TABLE hc_tokens DROP COLUMN last_seen_at;
