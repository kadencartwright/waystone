-- One immutable row per numeric event. The two identifiers are independent HMACs.
-- Keep events for a unit together so each exposure uses a single range lookup.
CREATE TABLE IF NOT EXISTS numeric_events (
  env TEXT NOT NULL,
  experiment TEXT NOT NULL,
  unit TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 16),
  event_id TEXT NOT NULL,
  value REAL NOT NULL CHECK (value BETWEEN -1e12 AND 1e12),
  PRIMARY KEY (env, experiment, unit, slot, event_id),
  FOREIGN KEY (env, experiment, unit) REFERENCES enrollments (env, experiment, unit) ON DELETE CASCADE
) WITHOUT ROWID;
