-- Up Migration
CREATE TABLE node_reusable_commands (
  machine text PRIMARY KEY,
  commands text[] NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE node_reusable_commands;
