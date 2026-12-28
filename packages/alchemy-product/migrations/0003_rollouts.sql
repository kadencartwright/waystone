CREATE TABLE IF NOT EXISTS rollout_history(scope TEXT,flag TEXT,generation INTEGER,version INTEGER,revision TEXT NOT NULL,stage TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(scope,flag,generation,version));
CREATE TABLE IF NOT EXISTS rollout_visitors(scope TEXT,flag TEXT,subject TEXT,generation INTEGER NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(scope,flag,subject));
CREATE INDEX IF NOT EXISTS rollout_subject ON rollout_visitors(scope,subject);
