-- A pending profile never enters targeting until the journal acknowledges its
-- exact outbox row. It is not included in the shared capture wire contract.
ALTER TABLE exports ADD COLUMN linked_subject TEXT;
ALTER TABLE exports ADD COLUMN pending_profile TEXT CHECK (pending_profile IS NULL OR json_valid(pending_profile));

-- Negative grants are environment-specific HMACs. An erasure is permanent,
-- including after independent cleanup jobs are retried or a token is reused.
CREATE TABLE measurement_blocks (
  env TEXT NOT NULL,
  subject TEXT NOT NULL,
  audience_subject TEXT NOT NULL,
  erased INTEGER NOT NULL CHECK(erased IN (0,1)),
  PRIMARY KEY(env,subject),
  UNIQUE(env,audience_subject)
) WITHOUT ROWID;

CREATE TRIGGER consent_evaluation BEFORE INSERT ON evaluations
WHEN EXISTS(SELECT 1 FROM measurement_blocks WHERE env=NEW.env AND subject=NEW.subject)
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER consent_capture BEFORE INSERT ON capture_receipts
WHEN EXISTS(SELECT 1 FROM measurement_blocks WHERE env=NEW.env AND subject=NEW.subject)
BEGIN SELECT RAISE(ABORT,'measurement disabled'); END;

-- Avoid reviving a retired or opted-out device through a different account.
CREATE TRIGGER consent_link BEFORE INSERT ON exports
WHEN NEW.linked_subject IS NOT NULL
AND EXISTS(SELECT 1 FROM measurement_blocks WHERE env=NEW.env AND subject=NEW.linked_subject)
BEGIN SELECT RAISE(ABORT,'measurement disabled'); END;

-- Manual enrollment and conversion use this same outbox without a capture receipt.
CREATE TRIGGER consent_measurement BEFORE INSERT ON exports
WHEN NEW.lane='facts' AND json_extract(NEW.payload,'$.subject')<>''
AND EXISTS(SELECT 1 FROM measurement_blocks WHERE env=NEW.env AND subject=json_extract(NEW.payload,'$.subject'))
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER no_erased_members BEFORE INSERT ON audience_members
WHEN EXISTS(SELECT 1 FROM measurement_blocks WHERE env=NEW.env AND audience_subject=NEW.subject AND erased=1)
BEGIN SELECT RAISE(IGNORE); END;

-- Never report an erasure as complete based only on a local delete.
CREATE TABLE erasures (
  env TEXT NOT NULL,
  subject TEXT NOT NULL,
  requested INTEGER NOT NULL DEFAULT (unixepoch()),
  operational INTEGER,
  reconciled INTEGER,
  PRIMARY KEY(env,subject)
) WITHOUT ROWID;

-- Deliver changes with the ordering of the original D1 transaction. A delayed
-- retry cannot overwrite a newer withdrawal in the collector.
CREATE TABLE consent_clock (
  env TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
) WITHOUT ROWID;
