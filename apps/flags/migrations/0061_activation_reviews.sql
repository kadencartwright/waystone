-- Recheck exactly the units in experiments.ts's mature bucket at commit time.
-- A missing activation has no outcome deadline, even after eligibility expires.
DROP TRIGGER review_evidence_current;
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
          CASE WHEN json_type(d.flag,'$.experiment.measurement.activation') IS NULL
            THEN e.first_ms ELSE e.activated_ms END
            + json_extract(d.flag,'$.experiment.windowHours') * 3600000
            + COALESCE(json_extract(d.flag,'$.experiment.measurement.latenessMinutes'),0) * 60000
          <= unixepoch('subsec')*1000
        END
    );
END;
