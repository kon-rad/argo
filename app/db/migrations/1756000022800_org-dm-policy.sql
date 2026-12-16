-- Up Migration
CREATE VIEW org_dm_policy AS
SELECT COALESCE(rules->'cross_team_dm' = 'true'::jsonb, false) AS allowed
FROM org_wake_rules WHERE id;
GRANT SELECT ON org_dm_policy TO sb_org;

-- Down Migration
DROP VIEW org_dm_policy;
