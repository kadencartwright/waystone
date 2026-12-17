-- Stored traits live in one object per user. The trigger is the one from 0062
-- without the column that held a trait update until its export was confirmed.
DROP TRIGGER buffer_standalone_export;
ALTER TABLE exports DROP COLUMN pending_profile;
DROP TABLE audience_traits;

CREATE TRIGGER buffer_standalone_export AFTER INSERT ON exports
WHEN NEW.buffer_offset IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO export_windows(env) VALUES(NEW.env);
  UPDATE exports SET buffer_offset=(SELECT tail FROM export_windows WHERE env=NEW.env) WHERE id=NEW.id;
  UPDATE export_windows SET tail=tail+length(CAST(NEW.payload AS BLOB))+256 WHERE env=NEW.env;
  DELETE FROM exports WHERE env=NEW.env
    AND buffer_offset < (SELECT tail-67108864 FROM export_windows WHERE env=NEW.env);
  UPDATE export_windows SET evicted=evicted+changes() WHERE env=NEW.env AND changes()>0;
END;
