-- Only pseudonymous decision summaries are stored. Each row represents one sampled call.
CREATE TABLE IF NOT EXISTS evaluations (
  id INTEGER PRIMARY KEY,
  env TEXT NOT NULL,
  version INTEGER NOT NULL,
  source TEXT NOT NULL,
  subject TEXT NOT NULL,
  decisions TEXT NOT NULL CHECK (json_valid(decisions)),
  recorded INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS evaluations_timeline ON evaluations(env, recorded);
CREATE INDEX IF NOT EXISTS evaluations_subject ON evaluations(env, subject, recorded);
CREATE INDEX IF NOT EXISTS evaluations_expiry ON evaluations(expires);

CREATE TABLE IF NOT EXISTS hooks (
  env TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  url TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS deliveries (
  env TEXT NOT NULL,
  version INTEGER NOT NULL,
  hook TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  due INTEGER,
  status INTEGER,
  PRIMARY KEY (env, version)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(due) WHERE due IS NOT NULL;
