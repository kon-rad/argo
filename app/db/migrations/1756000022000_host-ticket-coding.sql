-- Up Migration
-- Coding tickets. An attempt of a coding contract freezes the builder policy resolved from the registry at claim
-- time, the head a correction builds on and its round. A finished coding attempt is a proposal: the card waits in
-- `review` for an independent decision, and only that decision (never the builder) can close the card.
ALTER TABLE hc_ticket_attempts ADD COLUMN coding_policy jsonb;
ALTER TABLE hc_ticket_attempts ADD COLUMN prior_head text CHECK (prior_head ~ '^[a-f0-9]{40}$');
ALTER TABLE hc_ticket_attempts ADD COLUMN round integer NOT NULL DEFAULT 0 CHECK (round >= 0);

CREATE TABLE hc_coding_decisions (
  attempt uuid PRIMARY KEY REFERENCES hc_ticket_attempts(id) ON DELETE CASCADE,
  card_id text NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('approved','rejected')),
  -- The exact commit that was judged. A decision about another head is refused.
  head text NOT NULL CHECK (head ~ '^[a-f0-9]{40}$'),
  decided_by text NOT NULL,
  note text NOT NULL DEFAULT '',
  -- Approval only: where the change landed, as recorded by the person who merged it. The engine never merges.
  merge_receipt jsonb,
  decided_at timestamptz NOT NULL DEFAULT now()
);

-- The attempt contract stays fixed, and so does the coding policy, the head and the round.
CREATE OR REPLACE FUNCTION hc_ticket_attempt_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.contract IS DISTINCT FROM OLD.contract OR NEW.contract_digest <> OLD.contract_digest
     OR NEW.registry_revision <> OLD.registry_revision OR NEW.card_id <> OLD.card_id
     OR NEW.machine <> OLD.machine OR NEW.generation <> OLD.generation
     OR NEW.coding_policy IS DISTINCT FROM OLD.coding_policy OR NEW.prior_head IS DISTINCT FROM OLD.prior_head
     OR NEW.round <> OLD.round THEN
    RAISE EXCEPTION 'the attempt contract is immutable';
  END IF;
  IF OLD.state IN ('succeeded','failed','cancelled','unknown') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'attempt % already ended as %', OLD.id, OLD.state;
  END IF;
  RETURN NEW;
END $$;

-- A decision is a record, not a draft.
CREATE FUNCTION hc_coding_decision_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a coding decision is final';
END $$;
CREATE TRIGGER hc_coding_decision_frozen BEFORE UPDATE OR DELETE ON hc_coding_decisions
  FOR EACH ROW EXECUTE FUNCTION hc_coding_decision_frozen();

-- Builder never self-approves. A card with a coding contract can reach `done` only inside a decision transaction
-- (TicketService.decide sets hc.coding_decision). Every other lane, including board_card_finish and board_card_move
-- called by the builder, is refused here, where it cannot be raced.
CREATE FUNCTION hc_coding_card_done() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'done' AND OLD.status IS DISTINCT FROM 'done'
     AND EXISTS (SELECT 1 FROM hc_task_contracts t WHERE t.card_id = NEW.id AND t.kind = 'coding')
     AND current_setting('hc.coding_decision', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'a coding card is closed only by an independent decision on its pull request';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hc_coding_card_done BEFORE UPDATE OF status ON cards
  FOR EACH ROW EXECUTE FUNCTION hc_coding_card_done();

-- Down Migration
DROP TRIGGER hc_coding_card_done ON cards;
DROP FUNCTION hc_coding_card_done();
DROP TABLE hc_coding_decisions;
DROP FUNCTION hc_coding_decision_frozen();
CREATE OR REPLACE FUNCTION hc_ticket_attempt_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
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
ALTER TABLE hc_ticket_attempts DROP COLUMN round, DROP COLUMN prior_head, DROP COLUMN coding_policy;
