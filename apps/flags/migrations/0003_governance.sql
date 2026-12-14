-- Each member has one credential scoped to one environment. Revoked identities are
-- retained so their history remains attributable after replacement.
CREATE TABLE IF NOT EXISTS team_members (
  env TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'reviewer', 'editor', 'viewer')),
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (env, id),
  UNIQUE (env, token_hash)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS team_active_name
  ON team_members(env, name COLLATE NOCASE) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS release_policy (
  env TEXT PRIMARY KEY,
  require_approval INTEGER NOT NULL CHECK (require_approval IN (0, 1))
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS reviews (
  env TEXT NOT NULL,
  id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 0),
  config TEXT NOT NULL CHECK (json_valid(config)),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_id TEXT,
  decided_name TEXT,
  decided_at TEXT,
  comment TEXT,
  PRIMARY KEY (env, id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS review_queue ON reviews(env, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  env TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_by_env ON audit_log(env, id DESC);

ALTER TABLE releases ADD COLUMN publisher TEXT;
ALTER TABLE releases ADD COLUMN review_id TEXT;

-- An audit row is part of each management write transaction. Check its actor inside
-- that transaction to abort a write racing the revocation of the actor's credential.
CREATE TRIGGER IF NOT EXISTS audit_active_actor BEFORE INSERT ON audit_log
WHEN NEW.actor_id <> 'owner' AND NOT EXISTS (
  SELECT 1 FROM team_members WHERE env=NEW.env AND id=NEW.actor_id
    AND name=NEW.actor_name AND role=NEW.actor_role AND revoked_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'actor revoked'); END;

CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'immutable audit'); END;

CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'immutable audit'); END;

CREATE TRIGGER IF NOT EXISTS review_current BEFORE INSERT ON reviews
WHEN NEW.version <> COALESCE((SELECT MAX(version) FROM releases WHERE env=NEW.env), 0)
BEGIN SELECT RAISE(ABORT, 'stale review'); END;

-- Only the decision fields can change, exactly once. A new proposal needs a new ID.
CREATE TRIGGER IF NOT EXISTS review_unchanged BEFORE UPDATE ON reviews
WHEN OLD.status <> 'pending' OR NEW.status = 'pending' OR NEW.id <> OLD.id OR NEW.env <> OLD.env
  OR NEW.version <> OLD.version OR NEW.config <> OLD.config OR NEW.message <> OLD.message
  OR NEW.author_id <> OLD.author_id OR NEW.author_name <> OLD.author_name OR NEW.created_at <> OLD.created_at
  OR NEW.decided_id IS NULL OR (NEW.status = 'approved' AND OLD.author_id = NEW.decided_id)
BEGIN SELECT RAISE(ABORT, 'invalid review transition'); END;

-- Recheck the policy after acquiring the write transaction. A concurrent policy
-- change must not slip between the application's permission check and the insert.
CREATE TRIGGER IF NOT EXISTS release_needs_review BEFORE INSERT ON releases
WHEN NEW.review_id IS NULL AND EXISTS (
  SELECT 1 FROM release_policy WHERE env=NEW.env AND require_approval=1
)
BEGIN SELECT RAISE(ABORT, 'approval required'); END;

CREATE TRIGGER IF NOT EXISTS release_review_matches BEFORE INSERT ON releases
WHEN NEW.review_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM reviews WHERE env=NEW.env AND id=NEW.review_id AND status='approved'
    AND version=NEW.version-1 AND config=NEW.config AND message=NEW.message
    AND decided_name=NEW.publisher AND author_id<>decided_id
)
BEGIN SELECT RAISE(ABORT, 'review mismatch'); END;
