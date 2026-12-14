-- A release is also the audit record. The composite key serializes concurrent edits.
CREATE TABLE IF NOT EXISTS releases (
  env TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  config TEXT NOT NULL CHECK (json_valid(config)),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (env, version)
) WITHOUT ROWID;

-- Keep an immutable design even if the backing flag is later deleted.
CREATE TABLE IF NOT EXISTS experiments (
  env TEXT NOT NULL,
  id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  flag TEXT NOT NULL CHECK (json_valid(flag)),
  PRIMARY KEY (env, id)
) WITHOUT ROWID;

-- One row per experiment unit. A bit per binary metric, never one row per call.
CREATE TABLE IF NOT EXISTS enrollments (
  env TEXT NOT NULL,
  experiment TEXT NOT NULL,
  unit TEXT NOT NULL,
  variant TEXT NOT NULL,
  enrolled INTEGER NOT NULL,
  outcomes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (env, experiment, unit),
  FOREIGN KEY (env, experiment) REFERENCES experiments (env, id)
) WITHOUT ROWID;
