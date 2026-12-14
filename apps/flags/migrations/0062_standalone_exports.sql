-- NULL protects existing exports, connected writes and all leased retries.
-- Only rows marked at acceptance while no collector was configured enter
-- this rolling buffer. It is independent of the Studio and experiment records.
ALTER TABLE exports ADD COLUMN buffer_offset INTEGER;
CREATE INDEX export_buffer ON exports(env,buffer_offset) WHERE buffer_offset IS NOT NULL;
CREATE INDEX export_expiry ON exports(created) WHERE buffer_offset IS NOT NULL;
CREATE TABLE export_windows (
  env TEXT PRIMARY KEY, tail INTEGER NOT NULL DEFAULT 0, evicted INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Byte positions avoid scans and per-delete accounting. Acknowledgements or
-- privacy purges leave holes rather than extending the window for older rows.
CREATE TRIGGER buffer_standalone_export AFTER INSERT ON exports
WHEN NEW.buffer_offset IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO export_windows(env) VALUES(NEW.env);
  UPDATE exports SET buffer_offset=(SELECT tail FROM export_windows WHERE env=NEW.env) WHERE id=NEW.id;
  UPDATE export_windows SET tail=tail+length(CAST(NEW.payload AS BLOB))
    +coalesce(length(CAST(NEW.pending_profile AS BLOB)),0)+256 WHERE env=NEW.env;
  DELETE FROM exports WHERE env=NEW.env
    AND buffer_offset < (SELECT tail-67108864 FROM export_windows WHERE env=NEW.env);
  UPDATE export_windows SET evicted=evicted+changes() WHERE env=NEW.env AND changes()>0;
END;
