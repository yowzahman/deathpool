-- Add optional password protection for keeping a 2027 list secret until Jan 4 lock
ALTER TABLE entries ADD COLUMN is_secret INTEGER NOT NULL DEFAULT 0;
ALTER TABLE entries ADD COLUMN password_hash TEXT;
