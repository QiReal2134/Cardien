-- Keep only the latest day a signed-in account returned after registration.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_return_date DATE;
