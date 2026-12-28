CREATE TABLE IF NOT EXISTS audiences(env TEXT NOT NULL,key TEXT NOT NULL,version INTEGER NOT NULL,ref TEXT NOT NULL,kind TEXT NOT NULL,event TEXT,min_count INTEGER,window_ms INTEGER,source TEXT,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(env,ref),UNIQUE(env,key,version));
CREATE INDEX IF NOT EXISTS audience_event ON audiences(env,event,expires_at) WHERE kind='rolling';
CREATE TABLE IF NOT EXISTS audience_members(env TEXT NOT NULL,ref TEXT NOT NULL,subject TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(env,ref,subject));
CREATE INDEX IF NOT EXISTS audience_lookup ON audience_members(env,subject,expires_at,ref);
CREATE TABLE IF NOT EXISTS audience_hits(env TEXT NOT NULL,ref TEXT NOT NULL,event_id TEXT NOT NULL,subject TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(env,ref,event_id));
CREATE INDEX IF NOT EXISTS audience_recent ON audience_hits(env,subject,ref,expires_at DESC);
