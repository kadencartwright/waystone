-- Preserve the submitted report even when newer cohorts mature during review.
ALTER TABLE reviews ADD COLUMN evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence));
ALTER TABLE reviews ADD COLUMN approval_evidence TEXT CHECK (approval_evidence IS NULL OR json_valid(approval_evidence));

CREATE TRIGGER review_evidence_immutable BEFORE UPDATE ON reviews
WHEN OLD.evidence IS NOT NEW.evidence OR OLD.approval_evidence IS NOT NULL
  OR (NEW.approval_evidence IS NOT NULL AND (NEW.status <> 'approved' OR OLD.evidence IS NULL))
BEGIN SELECT RAISE(ABORT, 'invalid review transition'); END;

CREATE TRIGGER review_evidence_retain BEFORE DELETE ON reviews
WHEN OLD.evidence IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'immutable evidence'); END;

-- Only mature units enter the report. The measurement paths close writes at
-- maturity. If another unit matures after rechecking, retry the decision against
-- a fresh report instead of publishing with a stale denominator.
CREATE TRIGGER review_evidence_current BEFORE UPDATE ON reviews
WHEN NEW.status = 'approved' AND OLD.evidence IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'review mismatch') WHERE NEW.approval_evidence IS NULL
    OR json_extract(OLD.evidence,'$.experiment.id') IS NOT json_extract(NEW.approval_evidence,'$.experiment.id')
    OR json_extract(OLD.evidence,'$.variant') IS NOT json_extract(NEW.approval_evidence,'$.variant')
    OR json_extract(OLD.evidence,'$.action') IS NOT json_extract(NEW.approval_evidence,'$.action')
    OR json_extract(NEW.approval_evidence,'$.report.total') IS NOT (
      SELECT COUNT(*) FROM enrollments e JOIN experiments d ON e.env=d.env AND e.experiment=d.id
      WHERE e.env=NEW.env AND e.experiment=json_extract(OLD.evidence,'$.experiment.id')
        AND CASE WHEN json_type(d.flag,'$.experiment.measurement') IS NULL THEN
          e.enrolled + json_extract(d.flag,'$.experiment.windowHours') * 3600 <= unixepoch()
        ELSE
          e.first_ms + json_extract(d.flag,'$.experiment.windowHours') * 3600000
            + COALESCE(json_extract(d.flag,'$.experiment.measurement.latenessMinutes'),0) * 60000
          <= unixepoch('subsec')*1000
        END
    );
END;
