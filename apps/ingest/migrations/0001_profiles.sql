-- What flag checks read about each user. The user's object owns the traits and
-- copies them here after every change. `object` is that object's ID, which is a
-- hash, so this table holds no distinct IDs. `traits` may still contain
-- personal data.
CREATE TABLE profiles (
  object TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  traits TEXT NOT NULL
);
