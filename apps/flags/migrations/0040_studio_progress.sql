-- Advance only after the Warehouse transaction commits. Keep this separate
-- from the queue so readers can detect a concurrent drain even after deletion.
CREATE TABLE studio_progress (
  env TEXT PRIMARY KEY, projected INTEGER NOT NULL
) WITHOUT ROWID;

-- Older audiences have no evidence of a complete projection.
CREATE TABLE studio_audience_proof (
  env TEXT NOT NULL, ref TEXT NOT NULL, projected INTEGER NOT NULL, data_at INTEGER NOT NULL,
  PRIMARY KEY(env,ref)
) WITHOUT ROWID;
