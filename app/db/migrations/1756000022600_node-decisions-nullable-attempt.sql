-- Up Migration
-- Allow pre-claim approval decisions in node_decisions (where no attempt exists yet).

ALTER TABLE node_decisions
  ALTER COLUMN attempt_id DROP NOT NULL;

-- Down Migration
-- Forward only. Preserve all decision records.
