CREATE TABLE evaluations (id TEXT PRIMARY KEY, shopper TEXT, version INTEGER, variant TEXT);
CREATE TABLE enrollments (unit TEXT PRIMARY KEY, variant TEXT, first_ms INTEGER, activated_ms INTEGER, converted TEXT UNIQUE);
CREATE TABLE events (uuid TEXT PRIMARY KEY, user_id TEXT, event TEXT, source TEXT, timestamp INTEGER, receipt TEXT);

CREATE TABLE audiences (env TEXT, ref TEXT, kind TEXT, event TEXT, min_count INTEGER, window_ms INTEGER,
  created_at INTEGER, expires_at INTEGER, source TEXT, PRIMARY KEY(env,ref));
CREATE TABLE audience_hits (env TEXT, ref TEXT, event_id TEXT, subject TEXT, expires_at INTEGER,
  PRIMARY KEY(env,ref,event_id));
CREATE TABLE audience_members (env TEXT, ref TEXT, subject TEXT, expires_at INTEGER, PRIMARY KEY(env,ref,subject));

CREATE TABLE experiments (env TEXT, id TEXT, evidence_revision INTEGER, allocation_warning INTEGER);
INSERT INTO experiments VALUES ('shop','checkout_v1',0,0);
CREATE TRIGGER enrolled AFTER INSERT ON enrollments BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1;
END;
CREATE TRIGGER observed AFTER UPDATE ON enrollments BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1;
END;

CREATE TABLE reviews (env TEXT, id TEXT PRIMARY KEY, author_id TEXT, version INTEGER, status TEXT,
  evidence TEXT, config TEXT, message TEXT, decided_id TEXT);
CREATE TABLE releases (env TEXT, version INTEGER PRIMARY KEY, review_id TEXT, config TEXT, message TEXT);
CREATE TABLE team_members (env TEXT, id TEXT, role TEXT, revoked_at INTEGER);
INSERT INTO team_members VALUES ('shop','editor','admin',NULL),('shop','peer','reviewer',NULL);
CREATE TABLE review_assertions (ok INTEGER CONSTRAINT review_mismatch CHECK(ok=1));
CREATE TABLE studio_audience_proof (env TEXT, ref TEXT);
