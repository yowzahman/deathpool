-- Death Pool Multi-Year D1 Schema
-- Stores active season state, player submissions (sealed until lock),
-- celebrity death/bonus overrides, and automated Sentinel alerts.

CREATE TABLE IF NOT EXISTS season_settings (
  season INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'open',        -- 'open' | 'active' | 'archived'
  entries_locked INTEGER NOT NULL DEFAULT 0,  -- 0 = sealed & accepting entries, 1 = locked & rosters public
  entry_deadline_iso TEXT NOT NULL,           -- e.g. '2027-01-04T23:59:59-05:00'
  eligible_start TEXT NOT NULL,               -- e.g. '2027-01-05'
  eligible_end TEXT NOT NULL,                 -- e.g. '2027-12-31'
  picks_per_player INTEGER NOT NULL DEFAULT 20,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  season INTEGER NOT NULL,
  player_name TEXT NOT NULL,
  player_slug TEXT NOT NULL,
  picks_json TEXT NOT NULL,                   -- JSON array of 20 picks [{ pickNumber, displayName, canonicalName, wikidataId, birthDate, ageAtStart }]
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(season, player_slug)
);

CREATE TABLE IF NOT EXISTS death_records (
  id TEXT PRIMARY KEY,
  season INTEGER NOT NULL,
  canonical_name TEXT NOT NULL,
  wikidata_id TEXT,
  birth_date TEXT,
  death_date TEXT NOT NULL,                   -- YYYY-MM-DD
  age_at_death INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',      -- 'auto-wikidata' | 'manual'
  source_url TEXT,
  crime_bonus INTEGER NOT NULL DEFAULT 0,     -- +10
  suicide_bonus INTEGER NOT NULL DEFAULT 0,   -- +20
  birthday_bonus INTEGER NOT NULL DEFAULT 0,  -- +50 (auto-detected if MM-DD matches, admin overridable)
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1,          -- 0 = undone by admin (prevents auto-re-triggering)
  confirmed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(season, canonical_name)
);

CREATE TABLE IF NOT EXISTS sentinel_events (
  id TEXT PRIMARY KEY,
  season INTEGER NOT NULL,
  event_type TEXT NOT NULL,                   -- 'death' | 'alert'
  celebrity TEXT,
  canonical_name TEXT,
  player_name TEXT,
  message TEXT NOT NULL,
  source_url TEXT,
  source_title TEXT,
  fingerprint TEXT,                           -- dedupe key for automated scans
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sentinel_season_created
  ON sentinel_events (season, dismissed, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sentinel_fingerprint
  ON sentinel_events (season, fingerprint)
  WHERE fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS sentinel_runs (
  id TEXT PRIMARY KEY,
  season INTEGER NOT NULL,
  checked_count INTEGER NOT NULL DEFAULT 0,
  deaths_found INTEGER NOT NULL DEFAULT 0,
  alerts_found INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  summary TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

-- Seed 2027 season settings
INSERT OR IGNORE INTO season_settings (
  season, status, entries_locked, entry_deadline_iso, eligible_start, eligible_end, picks_per_player
) VALUES (
  2027, 'open', 0, '2027-01-04T23:59:59-05:00', '2027-01-05', '2027-12-31', 20
);
