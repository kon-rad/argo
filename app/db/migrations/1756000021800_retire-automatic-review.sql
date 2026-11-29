-- Automatic PR review, correction, merge and deployment are retired.
-- Historical migrations remain immutable; this forward migration removes their live objects.
-- migrate:up
DO $$
DECLARE item record;
BEGIN
  FOR item IN
    SELECT n.nspname AS schema_name, c.relname AS table_name, t.tgname AS trigger_name
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND (t.tgname LIKE 'review_%' OR t.tgname LIKE 'cards_review_%')
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I CASCADE', item.trigger_name, item.schema_name, item.table_name);
  END LOOP;

  FOR item IN
    SELECT n.nspname AS schema_name, p.proname AS function_name,
           pg_get_function_identity_arguments(p.oid) AS arguments
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname LIKE 'review_%'
  LOOP
    EXECUTE format('DROP FUNCTION IF EXISTS %I.%I(%s) CASCADE', item.schema_name, item.function_name, item.arguments);
  END LOOP;
END $$;

DROP TABLE IF EXISTS review_owner_history_archives CASCADE;
DROP TABLE IF EXISTS review_history_retry_clock CASCADE;
DROP TABLE IF EXISTS review_owner_supersedes CASCADE;
DROP TABLE IF EXISTS review_owner_merges CASCADE;
DROP TABLE IF EXISTS review_corrections CASCADE;
DROP TABLE IF EXISTS review_feedback CASCADE;
DROP TABLE IF EXISTS review_launches CASCADE;
DROP TABLE IF EXISTS review_attempts CASCADE;
DROP TABLE IF EXISTS review_jobs CASCADE;
DROP TABLE IF EXISTS review_policy CASCADE;
ALTER TABLE cards DROP COLUMN IF EXISTS review_enforced;

CREATE OR REPLACE FUNCTION board_dependency_satisfied(p_id text, p_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT p_status IN ('done', 'archived')
$$;
REVOKE ALL ON FUNCTION board_dependency_satisfied(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION board_card_move(p_by text, p_card text, p_status text, p_note text, p_block_kind text, p_rounds integer)
RETURNS cards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c org_agents; card cards; was text;
BEGIN
  c := board_caller(p_by);
  SELECT * INTO card FROM cards WHERE id = p_card FOR UPDATE;
  IF card.id IS NULL THEN RAISE EXCEPTION 'no card %', p_card; END IF;
  IF c.runtime <> 'human' AND NOT ('dispatch' = ANY (c.capabilities)) THEN
    IF card.assignee IS DISTINCT FROM c.name THEN RAISE EXCEPTION '% can''t move %''s card', c.name, card.assignee; END IF;
    IF p_status IN ('done', 'archived') THEN RAISE EXCEPTION 'finish the card (cli-board finish) instead of moving it to %', p_status; END IF;
  END IF;
  IF card.status = 'running' AND p_status <> 'running' AND EXISTS (SELECT 1 FROM card_runs WHERE card_id = p_card AND finished_at IS NULL) THEN
    UPDATE card_runs SET finished_at = now(), outcome = 'partial' WHERE card_id = p_card AND finished_at IS NULL;
  END IF;
  was := card.status;
  UPDATE cards SET status = p_status,
         started_at = CASE WHEN p_status = 'running' THEN coalesce(started_at, now()) ELSE started_at END,
         completed_at = CASE WHEN p_status = 'done' THEN coalesce(completed_at, now()) ELSE completed_at END,
         block_kind = CASE WHEN p_status = 'blocked' THEN coalesce(p_block_kind, block_kind, 'other')
                           WHEN p_status IN ('ready', 'todo', 'running', 'done') THEN NULL ELSE block_kind END,
         block_reason = CASE WHEN p_status = 'blocked' THEN coalesce(p_note, block_reason)
                             WHEN p_status IN ('ready', 'todo', 'running', 'done') THEN NULL ELSE block_reason END,
         rounds = coalesce(p_rounds, rounds)
   WHERE id = p_card RETURNING * INTO card;
  PERFORM board_event(p_card, 'moved', c.name, json_build_object('from', was, 'to', p_status, 'note', p_note)::jsonb);
  IF p_status = 'ready' THEN PERFORM board_wake(p_card); END IF;
  RETURN card;
END
$$;
GRANT EXECUTE ON FUNCTION board_card_move(text, text, text, text, text, integer) TO sb_org;

-- sb_review_worker is a cluster-wide role and may still own objects in another database.
-- Removing its database objects above leaves it without this subsystem's privileges. A deployment
-- operator may drop the inert role only after every database in the cluster has applied this migration.

-- migrate:down
-- Irreversible by design. Recreating privileged review state without its original evidence is unsafe.
SELECT 1;
