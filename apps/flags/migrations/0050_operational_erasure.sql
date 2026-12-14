-- Requests accepted by an earlier Worker must retain their external review.
-- New Workers explicitly insert 'operational' for MVP account cleanup.
ALTER TABLE erasures ADD COLUMN scope TEXT NOT NULL DEFAULT 'historical'
  CHECK (scope IN ('historical', 'operational'));

CREATE INDEX pending_historical_erasures ON erasures(env)
  WHERE scope='historical' AND reconciled IS NULL;
