-- Add partial draft save & resume support to entries table
ALTER TABLE entries ADD COLUMN is_complete INTEGER NOT NULL DEFAULT 1;
ALTER TABLE entries ADD COLUMN resume_code TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_season_resume
  ON entries (season, resume_code)
  WHERE resume_code IS NOT NULL;
