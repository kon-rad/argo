-- Up Migration
-- Device-code pairing: the host shows a short code, the signed-in owner approves it, the host collects its credential.
CREATE TABLE hc_pair (
  device_hash text PRIMARY KEY,
  user_hash text NOT NULL UNIQUE,
  machine text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  approved_at timestamptz
);

-- Down Migration
DROP TABLE hc_pair;
