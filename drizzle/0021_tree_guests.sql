ALTER TABLE toy_trees ADD COLUMN IF NOT EXISTS decor jsonb;
--> statement-breakpoint
ALTER TABLE toy_wishes ALTER COLUMN sender_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS guest_key varchar(64),
  ADD COLUMN IF NOT EXISTS nickname varchar(24),
  ADD COLUMN IF NOT EXISTS avatar text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS toy_wish_guest ON toy_wishes(code, guest_key);
