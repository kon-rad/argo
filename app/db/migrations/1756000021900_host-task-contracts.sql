-- Up Migration
-- Worker-owned ticket execution. A card with a row in hc_task_contracts is owned by the host worker: the
-- board's claim function refuses it to every other lane (see board_card_claim below). A card without a row
-- is legacy-owned and nothing here touches it. The board tables themselves gain no columns.
CREATE TABLE hc_task_contracts (
  card_id text PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  kind text NOT NULL,
  kind_version integer NOT NULL CHECK (kind_version > 0),
  contract jsonb NOT NULL,
  contract_digest text NOT NULL CHECK (contract_digest ~ '^[a-f0-9]{64}$'),
  registered_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hc_ticket_attempts (
  id uuid PRIMARY KEY,
  card_id text NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  card_run_id bigint REFERENCES card_runs(id) ON DELETE SET NULL,
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  -- The enrolled machine whose credential claimed the attempt (server-observed), and what the worker reported.
  machine text NOT NULL,
  reported_host text,
  state text NOT NULL CHECK (state IN ('reserved','preparing','running','succeeded','failed','cancelled','unknown')),
  -- The immutable attempt contract: the card's task contract resolved against the registry at claim time.
  contract jsonb NOT NULL,
  contract_digest text NOT NULL CHECK (contract_digest ~ '^[a-f0-9]{64}$'),
  registry_revision text NOT NULL,
  native_session text,
  pid integer,
  failure_phase text CHECK (failure_phase IN ('preparation','execution','delivery')),
  result jsonb,
  artifact_text text,
  artifact_sha256 text,
  -- A receipt that arrived after the attempt was fenced out. Kept as evidence, never applied.
  late_receipts integer NOT NULL DEFAULT 0,
  late_result jsonb,
  deadline_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  prepared_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz
);
-- One open attempt per card: the dispatch owner never holds two at once.
CREATE UNIQUE INDEX hc_ticket_attempts_open ON hc_ticket_attempts(card_id) WHERE state IN ('reserved','preparing','running');
CREATE INDEX hc_ticket_attempts_machine ON hc_ticket_attempts(machine, state);

-- A contract never changes once registered, and cannot be removed once any attempt used it.
CREATE FUNCTION hc_task_contract_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'a task contract is immutable; register a new card'; END IF;
  IF EXISTS (SELECT 1 FROM hc_ticket_attempts WHERE card_id = OLD.card_id) THEN
    RAISE EXCEPTION 'task contract of % has attempts and cannot be removed', OLD.card_id;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER hc_task_contract_frozen BEFORE UPDATE OR DELETE ON hc_task_contracts
  FOR EACH ROW EXECUTE FUNCTION hc_task_contract_frozen();

-- An attempt's contract and identity are fixed; a finished attempt keeps its state.
CREATE FUNCTION hc_ticket_attempt_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.contract IS DISTINCT FROM OLD.contract OR NEW.contract_digest <> OLD.contract_digest
     OR NEW.registry_revision <> OLD.registry_revision OR NEW.card_id <> OLD.card_id
     OR NEW.machine <> OLD.machine OR NEW.generation <> OLD.generation THEN
    RAISE EXCEPTION 'the attempt contract is immutable';
  END IF;
  IF OLD.state IN ('succeeded','failed','cancelled','unknown') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'attempt % already ended as %', OLD.id, OLD.state;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hc_ticket_attempt_frozen BEFORE UPDATE ON hc_ticket_attempts
  FOR EACH ROW EXECUTE FUNCTION hc_ticket_attempt_frozen();

-- board_card_claim, as of board-effective-claim, plus one predicate: a card the host worker owns is claimable
-- only inside the worker's own claim transaction (which sets hc.worker_claim). Every other lane gets nothing.
CREATE OR REPLACE FUNCTION board_card_claim(p_by text, p_runtime text, p_agent text, p_lease_minutes integer, p_board text, p_wakeup bigint DEFAULT NULL, p_task_id text DEFAULT NULL)
RETURNS cards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c org_agents; card cards;
BEGIN
  IF p_by IS NOT NULL THEN
    c := board_caller(p_by);
    IF c.runtime <> 'human' AND NOT ('dispatch' = ANY (c.capabilities)) AND p_agent IS DISTINCT FROM c.name THEN
      RAISE EXCEPTION '% can claim only its own cards', c.name;
    END IF;
  ELSIF org_me() IS NOT NULL THEN
    RAISE EXCEPTION 'board: no caller';
  END IF;
  IF p_runtime IS NULL AND p_agent IS NULL THEN RAISE EXCEPTION 'claim needs a runtime or an agent'; END IF;
  IF NOT board_dispatch_enabled(p_board) THEN
    RETURN NULL;
  END IF;
  SELECT k.* INTO card FROM cards k JOIN org_agents_effective a ON a.name = k.assignee
   WHERE k.status = 'ready' AND a.retired_at IS NULL AND NOT a.paused AND a.runtime NOT IN ('human', 'session')
     AND (p_runtime IS NULL OR a.runtime = p_runtime) AND (p_agent IS NULL OR a.name = p_agent) AND (p_board IS NULL OR k.board_slug = p_board)
     AND (p_task_id IS NULL OR k.id = p_task_id)
     AND (current_setting('hc.worker_claim', true) = 'on' OR NOT EXISTS (SELECT 1 FROM hc_task_contracts t WHERE t.card_id = k.id))
     AND NOT EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id = k.id AND r.finished_at IS NULL)
   ORDER BY k.priority, k.created_at FOR UPDATE OF k SKIP LOCKED LIMIT 1;
  IF card.id IS NULL THEN RETURN NULL; END IF;
  UPDATE cards SET status = 'running', started_at = coalesce(started_at, now()) WHERE id = card.id RETURNING * INTO card;
  INSERT INTO card_runs (card_id, agent_name, runtime, wakeup_id, lease_until)
  SELECT card.id, card.assignee, a.runtime, p_wakeup, now() + make_interval(mins => coalesce(p_lease_minutes, 60)) FROM org_agents_effective a WHERE a.name = card.assignee;
  PERFORM board_event(card.id, 'claimed', coalesce(c.name, card.assignee), json_build_object('agent', card.assignee, 'lease_minutes', coalesce(p_lease_minutes, 60))::jsonb);
  RETURN card;
