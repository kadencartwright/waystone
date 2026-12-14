-- Times in seconds, as for release webhook deliveries. Store only a destination
-- alias and a keyed fingerprint here. Endpoint credentials stay in Worker secrets.
CREATE TABLE dashboard_subscriptions (
  id TEXT PRIMARY KEY,
  env TEXT NOT NULL,
  dashboard TEXT NOT NULL,
  owner TEXT NOT NULL,
  spec TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  slot INTEGER NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 1,
  due INTEGER,
  lease TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT '{"history":[],"firing":false}',
  pending TEXT,
  checked INTEGER,
  sent INTEGER,
  status TEXT NOT NULL DEFAULT 'Scheduled'
);
CREATE INDEX dashboard_subscriptions_board ON dashboard_subscriptions(env, dashboard);
CREATE INDEX dashboard_subscriptions_due ON dashboard_subscriptions(due) WHERE due IS NOT NULL;
