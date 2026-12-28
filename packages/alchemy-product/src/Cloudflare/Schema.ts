import { appendSchema } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { audienceSchema } from "../Audiences.ts";

export const migrations = [
  ...appendSchema,
  ...audienceSchema,
  `CREATE TABLE IF NOT EXISTS rollout_history(scope TEXT,flag TEXT,generation INTEGER,version INTEGER,revision TEXT NOT NULL,stage TEXT NOT NULL,actor TEXT NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(scope,flag,generation,version))`,
  `CREATE TABLE IF NOT EXISTS rollout_visitors(scope TEXT,flag TEXT,subject TEXT,generation INTEGER NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(scope,flag,subject))`,
  `CREATE INDEX IF NOT EXISTS rollout_subject ON rollout_visitors(scope,subject)`,
  `CREATE TABLE IF NOT EXISTS capture_receipts(scope TEXT,producer TEXT,uuid TEXT,digest TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(scope,producer,uuid))`,
  `CREATE INDEX IF NOT EXISTS receipt_expiry ON capture_receipts(expires)`,
  `CREATE TABLE IF NOT EXISTS profiles(scope TEXT,subject TEXT,version INTEGER NOT NULL,traits TEXT NOT NULL,PRIMARY KEY(scope,subject))`,
  `CREATE TABLE IF NOT EXISTS identity_claims(scope TEXT,member TEXT,owner TEXT NOT NULL,PRIMARY KEY(scope,member))`,
  `CREATE INDEX IF NOT EXISTS identity_owner ON identity_claims(scope,owner)`,
  `CREATE TABLE IF NOT EXISTS consent_fences(scope TEXT,subject TEXT,purpose TEXT,revision INTEGER NOT NULL,permission TEXT NOT NULL,PRIMARY KEY(scope,subject,purpose))`,
];
