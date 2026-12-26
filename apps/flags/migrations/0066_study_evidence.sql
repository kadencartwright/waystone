-- Monotonic even when a correction leaves the total population unchanged.
ALTER TABLE experiments ADD COLUMN evidence_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE experiments ADD COLUMN allocation_warning INTEGER NOT NULL DEFAULT 0;
CREATE TABLE review_assertions (ok INTEGER CONSTRAINT review_mismatch CHECK(ok=1));
CREATE TRIGGER evidence_enrollments_INSERT AFTER INSERT ON enrollments
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=NEW.env AND id=NEW.experiment;
END;
CREATE TRIGGER evidence_enrollments_UPDATE AFTER UPDATE ON enrollments
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=NEW.env AND id=NEW.experiment;
END;
CREATE TRIGGER evidence_enrollments_DELETE AFTER DELETE ON enrollments
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=OLD.env AND id=OLD.experiment;
END;
CREATE TRIGGER evidence_numeric_events_INSERT AFTER INSERT ON numeric_events
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=NEW.env AND id=NEW.experiment;
END;
CREATE TRIGGER evidence_numeric_events_UPDATE AFTER UPDATE ON numeric_events
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=NEW.env AND id=NEW.experiment;
END;
CREATE TRIGGER evidence_numeric_events_DELETE AFTER DELETE ON numeric_events
BEGIN
  UPDATE experiments SET evidence_revision=evidence_revision+1
  WHERE env=OLD.env AND id=OLD.experiment;
END;
ALTER TABLE reviews ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX pending_deployment ON reviews(env,author_id,version,request_key) WHERE status='pending';
