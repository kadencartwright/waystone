-- One payload while both consumers are pending. Rows queued before this
-- migration remain self-contained. Acknowledging Studio never affects exports.
ALTER TABLE studio_queue ADD COLUMN export_id INTEGER;
CREATE UNIQUE INDEX studio_export ON studio_queue(export_id) WHERE export_id IS NOT NULL;
DROP TRIGGER studio_capture;
CREATE TRIGGER studio_capture AFTER INSERT ON exports
BEGIN
  INSERT INTO studio_queue(env,payload,export_id) VALUES(NEW.env,'{}',NEW.id);
END;

-- If delivery or buffer expiry wins the race, transfer ownership atomically.
CREATE TRIGGER studio_detach BEFORE DELETE ON exports
BEGIN
  UPDATE studio_queue SET payload=OLD.payload,export_id=NULL WHERE export_id=OLD.id;
END;

CREATE VIEW studio_pending_rows AS
  SELECT q.id,q.env,coalesce(e.payload,q.payload) AS payload
  FROM studio_queue q LEFT JOIN exports e ON e.id=q.export_id;

-- Only explicit schedules justify a wake without new rows.
CREATE TABLE studio_demand (
  env TEXT PRIMARY KEY, next_model INTEGER, pinned INTEGER NOT NULL
) WITHOUT ROWID;

-- Discover pre-existing schedules and pins once. The first tick replaces
-- this deadline with the actual schedule (NULL for idle environments).
INSERT INTO studio_demand(env,next_model,pinned) SELECT env,0,0 FROM studio_environments;
