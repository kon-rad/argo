-- Up Migration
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
     AND (k.contract->>'runOn') IS NOT DISTINCT FROM nullif(current_setting('board.claim_machine', true), '')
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
CREATE OR REPLACE FUNCTION board_wake(p_card text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE c cards; a org_agents; runs integer;
BEGIN
  SELECT * INTO c FROM cards WHERE id = p_card;
  IF c.assignee IS NULL OR c.contract ? 'runOn' THEN RETURN; END IF;
  SELECT * INTO a FROM org_agents WHERE name = c.assignee;
  IF a.runtime IN ('human', 'session') OR a.retired_at IS NOT NULL THEN RETURN; END IF;
  SELECT count(*) INTO runs FROM org_wakeups WHERE agent_name = a.name AND reason = 'task' AND ref = p_card AND done_at > now() - interval '24 hours';
  IF runs > 2 THEN RETURN; END IF;
  INSERT INTO org_wakeups (agent_name, reason, ref) VALUES (a.name, 'task', p_card)
  ON CONFLICT (agent_name, reason, ref) WHERE done_at IS NULL DO NOTHING;
END
$$;

CREATE OR REPLACE FUNCTION board_card_assign(p_by text, p_card text, p_assignee text, p_area text, p_project text, p_work text, p_needs text, p_repo text)
 RETURNS cards
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $fn$
DECLARE c org_agents; t org_agents; card cards;
BEGIN
  c := board_caller(p_by);
  SELECT * INTO card FROM cards WHERE id = p_card FOR UPDATE;
  IF card.id IS NULL THEN RAISE EXCEPTION 'no card %', p_card; END IF;
  IF card.status IN ('done', 'archived') THEN RAISE EXCEPTION 'card % is %; give a new card instead', p_card, card.status; END IF;
  IF card.status = 'running' THEN RAISE EXCEPTION 'card % is running; wait for the worker or reclaim it first', p_card; END IF;
  IF NOT EXISTS (SELECT FROM hc_task_contracts WHERE card_id=p_card) AND
     (card.contract ? 'runOn' OR nullif(current_setting('board.target_machine',true),'') IS NOT NULL) THEN
    card.contract := card.contract || jsonb_build_object('runOn',coalesce(card.contract->>'runOn',current_setting('board.target_machine',true)));
    card.needs := NULL;
    p_needs := NULL;
    p_work := 'coding';
    UPDATE org_wakeups SET done_at=now() WHERE reason='task' AND ref=p_card AND done_at IS NULL;
  END IF;
  IF p_assignee IS NOT NULL THEN
    SELECT * INTO t FROM org_agents WHERE name = p_assignee AND retired_at IS NULL;
    IF t.name IS NULL THEN RAISE EXCEPTION 'unknown agent "%"; run cli-org agents for the roster', p_assignee; END IF;
    PERFORM board_may_assign(c, t);
    PERFORM board_assert_capable(t, coalesce(p_needs, card.needs));
  ELSIF c.runtime <> 'human' AND NOT ('dispatch' = ANY (c.capabilities)) AND card.assignee IS DISTINCT FROM c.name THEN
    RAISE EXCEPTION '% can''t unassign %''s card', c.name, card.assignee;
  END IF;
  IF p_area IS NOT NULL AND NOT EXISTS (SELECT 1 FROM areas WHERE slug = p_area) THEN RAISE EXCEPTION 'no area "%" in the tracker (cli-areas list)', p_area; END IF;
  IF p_project IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE area_slug = coalesce(p_area, card.area_slug) AND slug = p_project) THEN RAISE EXCEPTION 'no project "%/%" in the tracker (cli-projects list)', coalesce(p_area, card.area_slug), p_project; END IF;
  UPDATE cards SET assignee = p_assignee, area_slug = coalesce(p_area, area_slug),
         project_slug = CASE WHEN p_area IS NOT NULL THEN p_project ELSE coalesce(p_project, project_slug) END,
         work_type = coalesce(p_work, work_type), contract = card.contract, needs = coalesce(p_needs, card.needs), repo = coalesce(p_repo, repo)
   WHERE id = p_card RETURNING * INTO card;
  IF card.area_slug IS NOT NULL AND card.project_slug IS NOT NULL AND p_assignee IS NOT NULL AND card.kind IN ('work', 'build') THEN
    PERFORM set_config('app.actor', c.name, true), set_config('app.source', 'board', true), set_config('app.note', 'card ' || p_card, true);
    UPDATE projects SET owner = p_assignee WHERE area_slug = card.area_slug AND slug = card.project_slug;
  END IF;
  PERFORM board_event(p_card, 'assigned', c.name, json_build_object('assignee', p_assignee, 'repo', p_repo)::jsonb);
  IF card.status = 'ready' THEN PERFORM board_wake(p_card); END IF;
  RETURN card;
END
$fn$;

CREATE OR REPLACE FUNCTION board_card_claim(p_by text, p_runtime text, p_agent text, p_lease_minutes integer, p_board text, p_wakeup bigint DEFAULT NULL)
RETURNS cards LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN board_card_claim(p_by,p_runtime,p_agent,p_lease_minutes,p_board,p_wakeup,NULL);
END
$$;

