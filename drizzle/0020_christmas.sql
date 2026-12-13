CREATE TABLE IF NOT EXISTS toy_trees (
  code varchar(32) PRIMARY KEY,
  owner_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS toy_tree_owner_year ON toy_trees(owner_id, year);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS toy_wishes (
  id varchar(64) PRIMARY KEY,
  code varchar(32) NOT NULL REFERENCES toy_trees(code) ON DELETE CASCADE,
  sender_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  icon smallint NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS toy_wish_sender ON toy_wishes(code, sender_id);
