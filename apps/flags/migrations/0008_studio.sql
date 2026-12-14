-- The warehouse projector has its own cursor so delayed or absent Basin
-- delivery cannot block analytics. SDK events and accepted experiment facts enter this lane.
CREATE TABLE studio_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  env TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE INDEX studio_pending ON studio_queue(env, id);
CREATE TABLE studio_environments (env TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TRIGGER studio_capture AFTER INSERT ON exports
BEGIN
  INSERT OR IGNORE INTO studio_environments(env) VALUES (NEW.env);
  INSERT INTO studio_queue(env,payload) VALUES (NEW.env,NEW.payload);
END;

-- Pick up pending captures and facts on an existing deployment.
INSERT OR IGNORE INTO studio_environments(env) SELECT DISTINCT env FROM exports;
INSERT INTO studio_queue(env,payload) SELECT env,payload FROM exports ORDER BY id;

CREATE TABLE studio_keys (
  env TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, epoch INTEGER NOT NULL,
  PRIMARY KEY (env,name,version)
) WITHOUT ROWID;
