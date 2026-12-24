-- Enable live death tracking & Grim News Feed monitoring for the ongoing 2026 season (locked rosters through Dec 31, 2026)
INSERT OR IGNORE INTO season_settings (
  season, status, entries_locked, entry_deadline_iso, eligible_start, eligible_end, picks_per_player
) VALUES (
  2026, 'in_progress', 1, '2026-01-04T23:59:59-05:00', '2026-01-05', '2026-12-31', 20
);
