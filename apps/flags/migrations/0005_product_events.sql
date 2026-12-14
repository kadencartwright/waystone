-- One durable queue per deployment. The data and fact lanes retry independently.
CREATE TABLE exports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  env TEXT NOT NULL,
  lane TEXT NOT NULL CHECK (lane IN ('batch','facts')),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  created INTEGER NOT NULL DEFAULT (unixepoch()),
  due INTEGER NOT NULL DEFAULT (unixepoch()),
  attempts INTEGER NOT NULL DEFAULT 0,
  status INTEGER
);
CREATE INDEX exports_ready ON exports(env, lane, due, id);

-- A capture transaction must match the release the Worker validated. A duplicate
-- aborts the entire D1 batch and cannot project a second outcome.
CREATE TABLE capture_receipts (
  env TEXT NOT NULL, source TEXT NOT NULL, uuid TEXT NOT NULL, subject TEXT NOT NULL,
  digest TEXT NOT NULL, version INTEGER NOT NULL, occurred INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT (unixepoch()), event TEXT NOT NULL,
  decisions TEXT NOT NULL, warnings TEXT NOT NULL, accepted TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (env,source,uuid)
) WITHOUT ROWID;
CREATE INDEX recent_subject ON capture_receipts(env,subject,received);
CREATE INDEX recent_product ON capture_receipts(env,received);
CREATE INDEX receipt_expiry ON capture_receipts(received);

CREATE TRIGGER current_capture BEFORE INSERT ON capture_receipts
WHEN NEW.version <> COALESCE((SELECT MAX(version) FROM releases WHERE env=NEW.env),0)
BEGIN SELECT RAISE(ABORT,'release changed'); END;

-- Retain original metric rules after pause or removal for remaining windows.
CREATE TABLE metric_routes (
  env TEXT NOT NULL, event TEXT NOT NULL, experiment TEXT NOT NULL,
  metric TEXT NOT NULL, rule TEXT NOT NULL, duration_ms INTEGER NOT NULL, expires_ms INTEGER,
  PRIMARY KEY (env,event,experiment,metric),
  FOREIGN KEY (env,experiment) REFERENCES experiments(env,id)
) WITHOUT ROWID;

ALTER TABLE enrollments ADD COLUMN served_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enrollments ADD COLUMN first_ms INTEGER;

-- Inserting a fact is the only write path to a new enrollment or an observation.
-- Keep the reporting projections and delivery in the same SQLite transaction.
CREATE TRIGGER accept_exposure AFTER INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.kind')='exposure'
BEGIN
  INSERT INTO enrollments(env,experiment,unit,variant,enrolled,served_version,first_ms)
  SELECT NEW.env,json_extract(NEW.payload,'$.experiment'),json_extract(NEW.payload,'$.unit'),
         json_extract(NEW.payload,'$.variant'),json_extract(NEW.payload,'$.occurred_at_ms')/1000,
         json_extract(NEW.payload,'$.version'),json_extract(NEW.payload,'$.occurred_at_ms');
END;

CREATE TRIGGER accept_binary AFTER INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.kind')='outcome'
  AND json_extract(json_extract(NEW.payload,'$.detail'),'$.numeric')=0
BEGIN
  UPDATE enrollments SET outcomes=outcomes | (1 << json_extract(json_extract(NEW.payload,'$.detail'),'$.slot'))
    WHERE env=NEW.env AND experiment=json_extract(NEW.payload,'$.experiment')
      AND unit=json_extract(NEW.payload,'$.unit');
END;

CREATE TRIGGER accept_numeric AFTER INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.kind')='outcome'
  AND json_extract(json_extract(NEW.payload,'$.detail'),'$.numeric')=1
BEGIN
  INSERT INTO numeric_events(env,experiment,unit,slot,event_id,value)
  SELECT NEW.env,json_extract(NEW.payload,'$.experiment'),json_extract(NEW.payload,'$.unit'),
         json_extract(json_extract(NEW.payload,'$.detail'),'$.slot'),
         json_extract(NEW.payload,'$.fact_id'),json_extract(NEW.payload,'$.value');
END;

-- Diagnose the decision without retaining event properties or customer IDs.
CREATE TRIGGER receipt_attribution AFTER INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.source') IN ('server','browser')
BEGIN
  UPDATE capture_receipts SET accepted=json_insert(accepted,'$[#]',
    json_extract(NEW.payload,'$.experiment') || '/' ||
    CASE WHEN json_extract(NEW.payload,'$.kind')='exposure' THEN 'enrollment'
      ELSE json_extract(NEW.payload,'$.metric') END)
  WHERE env=NEW.env AND source=json_extract(NEW.payload,'$.source')
    AND uuid=json_extract(NEW.payload,'$.event_uuid');
END;
