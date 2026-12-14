-- Keep the original randomization unit and enrollment. An optional, separate
-- activation starts the outcome clock without changing exposure history.
ALTER TABLE enrollments ADD COLUMN activated_ms INTEGER;

CREATE TRIGGER accept_activation AFTER INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.kind')='outcome'
  AND json_extract(NEW.payload,'$.metric')='$activation'
BEGIN
  UPDATE enrollments SET activated_ms=json_extract(NEW.payload,'$.occurred_at_ms')
    WHERE env=NEW.env AND experiment=json_extract(NEW.payload,'$.experiment')
      AND unit=json_extract(NEW.payload,'$.unit') AND activated_ms IS NULL;
END;