-- Down Migration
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
CREATE OR REPLACE FUNCTION board_wake(p_card text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE c cards; a org_agents; runs integer;
BEGIN
  SELECT * INTO c FROM cards WHERE id = p_card;
  IF c.assignee IS NULL THEN RETURN; END IF;
  SELECT * INTO a FROM org_agents WHERE name = c.assignee;
  IF a.runtime IN ('human', 'session') OR a.retired_at IS NOT NULL THEN RETURN; END IF;
  SELECT count(*) INTO runs FROM org_wakeups WHERE agent_name = a.name AND reason = 'task' AND ref = p_card AND done_at > now() - interval '24 hours';
  IF runs > 2 THEN RETURN; END IF;
  INSERT INTO org_wakeups (agent_name, reason, ref) VALUES (a.name, 'task', p_card)
  ON CONFLICT (agent_name, reason, ref) WHERE done_at IS NULL DO NOTHING;
END
$$;

CREATE OR REPLACE FUNCTION board_card_assign(p_by text, p_card text, p_assignee text, p_area text, p_project text, p_work text, p_needs text, p_repo text)
 RETURNS cards
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $fn$
DECLARE c org_agents; t org_agents; card cards;
BEGIN
  c := board_caller(p_by);
  SELECT * INTO card FROM cards WHERE id = p_card FOR UPDATE;
  IF card.id IS NULL THEN RAISE EXCEPTION 'no card %', p_card; END IF;
  IF card.status IN ('done', 'archived') THEN RAISE EXCEPTION 'card % is %; give a new card instead', p_card, card.status; END IF;
  IF card.status = 'running' THEN RAISE EXCEPTION 'card % is running; wait for the worker or reclaim it first', p_card; END IF;
  IF p_assignee IS NOT NULL THEN
    SELECT * INTO t FROM org_agents WHERE name = p_assignee AND retired_at IS NULL;
    IF t.name IS NULL THEN RAISE EXCEPTION 'unknown agent "%"; run cli-org agents for the roster', p_assignee; END IF;
    PERFORM board_may_assign(c, t);
    PERFORM board_assert_capable(t, coalesce(p_needs, card.needs));
  ELSIF c.runtime <> 'human' AND NOT ('dispatch' = ANY (c.capabilities)) AND card.assignee IS DISTINCT FROM c.name THEN
    RAISE EXCEPTION '% can''t unassign %''s card', c.name, card.assignee;
  END IF;
  IF p_area IS NOT NULL AND NOT EXISTS (SELECT 1 FROM areas WHERE slug = p_area) THEN RAISE EXCEPTION 'no area "%" in the tracker (cli-areas list)', p_area; END IF;
  IF p_project IS NOT NULL AND NOT EXISTS (SELECT 1 FROM projects WHERE area_slug = coalesce(p_area, card.area_slug) AND slug = p_project) THEN RAISE EXCEPTION 'no project "%/%" in the tracker (cli-projects list)', coalesce(p_area, card.area_slug), p_project; END IF;
  UPDATE cards SET assignee = p_assignee, area_slug = coalesce(p_area, area_slug),
         project_slug = CASE WHEN p_area IS NOT NULL THEN p_project ELSE coalesce(p_project, project_slug) END,
         work_type = coalesce(p_work, work_type), needs = coalesce(p_needs, needs), repo = coalesce(p_repo, repo)
   WHERE id = p_card RETURNING * INTO card;
  IF card.area_slug IS NOT NULL AND card.project_slug IS NOT NULL AND p_assignee IS NOT NULL AND card.kind IN ('work', 'build') THEN
    PERFORM set_config('app.actor', c.name, true), set_config('app.source', 'board', true), set_config('app.note', 'card ' || p_card, true);
    UPDATE projects SET owner = p_assignee WHERE area_slug = card.area_slug AND slug = card.project_slug;
  END IF;
  PERFORM board_event(p_card, 'assigned', c.name, json_build_object('assignee', p_assignee, 'repo', p_repo)::jsonb);
  IF card.status = 'ready' THEN PERFORM board_wake(p_card); END IF;
  RETURN card;
END
$fn$;

CREATE OR REPLACE FUNCTION board_card_claim(p_by text, p_runtime text, p_agent text, p_lease_minutes integer, p_board text, p_wakeup bigint DEFAULT NULL)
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
  SELECT k.* INTO card FROM cards k JOIN org_agents a ON a.name = k.assignee
   WHERE k.status = 'ready' AND a.retired_at IS NULL AND a.runtime NOT IN ('human', 'session')
     AND (p_runtime IS NULL OR a.runtime = p_runtime) AND (p_agent IS NULL OR a.name = p_agent) AND (p_board IS NULL OR k.board_slug = p_board)
     AND NOT EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id = k.id AND r.finished_at IS NULL)
   ORDER BY k.priority, k.created_at FOR UPDATE OF k SKIP LOCKED LIMIT 1;
  IF card.id IS NULL THEN RETURN NULL; END IF;
  UPDATE cards SET status = 'running', started_at = coalesce(started_at, now()) WHERE id = card.id RETURNING * INTO card;
  INSERT INTO card_runs (card_id, agent_name, runtime, wakeup_id, lease_until)
  SELECT card.id, card.assignee, a.runtime, p_wakeup, now() + make_interval(mins => coalesce(p_lease_minutes, 60)) FROM org_agents a WHERE a.name = card.assignee;
  PERFORM board_event(card.id, 'claimed', coalesce(c.name, card.assignee), json_build_object('agent', card.assignee, 'lease_minutes', coalesce(p_lease_minutes, 60))::jsonb);
  RETURN card;
END
$$;
