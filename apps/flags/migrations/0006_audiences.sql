-- Version records are permanent. A later import must never reuse a reference
-- embedded in a release, even after the associated member data expires.
CREATE TABLE IF NOT EXISTS audiences (
  env TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('static','rolling','frozen')),
  event TEXT,
  min_count INTEGER,
  window_ms INTEGER,
  source TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, ref),
  UNIQUE (env, key, version),
  CHECK(ref = key || '@' || version AND created_at < expires_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS audience_event ON audiences(env, event, expires_at) WHERE kind='rolling';
CREATE TRIGGER IF NOT EXISTS audience_immutable BEFORE UPDATE ON audiences
BEGIN SELECT RAISE(ABORT, 'immutable audience'); END;
CREATE TRIGGER IF NOT EXISTS audience_reserved BEFORE DELETE ON audiences
BEGIN SELECT RAISE(ABORT, 'reserved audience'); END;

-- Every subject and event ID below is an environment-scoped HMAC.
CREATE TABLE IF NOT EXISTS audience_members (
  env TEXT NOT NULL,
  ref TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, ref, subject),
  FOREIGN KEY (env, ref) REFERENCES audiences(env, ref)
);
CREATE INDEX IF NOT EXISTS audience_lookup ON audience_members(env, subject, expires_at, ref);
CREATE INDEX IF NOT EXISTS audience_members_expiry ON audience_members(expires_at);

CREATE TABLE IF NOT EXISTS audience_hits (
  env TEXT NOT NULL,
  ref TEXT NOT NULL,
  event_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, ref, event_id),
  FOREIGN KEY (env, ref) REFERENCES audiences(env, ref)
);
CREATE INDEX IF NOT EXISTS audience_recent ON audience_hits(env, subject, ref, expires_at DESC);
CREATE INDEX IF NOT EXISTS audience_hits_expiry ON audience_hits(expires_at);

-- At most one current scalar or deletion marker per allowed profile property.
CREATE TABLE IF NOT EXISTS audience_traits (
  env TEXT NOT NULL,
  subject TEXT NOT NULL,
  trait TEXT NOT NULL,
  set_once INTEGER NOT NULL CHECK(set_once IN (0,1)),
  value TEXT CHECK(value IS NULL OR json_valid(value)),
  updated_at INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, subject, trait)
);
CREATE INDEX IF NOT EXISTS audience_traits_expiry ON audience_traits(expires_at);

-- Only explicitly opted-in events produce short-lived rehearsal data.
-- The encrypted context retains the real bucketing ID so previews reproduce
-- production allocation. Neither the context nor its HMAC leaves the Worker.
CREATE TABLE IF NOT EXISTS audience_samples (
  env TEXT NOT NULL,
  subject TEXT NOT NULL,
  encrypted TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, subject)
);
CREATE INDEX IF NOT EXISTS audience_samples_expiry ON audience_samples(expires_at);

CREATE TABLE IF NOT EXISTS audience_observations (
  env TEXT NOT NULL,
  event_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  event TEXT NOT NULL,
  details TEXT NOT NULL CHECK(json_valid(details)),
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (env, event_id)
);
CREATE INDEX IF NOT EXISTS audience_baseline ON audience_observations(env, subject, event, occurred_at);
CREATE INDEX IF NOT EXISTS audience_observations_expiry ON audience_observations(expires_at);