END
$$;

-- Down Migration
-- Restore the claim function without the owner predicate, then drop the tables.
CREATE OR REPLACE FUNCTION board_card_claim(p_by text, p_runtime text, p_agent text, p_lease_minutes integer, p_board text, p_wakeup bigint DEFAULT NULL, p_task_id text DEFAULT NULL)
RETURNS cards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c org_agents; card cards;
BEGIN
  IF p_by IS NOT NULL THEN
    c := board_caller(p_by);
    IF c.runtime <> 'human' AND NOT ('dispatch' = ANY (c.capabilities)) AND p_agent IS DISTINCT FROM c.name THEN
      RAISE EXCEPTION '% can claim only its own cards', c.name;
    END IF;
  ELSIF org_me() IS NOT NULL THEN
    RAISE EXCEPTION 'board: no caller';
  END IF;
  IF p_runtime IS NULL AND p_agent IS NULL THEN RAISE EXCEPTION 'claim needs a runtime or an agent'; END IF;
  IF NOT board_dispatch_enabled(p_board) THEN
    RETURN NULL;
  END IF;
  SELECT k.* INTO card FROM cards k JOIN org_agents_effective a ON a.name = k.assignee
   WHERE k.status = 'ready' AND a.retired_at IS NULL AND NOT a.paused AND a.runtime NOT IN ('human', 'session')
     AND (p_runtime IS NULL OR a.runtime = p_runtime) AND (p_agent IS NULL OR a.name = p_agent) AND (p_board IS NULL OR k.board_slug = p_board)
     AND (p_task_id IS NULL OR k.id = p_task_id)
     AND NOT EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id = k.id AND r.finished_at IS NULL)
   ORDER BY k.priority, k.created_at FOR UPDATE OF k SKIP LOCKED LIMIT 1;
  IF card.id IS NULL THEN RETURN NULL; END IF;
  UPDATE cards SET status = 'running', started_at = coalesce(started_at, now()) WHERE id = card.id RETURNING * INTO card;
  INSERT INTO card_runs (card_id, agent_name, runtime, wakeup_id, lease_until)
  SELECT card.id, card.assignee, a.runtime, p_wakeup, now() + make_interval(mins => coalesce(p_lease_minutes, 60)) FROM org_agents_effective a WHERE a.name = card.assignee;
  PERFORM board_event(card.id, 'claimed', coalesce(c.name, card.assignee), json_build_object('agent', card.assignee, 'lease_minutes', coalesce(p_lease_minutes, 60))::jsonb);
  RETURN card;
END
$$;
DROP TABLE hc_ticket_attempts;
DROP FUNCTION hc_ticket_attempt_frozen();
DROP TABLE hc_task_contracts;
DROP FUNCTION hc_task_contract_frozen();
