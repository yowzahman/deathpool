import {
  calculateAgeOnDate,
  computeSeasonSummary,
  computeStandings,
  isSeasonEnded,
  isSeasonFinalized,
  type CelebrityRecord,
  type PlayerPick,
  type SeasonData,
} from "./scoring";
import {
  consolidateDeathEvents,
  filterRecentSentinelEvents,
  formatDeathFeedMessage,
  runSentinelScan,
} from "./sentinel";
import { searchCelebrities } from "./wikidata";

type WorkerEnv = Env & {
  ADMIN_PASSWORD?: string;
};

interface SeasonSettingsRow {
  season: number;
  status: string;
  entries_locked: number;
  entry_deadline_iso: string;
  eligible_start: string;
  eligible_end: string;
  picks_per_player: number;
}

interface EntryRow {
  id: string;
  season: number;
  player_name: string;
  player_slug: string;
  picks_json: string;
  is_complete: number;
  resume_code: string | null;
  is_secret: number;
  password_hash: string | null;
  submitted_at: string;
  updated_at: string;
}

interface DeathRecordRow {
  id: string;
  season: number;
  canonical_name: string;
  wikidata_id: string | null;
  birth_date: string | null;
  death_date: string;
  age_at_death: number;
  source: string;
  source_url: string | null;
  crime_bonus: number;
  suicide_bonus: number;
  birthday_bonus: number;
  notes: string | null;
  active: number;
  confirmed_at: string;
}

interface SentinelEventRow {
  id: string;
  season: number;
  event_type: string;
  celebrity: string | null;
  canonical_name: string | null;
  player_name: string | null;
  message: string;
  source_url: string | null;
  source_title: string | null;
  dismissed: number;
  created_at: string;
}

const ADMIN_COOKIE = "dp_admin_session";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hashEntryPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return `pbkdf2:${bytesToHex(salt)}:${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyEntryPassword(password: string, stored: string | null): Promise<boolean> {
  if (!password || !stored) return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "pbkdf2") return false;
  try {
    const salt = hexToBytes(parts[1]);
    const expectedHex = parts[2];
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
    const derivedHex = bytesToHex(new Uint8Array(bits));
    return timingSafePasswordMatch(derivedHex, expectedHex);
  } catch {
    return false;
  }
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function slugifyPlayer(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function timingSafePasswordMatch(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function signSessionToken(secret: string, expiresAtSec: number): Promise<string> {
  const payload = `admin.${expiresAtSec}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const sigHex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${payload}.${sigHex}`;
}

async function verifySessionToken(token: string, secret: string): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "admin") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await signSessionToken(secret, exp);
  return timingSafePasswordMatch(token, expected);
}

function getCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

async function isAdminAuthenticated(request: Request, env: WorkerEnv): Promise<boolean> {
  const secret = env.ADMIN_PASSWORD;
  if (!secret) return false;
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const candidate = authHeader.slice(7).trim();
    if (await timingSafePasswordMatch(candidate, secret)) return true;
  }
  const cookieToken = getCookie(request, ADMIN_COOKIE);
  if (cookieToken) {
    return verifySessionToken(cookieToken, secret);
  }
  return false;
}

async function loadStaticJson<T>(request: Request, env: WorkerEnv, path: string): Promise<T | null> {
  const url = new URL(path, request.url);
  const res = await env.ASSETS.fetch(new Request(url.toString(), { method: "GET" }));
  if (!res.ok) return null;
  return (await res.json()) as T;
}

function formatBogotaTimestamp(iso: string): string {
  try {
    const dt = new Date(iso);
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Bogota",
      month: "numeric",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(dt);
  } catch {
    return iso;
  }
}

async function buildLiveSeasonPayload(
  request: Request,
  env: WorkerEnv,
  seasonYear: number,
  includeAdminDetails: boolean
): Promise<Record<string, unknown> | null> {
  const base = await loadStaticJson<Record<string, unknown>>(request, env, `/data/${seasonYear}.json`);
  if (!base) return null;

  const settings = await env.DB.prepare(`SELECT * FROM season_settings WHERE season = ?`)
    .bind(seasonYear)
    .first<SeasonSettingsRow>();

  // If this season is not tracked in D1 (e.g., archived 2026), return static JSON directly
  if (!settings) {
    return base;
  }

  const nowMs = Date.now();
  const deadlineMs = Date.parse(settings.entry_deadline_iso);
  const deadlinePassed = Number.isFinite(deadlineMs) && nowMs > deadlineMs;
  const effectivelyLocked = Boolean(settings.entries_locked) || deadlinePassed;
  const revealPicks = effectivelyLocked || includeAdminDetails;

  const [entriesRes, deathsRes, sentinelRes, runsRes] = await Promise.all([
    env.DB.prepare(`SELECT * FROM entries WHERE season = ? ORDER BY submitted_at ASC`).bind(seasonYear).all<EntryRow>(),
    env.DB.prepare(`SELECT * FROM death_records WHERE season = ? ORDER BY death_date DESC, confirmed_at DESC`)
      .bind(seasonYear)
      .all<DeathRecordRow>(),
    env.DB.prepare(
      `SELECT * FROM sentinel_events WHERE season = ? AND dismissed = 0 ORDER BY created_at DESC LIMIT 60`
    )
      .bind(seasonYear)
      .all<SentinelEventRow>(),
    env.DB.prepare(`SELECT * FROM sentinel_runs WHERE season = ? ORDER BY started_at DESC LIMIT 5`)
      .bind(seasonYear)
      .all(),
  ]);

  const baseCelebrities = (base.celebrities as Record<string, CelebrityRecord> | undefined) ?? {};
  const celebrities: Record<string, CelebrityRecord> = {};
  for (const [k, v] of Object.entries(baseCelebrities)) {
    celebrities[k] = { ...v };
  }

  // Populate players from D1 entries, falling back to static base.players (e.g., locked 2026 rosters)
  const dbEntryRows = entriesRes.results ?? [];
  const basePlayers = Array.isArray(base.players) ? (base.players as Array<{ name: string; picks: PlayerPick[] }>) : [];
  const staticRosters = dbEntryRows.length === 0 && basePlayers.length > 0;
  const players: Array<Record<string, unknown>> = [];

  if (staticRosters) {
    for (const bp of basePlayers) {
      const picks = Array.isArray(bp.picks) ? bp.picks : [];
      players.push({
        id: `static-${seasonYear}-${slugifyPlayer(bp.name)}`,
        name: bp.name,
        static: true,
        sealed: false,
        isSecret: false,
        isComplete: true,
        pickCount: picks.length,
        picks,
      });
    }
  } else {
    for (const row of dbEntryRows) {
      let picks: PlayerPick[] = [];
      try {
        picks = JSON.parse(row.picks_json) as PlayerPick[];
      } catch {
        picks = [];
      }

      const isSecret = row.is_secret === 1;
      const revealThisRow = revealPicks || !isSecret;

      if (revealThisRow) {
        for (const p of picks) {
          const key = p.canonicalName || p.displayName;
          if (!celebrities[key]) {
            celebrities[key] = {
              birthDate: p.birthDate ?? null,
              age: p.ageAtStart ?? (p.birthDate ? calculateAgeOnDate(p.birthDate, settings.eligible_start) : null),
              wikidataId: p.wikidataId ?? null,
              deceased: false,
            };
          } else {
            if (!celebrities[key].birthDate && p.birthDate) celebrities[key].birthDate = p.birthDate;
            if (!celebrities[key].wikidataId && p.wikidataId) celebrities[key].wikidataId = p.wikidataId;
          }
        }
        players.push({
          id: row.id,
          name: row.player_name,
          submittedAt: row.submitted_at,
          updatedAt: row.updated_at,
          sealed: false,
          isSecret,
          isComplete: row.is_complete !== 0,
          pickCount: picks.length,
          picks,
        });
      } else {
        players.push({
          id: row.id,
          name: row.player_name,
          submittedAt: row.submitted_at,
          updatedAt: row.updated_at,
          sealed: true,
          isSecret: true,
          isComplete: row.is_complete !== 0,
          pickCount: picks.length,
          picks: [],
        });
      }
    }
  }

  // Merge D1 death records into celebrities (active=1 confirms/overrides; active=0 suppresses/undoes)
  const allDeaths = deathsRes.results ?? [];
  if (revealPicks) {
    for (const d of allDeaths) {
      const prev = celebrities[d.canonical_name] ?? { deceased: false };
      if (d.active === 1) {
        celebrities[d.canonical_name] = {
          ...prev,
          birthDate: d.birth_date ?? prev.birthDate ?? null,
          wikidataId: d.wikidata_id ?? prev.wikidataId ?? null,
          deceased: true,
          deathDate: d.death_date,
          ageAtDeath: d.age_at_death,
          crimeBonus: Boolean(d.crime_bonus),
          suicideBonus: Boolean(d.suicide_bonus),
          birthdayBonus: Boolean(d.birthday_bonus),
          source: d.source,
          sourceUrl: d.source_url,
          notes: d.notes,
        };
      } else {
        celebrities[d.canonical_name] = {
          ...prev,
          deceased: false,
          deathDate: undefined,
          ageAtDeath: undefined,
          crimeBonus: false,
          suicideBonus: false,
          birthdayBonus: false,
        };
      }
    }
  }

  const pickedNames = new Set<string>();
  const rosterLookup = new Map<string, { canonicalName: string; players: string[]; ageAtDeath?: number | null }>();
  const rosterSource = staticRosters
    ? basePlayers
    : (players as Array<{ name?: string; picks?: PlayerPick[] }>);
  for (const pl of rosterSource) {
    const playerName = (pl.name || "").trim();
    for (const pk of Array.isArray(pl.picks) ? pl.picks : []) {
      const canonicalRaw = (pk.canonicalName || pk.displayName || "").trim();
      const canonical = canonicalRaw.toLowerCase();
      const display = (pk.displayName || "").trim().toLowerCase();
      if (canonical) pickedNames.add(canonical);
      if (display) pickedNames.add(display);

      if (canonicalRaw) {
        const celebRec = celebrities[canonicalRaw] ?? celebrities[pk.displayName || ""];
        const ageAtDeath =
          typeof celebRec?.ageAtDeath === "number" && Number.isFinite(celebRec.ageAtDeath)
            ? celebRec.ageAtDeath
            : null;
        let entry = rosterLookup.get(canonical);
        if (!entry) {
          entry = { canonicalName: canonicalRaw, players: [], ageAtDeath };
          rosterLookup.set(canonical, entry);
        } else if (entry.ageAtDeath === null && ageAtDeath !== null) {
          entry.ageAtDeath = ageAtDeath;
        }
        if (playerName && !entry.players.includes(playerName)) {
          entry.players.push(playerName);
        }
        if (display && display !== canonical) {
          rosterLookup.set(display, entry);
        }
      }
    }
  }

  const dbSentinel = (sentinelRes.results ?? [])
    .filter((ev) => {
      const canonical = (ev.canonical_name || "").trim().toLowerCase();
      if (!canonical) return true;
      const celeb = (ev.celebrity || "").trim().toLowerCase();
      return pickedNames.has(canonical) || (Boolean(celeb) && pickedNames.has(celeb));
    })
    .map((ev) => ({
      id: ev.id,
      fromDb: true,
      type: ev.event_type,
      celebrity: ev.celebrity,
      canonicalName: ev.canonical_name,
      player: ev.player_name,
      timestamp: ev.created_at,
      displayTime: formatBogotaTimestamp(ev.created_at),
      message: ev.message,
      sourceUrl: ev.source_url,
      sourceTitle: ev.source_title,
    }));

  const staticSentinel = Array.isArray(base.sentinel)
    ? (base.sentinel as Array<{
        type?: string;
        celebrity?: string | null;
        canonicalName?: string | null;
        player?: string | null;
        timestamp?: string | null;
        displayTime?: string | null;
        message?: string;
      }>).map((ev) => ({ ...ev, fromDb: false }))
    : [];
  const rawSentinel = staticRosters ? [...dbSentinel, ...staticSentinel] : dbSentinel;
  const consolidatedSentinel = consolidateDeathEvents(rawSentinel, rosterLookup);
  const sentinel = includeAdminDetails
    ? consolidatedSentinel
    : filterRecentSentinelEvents(consolidatedSentinel);

  const hasSecretEntries = players.some((p) => p.sealed === true);
  const allSealed = !revealPicks && (players.length === 0 || players.every((p) => p.sealed === true));
  const resolvedStatus =
    settings.status === "archived"
      ? "archived"
      : settings.status === "in_progress"
        ? "in_progress"
        : effectivelyLocked
          ? "active"
          : settings.status;
  const seasonEnded = isSeasonEnded({ eligibleEnd: settings.eligible_end });
  const seasonFinalized = isSeasonFinalized({
    seasonFinalized: false,
    status: resolvedStatus,
    entriesLocked: effectivelyLocked,
    eligibleEnd: settings.eligible_end,
  });

  const payload: Record<string, unknown> = {
    ...base,
    season: seasonYear,
    status: resolvedStatus,
    entriesLocked: effectivelyLocked,
    entriesLockedManual: Boolean(settings.entries_locked),
    seasonEnded,
    seasonFinalized,
    staticRosters,
    deadlinePassed,
    entryDeadline: settings.entry_deadline_iso,
    eligibleStart: settings.eligible_start,
    eligibleEnd: settings.eligible_end,
    picksPerPlayer: settings.picks_per_player,
    picksSealed: allSealed,
    hasSecretEntries,
    celebrities,
    players,
    sentinel,
    sentinelRuns: runsRes.results ?? [],
  };

  if (includeAdminDetails) {
    payload.deathRecords = allDeaths;
  }

  return payload;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (!pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      // GET /api/health
      if (pathname === "/api/health" && request.method === "GET") {
        return json({
          ok: true,
          activeSeason: Number(env.ACTIVE_SEASON || "2027"),
          timestamp: new Date().toISOString(),
        });
      }

      // GET /api/seasons
      if (pathname === "/api/seasons" && request.method === "GET") {
        const index = await loadStaticJson<{ defaultSeason: number; seasons: Array<Record<string, unknown>> }>(
          request,
          env,
          "/data/seasons.json"
        );
        if (!index) return json({ error: "seasons.json not found" }, 404);
        const settingsRows = await env.DB.prepare(`SELECT * FROM season_settings`).all<SeasonSettingsRow>();
        const settingsMap = new Map((settingsRows.results ?? []).map((r) => [r.season, r]));

        const enriched = index.seasons.map((s) => {
          const year = Number(s.year);
          const st = settingsMap.get(year);
          if (!st) return s;
          const deadlinePassed = Date.now() > Date.parse(st.entry_deadline_iso);
          const locked = Boolean(st.entries_locked) || deadlinePassed;
          const resolvedStatus =
            st.status === "archived"
              ? "archived"
              : st.status === "in_progress"
                ? "in_progress"
                : locked
                  ? "active"
                  : st.status;
          const seasonEnded = isSeasonEnded({ eligibleEnd: st.eligible_end });
          const seasonFinalized = isSeasonFinalized({
            seasonFinalized: false,
            status: resolvedStatus,
            entriesLocked: locked,
            eligibleEnd: st.eligible_end,
          });
          return {
            ...s,
            status: resolvedStatus,
            entriesLocked: locked,
            seasonEnded,
            seasonFinalized,
            entryDeadline: st.entry_deadline_iso,
          };
        });
        return json({ ...index, seasons: enriched });
      }

      // GET /api/season/:year
      const seasonMatch = /^\/api\/season\/(\d{4})$/.exec(pathname);
      if (seasonMatch && request.method === "GET") {
        const year = Number(seasonMatch[1]);
        const payload = await buildLiveSeasonPayload(request, env, year, false);
        if (!payload) return json({ error: `Season ${year} not found` }, 404);
        return json(payload);
      }

      // GET /api/lookup?q=...
      if (pathname === "/api/lookup" && request.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const refDate = url.searchParams.get("date") ?? `${env.ACTIVE_SEASON || "2027"}-01-05`;
        if (q.trim().length < 2) return json({ results: [] });
        const results = await searchCelebrities(q, refDate);
        return json({ results });
      }

      // POST /api/entries/resume (Load a team's single saved list by team/player name + optional password)
      if (pathname === "/api/entries/resume" && request.method === "POST") {
        const body = (await request.json().catch(() => null)) as {
          season?: number;
          playerName?: string;
          password?: string;
        } | null;
        if (!body) return json({ error: "Invalid JSON body" }, 400);
        const season = Number(body.season || env.ACTIVE_SEASON || "2027");
        const settings = await env.DB.prepare(`SELECT * FROM season_settings WHERE season = ?`)
          .bind(season)
          .first<SeasonSettingsRow>();
        if (!settings) return json({ error: `Season ${season} is not available.` }, 404);

        const deadlineMs = Date.parse(settings.entry_deadline_iso);
        if (settings.entries_locked === 1 || (Number.isFinite(deadlineMs) && Date.now() > deadlineMs)) {
          return json({ error: `Entries for ${season} are now locked and can no longer be edited.` }, 403);
        }

        const nameSlug = slugifyPlayer((body.playerName ?? "").trim());
        if (!nameSlug) {
          return json({ error: "Select your team / player name to load your list." }, 400);
        }

        const row = await env.DB.prepare(`SELECT * FROM entries WHERE season = ? AND player_slug = ?`)
          .bind(season, nameSlug)
          .first<EntryRow>();

        if (!row) {
          return json({ error: "No saved list found for that team name." }, 404);
        }

        // If the team chose an optional password, require it before displaying their list
        if (row.is_secret === 1 && row.password_hash) {
          const pw = (body.password ?? "").trim();
          if (!pw) {
            return json(
              {
                error: `"${row.player_name}" protected this list with a password to keep it secret until Jan 4. Enter your password to load it.`,
                passwordRequired: true,
              },
              401
            );
          }
          const ok = await verifyEntryPassword(pw, row.password_hash);
          if (!ok) {
            return json(
              {
                error: "Incorrect password for this team's list. Try again or ask the commissioner for help.",
                passwordRequired: true,
              },
              401
            );
          }
        }

        let picks: PlayerPick[] = [];
        try {
          picks = JSON.parse(row.picks_json) as PlayerPick[];
        } catch {
          picks = [];
        }

        return json({
          ok: true,
          id: row.id,
          season: row.season,
          playerName: row.player_name,
          picks,
          isComplete: row.is_complete !== 0,
          isSecret: row.is_secret === 1,
          updatedAt: row.updated_at,
        });
      }

      // POST /api/entries (final 20 picks) & POST /api/entries/draft (partial 1-20 picks save/update)
      if ((pathname === "/api/entries" || pathname === "/api/entries/draft") && request.method === "POST") {
        const isDraftOnly = pathname === "/api/entries/draft";
        const body = (await request.json().catch(() => null)) as {
          season?: number;
          playerName?: string;
          password?: string;
          clearPassword?: boolean;
          createOnly?: boolean;
          website?: string; // honeypot
          picks?: Array<{
            displayName?: string;
            canonicalName?: string;
            wikidataId?: string | null;
            birthDate?: string | null;
            ageAtStart?: number | null;
            alreadyDeceased?: boolean;
          }>;
        } | null;

        if (!body) return json({ error: "Invalid JSON body" }, 400);
        // Silent honeypot trap for bots
        if (body.website && body.website.trim().length > 0) {
          return json({ ok: true, id: crypto.randomUUID(), message: "Entry recorded." });
        }

        const season = Number(body.season || env.ACTIVE_SEASON || "2027");
        const settings = await env.DB.prepare(`SELECT * FROM season_settings WHERE season = ?`)
          .bind(season)
          .first<SeasonSettingsRow>();

        if (!settings) {
          return json({ error: `Season ${season} is not accepting entries.` }, 400);
        }

        const deadlineMs = Date.parse(settings.entry_deadline_iso);
        if (settings.entries_locked === 1 || (Number.isFinite(deadlineMs) && Date.now() > deadlineMs)) {
          return json({ error: `Entries for ${season} are now locked.` }, 403);
        }

        const playerName = (body.playerName ?? "").trim().replace(/\s+/g, " ");
        if (playerName.length < 2 || playerName.length > 60) {
          return json({ error: "Please enter a team / player name between 2 and 60 characters." }, 400);
        }

        const playerSlug = slugifyPlayer(playerName);
        if (!playerSlug) {
          return json({ error: "Team / player name must include letters or numbers." }, 400);
        }

        const rawPassword = (body.password ?? "").trim();
        if (rawPassword.length > 0 && rawPassword.length < 3) {
          return json({ error: "Optional password must be at least 3 characters (or leave it blank)." }, 400);
        }
        if (rawPassword.length > 80) {
          return json({ error: "Password must be 80 characters or fewer." }, 400);
        }

        const requiredCount = settings.picks_per_player || 20;
        if (!Array.isArray(body.picks)) {
          return json({ error: "Picks array is required." }, 400);
        }
        if (isDraftOnly) {
          if (body.picks.length < 1 || body.picks.length > requiredCount) {
            return json({ error: `Lists must contain between 1 and ${requiredCount} picks.` }, 400);
          }
        } else if (body.picks.length !== requiredCount) {
          return json(
            {
              error: `You must draft all ${requiredCount} celebrities to complete your roster.`,
            },
            400
          );
        }

        const seen = new Set<string>();
        const cleanedPicks: PlayerPick[] = [];
        for (let i = 0; i < body.picks.length; i++) {
          const raw = body.picks[i];
          const displayName = (raw?.displayName ?? raw?.canonicalName ?? "").trim().replace(/\s+/g, " ");
          const canonicalName = (raw?.canonicalName ?? displayName).trim().replace(/\s+/g, " ");
          if (!displayName || displayName.length > 120) {
            return json({ error: `Pick #${i + 1} is empty or too long.` }, 400);
          }
          if (raw?.alreadyDeceased) {
            return json({ error: `Pick #${i + 1} (${canonicalName}) is already deceased and cannot be drafted.` }, 400);
          }
          const normKey = canonicalName.toLowerCase();
          if (seen.has(normKey)) {
            return json({ error: `Duplicate celebrity detected: "${canonicalName}" (Pick #${i + 1}).` }, 400);
          }
          seen.add(normKey);

          const birthDate = raw?.birthDate && /^\d{4}-\d{2}-\d{2}$/.test(raw.birthDate) ? raw.birthDate : null;
          const ageAtStart =
            typeof raw?.ageAtStart === "number" && Number.isFinite(raw.ageAtStart)
              ? Math.round(raw.ageAtStart)
              : birthDate
                ? calculateAgeOnDate(birthDate, settings.eligible_start)
                : null;

          cleanedPicks.push({
            pickNumber: i + 1,
            displayName,
            canonicalName,
            wikidataId: raw?.wikidataId && /^Q\d+$/.test(raw.wikidataId) ? raw.wikidataId : null,
            birthDate,
            ageAtStart,
          });
        }

        const isComplete = cleanedPicks.length === requiredCount ? 1 : 0;
        const nowIso = new Date().toISOString();

        // Each team has a single active list per season, keyed by player_slug
        const existingRow = await env.DB.prepare(`SELECT * FROM entries WHERE season = ? AND player_slug = ?`)
          .bind(season, playerSlug)
          .first<EntryRow>();

        if (existingRow) {
          if (body.createOnly) {
            return json(
              {
                error: `A saved list for "${existingRow.player_name}" already exists. Select "${existingRow.player_name}" from the team dropdown above to edit it, or use a different team name.`,
                existingTeam: existingRow.player_name,
              },
              409
            );
          }
          // If the existing list is password-protected, verify password before updating
          if (existingRow.is_secret === 1 && existingRow.password_hash) {
            if (!rawPassword || !(await verifyEntryPassword(rawPassword, existingRow.password_hash))) {
              return json(
                {
                  error: `"${existingRow.player_name}" already has a password-protected secret list. Select your team name at the top and enter your password first.`,
                },
                401
              );
            }
          }

          let nextSecret = existingRow.is_secret;
          let nextHash = existingRow.password_hash;
          if (body.clearPassword) {
            nextSecret = 0;
            nextHash = null;
          } else if (rawPassword.length > 0 && existingRow.is_secret === 0) {
            // Team opted to add password secrecy to a previously public list
            nextSecret = 1;
            nextHash = await hashEntryPassword(rawPassword);
          }

          await env.DB.prepare(
            `UPDATE entries
             SET player_name = ?, picks_json = ?, is_complete = ?, is_secret = ?, password_hash = ?, updated_at = ?
             WHERE id = ?`
          )
            .bind(
              playerName,
              JSON.stringify(cleanedPicks),
              isComplete,
              nextSecret,
              nextHash,
              nowIso,
              existingRow.id
            )
            .run();

          console.log(
            JSON.stringify({
              message: isComplete ? "entry_finalized" : "draft_updated",
              season,
              playerName,
              pickCount: cleanedPicks.length,
              isSecret: Boolean(nextSecret),
            })
          );

          return json({
            ok: true,
            id: existingRow.id,
            season,
            playerName,
            pickCount: cleanedPicks.length,
            isComplete: Boolean(isComplete),
            isSecret: Boolean(nextSecret),
            updatedAt: nowIso,
            message: isComplete
              ? `Your ${season} roster (${cleanedPicks.length}/${requiredCount}) is saved${nextSecret ? " and hidden with your password until Jan 4" : ""}!`
              : `Partial progress saved (${cleanedPicks.length}/${requiredCount} picks)${nextSecret ? " — kept secret with your password" : ""}!`,
          });
        }

        // Brand-new team list
        const id = crypto.randomUUID();
        const isSecret = rawPassword.length > 0 ? 1 : 0;
        const passwordHash = isSecret ? await hashEntryPassword(rawPassword) : null;

        await env.DB.prepare(
          `INSERT INTO entries (id, season, player_name, player_slug, picks_json, is_complete, is_secret, password_hash, submitted_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            id,
            season,
            playerName,
            playerSlug,
            JSON.stringify(cleanedPicks),
            isComplete,
            isSecret,
            passwordHash,
            nowIso,
            nowIso
          )
          .run();

        console.log(
          JSON.stringify({
            message: isComplete ? "entry_submitted" : "draft_created",
            season,
            playerName,
            pickCount: cleanedPicks.length,
            isSecret: Boolean(isSecret),
          })
        );

        return json(
          {
            ok: true,
            id,
            season,
            playerName,
            pickCount: cleanedPicks.length,
            isComplete: Boolean(isComplete),
            isSecret: Boolean(isSecret),
            submittedAt: nowIso,
            message: isComplete
              ? `Your ${season} roster of ${cleanedPicks.length} souls is submitted${isSecret ? " and hidden with your password until Jan 4" : ""}!`
              : `Partial progress saved (${cleanedPicks.length}/${requiredCount} picks)${isSecret ? " — kept secret with your password" : ""}!`,
          },
          201
        );
      }

      // ================= ADMIN ROUTES =================

      if (pathname === "/api/admin/login" && request.method === "POST") {
        if (!env.ADMIN_PASSWORD) {
          return json({ error: "ADMIN_PASSWORD secret is not configured on this Worker." }, 503);
        }
        const body = (await request.json().catch(() => null)) as { password?: string } | null;
        if (!body?.password || !(await timingSafePasswordMatch(body.password, env.ADMIN_PASSWORD))) {
          return json({ error: "Invalid commissioner password." }, 401);
        }
        const exp = Math.floor(Date.now() / 1000) + 86400;
        const token = await signSessionToken(env.ADMIN_PASSWORD, exp);
        const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
        const cookie = `${ADMIN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=86400${isLocal ? "" : "; Secure"}`;
        return json({ ok: true, authenticated: true }, 200, { "Set-Cookie": cookie });
      }

      if (pathname === "/api/admin/logout" && request.method === "POST") {
        const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
        const cookie = `${ADMIN_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${isLocal ? "" : "; Secure"}`;
        return json({ ok: true, authenticated: false }, 200, { "Set-Cookie": cookie });
      }

      if (pathname === "/api/admin/session" && request.method === "GET") {
        const authenticated = await isAdminAuthenticated(request, env);
        return json({ authenticated });
      }

      // All remaining /api/admin/* endpoints require authentication
      if (pathname.startsWith("/api/admin/")) {
        const authed = await isAdminAuthenticated(request, env);
        if (!authed) {
          return json({ error: "Unauthorized. Commissioner login required." }, 401);
        }

        // GET /api/admin/season/:year
        const adminSeasonMatch = /^\/api\/admin\/season\/(\d{4})$/.exec(pathname);
        if (adminSeasonMatch && request.method === "GET") {
          const year = Number(adminSeasonMatch[1]);
          const payload = await buildLiveSeasonPayload(request, env, year, true);
          if (!payload) return json({ error: `Season ${year} not found` }, 404);
          return json(payload);
        }

        // PATCH /api/admin/settings
        if (pathname === "/api/admin/settings" && request.method === "PATCH") {
          const body = (await request.json().catch(() => null)) as {
            season?: number;
            entriesLocked?: boolean;
            status?: string;
            entryDeadline?: string;
            eligibleStart?: string;
            eligibleEnd?: string;
          } | null;
          if (!body) return json({ error: "Invalid JSON" }, 400);
          const season = Number(body.season || env.ACTIVE_SEASON || "2027");
          const current = await env.DB.prepare(`SELECT * FROM season_settings WHERE season = ?`)
            .bind(season)
            .first<SeasonSettingsRow>();
          if (!current) return json({ error: `Season ${season} settings not found` }, 404);

          const locked = typeof body.entriesLocked === "boolean" ? (body.entriesLocked ? 1 : 0) : current.entries_locked;
          const status = body.status ?? (locked ? "active" : "open");
          const deadline = body.entryDeadline ?? current.entry_deadline_iso;
          const start = body.eligibleStart ?? current.eligible_start;
          const end = body.eligibleEnd ?? current.eligible_end;

          await env.DB.prepare(
            `UPDATE season_settings
             SET entries_locked = ?, status = ?, entry_deadline_iso = ?, eligible_start = ?, eligible_end = ?, updated_at = ?
             WHERE season = ?`
          )
            .bind(locked, status, deadline, start, end, new Date().toISOString(), season)
            .run();

          return json({ ok: true, season, entriesLocked: Boolean(locked), status, entryDeadline: deadline });
        }

        // PUT or DELETE /api/admin/entries/:id
        const entryMatch = /^\/api\/admin\/entries\/([a-zA-Z0-9-]+)$/.exec(pathname);
        if (entryMatch && request.method === "DELETE") {
          const entryId = entryMatch[1];
          await env.DB.prepare(`DELETE FROM entries WHERE id = ?`).bind(entryId).run();
          return json({ ok: true, deletedId: entryId });
        }

        if (entryMatch && request.method === "PUT") {
          const entryId = entryMatch[1];
          const body = (await request.json().catch(() => null)) as {
            playerName?: string;
            picks?: PlayerPick[];
          } | null;
          if (!body?.playerName || !Array.isArray(body.picks) || body.picks.length === 0) {
            return json({ error: "playerName and picks array required." }, 400);
          }
          const cleanName = body.playerName.trim();
          const cleaned = body.picks.map((p, idx) => ({
            pickNumber: idx + 1,
            displayName: (p.displayName || p.canonicalName || "").trim(),
            canonicalName: (p.canonicalName || p.displayName || "").trim(),
            wikidataId: p.wikidataId ?? null,
            birthDate: p.birthDate ?? null,
            ageAtStart: p.ageAtStart ?? null,
          }));
          await env.DB.prepare(
            `UPDATE entries SET player_name = ?, player_slug = ?, picks_json = ?, updated_at = ? WHERE id = ?`
          )
            .bind(cleanName, slugifyPlayer(cleanName), JSON.stringify(cleaned), new Date().toISOString(), entryId)
            .run();
          return json({ ok: true, id: entryId });
        }

        // POST /api/admin/deaths (confirm or update death & bonuses)
        if (pathname === "/api/admin/deaths" && request.method === "POST") {
          const body = (await request.json().catch(() => null)) as {
            season?: number;
            canonicalName?: string;
            birthDate?: string | null;
            deathDate?: string;
            ageAtDeath?: number;
            crimeBonus?: boolean;
            suicideBonus?: boolean;
            birthdayBonus?: boolean;
            notes?: string | null;
          } | null;

          if (!body?.canonicalName || !body.deathDate || typeof body.ageAtDeath !== "number") {
            return json({ error: "canonicalName, deathDate (YYYY-MM-DD), and numeric ageAtDeath are required." }, 400);
          }
          const season = Number(body.season || env.ACTIVE_SEASON || "2027");
          const canonicalName = body.canonicalName.trim();
          const deathDate = body.deathDate.slice(0, 10);
          const nowIso = new Date().toISOString();
          const id = crypto.randomUUID();

          const autoBirthday =
            typeof body.birthdayBonus === "boolean"
              ? body.birthdayBonus
              : Boolean(body.birthDate && body.birthDate.slice(5, 10) === deathDate.slice(5, 10));

          await env.DB.prepare(
            `INSERT INTO death_records
             (id, season, canonical_name, birth_date, death_date, age_at_death, source, crime_bonus, suicide_bonus, birthday_bonus, notes, active, confirmed_at)
             VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, 1, ?)
             ON CONFLICT(season, canonical_name) DO UPDATE SET
               birth_date = COALESCE(excluded.birth_date, death_records.birth_date),
               death_date = excluded.death_date,
               age_at_death = excluded.age_at_death,
               source = 'manual',
               crime_bonus = excluded.crime_bonus,
               suicide_bonus = excluded.suicide_bonus,
               birthday_bonus = excluded.birthday_bonus,
               notes = excluded.notes,
               active = 1,
               confirmed_at = excluded.confirmed_at`
          )
            .bind(
              id,
              season,
              canonicalName,
              body.birthDate ?? null,
              deathDate,
              Math.round(body.ageAtDeath),
              body.crimeBonus ? 1 : 0,
              body.suicideBonus ? 1 : 0,
              autoBirthday ? 1 : 0,
              body.notes ?? null,
              nowIso
            )
            .run();

          // Log Grim News Feed death events for players who drafted this celebrity (D1 entries or static baseline rosters)
          const entriesRes = await env.DB.prepare(`SELECT player_name, picks_json FROM entries WHERE season = ?`)
            .bind(season)
            .all<{ player_name: string; picks_json: string }>();

          const rosterList: Array<{ playerName: string; picks: PlayerPick[] }> = [];
          for (const row of entriesRes.results ?? []) {
            try {
              const picks = JSON.parse(row.picks_json) as PlayerPick[];
              if (Array.isArray(picks)) rosterList.push({ playerName: row.player_name, picks });
            } catch {
              continue;
            }
          }
          if (rosterList.length === 0) {
            const baseStatic = await loadStaticJson<{ players?: Array<{ name: string; picks: PlayerPick[] }> }>(
              request,
              env,
              `/data/${season}.json`
            );
            for (const bp of baseStatic?.players ?? []) {
              if (bp?.name && Array.isArray(bp.picks)) {
                rosterList.push({ playerName: bp.name, picks: bp.picks });
              }
            }
          }

          const affectedPlayers = Array.from(
            new Set(
              rosterList
                .filter((row) =>
                  row.picks.some(
                    (p) =>
                      (p.canonicalName || p.displayName || "").trim().toLowerCase() === canonicalName.toLowerCase() ||
                      (p.displayName || "").trim().toLowerCase() === canonicalName.toLowerCase()
                  )
                )
                .map((row) => row.playerName.trim())
                .filter(Boolean)
            )
          ).sort((a, b) => a.localeCompare(b));

          if (affectedPlayers.length > 0) {
            const fp = `manual-death:${season}:${canonicalName.toLowerCase()}`;
            await env.DB.prepare(
              `INSERT INTO sentinel_events
               (id, season, event_type, celebrity, canonical_name, player_name, message, fingerprint, dismissed, created_at)
               VALUES (?, ?, 'death', ?, ?, ?, ?, ?, 0, ?)
               ON CONFLICT(season, fingerprint) WHERE fingerprint IS NOT NULL DO UPDATE SET
                 player_name = excluded.player_name,
                 message = excluded.message,
                 dismissed = 0,
                 created_at = excluded.created_at`
            )
              .bind(
                crypto.randomUUID(),
                season,
                canonicalName,
                canonicalName,
                affectedPlayers.join(", ") || null,
                formatDeathFeedMessage(canonicalName, affectedPlayers, Math.round(body.ageAtDeath)),
                fp,
                nowIso
              )
              .run();
          }

          return json({ ok: true, canonicalName, deathDate, ageAtDeath: Math.round(body.ageAtDeath) });
        }

        // POST /api/admin/deaths/:id/undo
        const undoMatch = /^\/api\/admin\/deaths\/([a-zA-Z0-9-]+)\/undo$/.exec(pathname);
        if (undoMatch && request.method === "POST") {
          const deathId = undoMatch[1];
          const rec = await env.DB.prepare(`SELECT season, canonical_name FROM death_records WHERE id = ?`)
            .bind(deathId)
            .first<{ season: number; canonical_name: string }>();
          if (!rec) return json({ error: "Death record not found" }, 404);

          await env.DB.prepare(`UPDATE death_records SET active = 0 WHERE id = ?`).bind(deathId).run();
          await env.DB.prepare(
            `UPDATE sentinel_events SET dismissed = 1 WHERE season = ? AND canonical_name = ? AND event_type = 'death'`
          )
            .bind(rec.season, rec.canonical_name)
            .run();

          return json({ ok: true, undone: rec.canonical_name });
        }

        // POST /api/admin/sentinel/scan
        if (pathname === "/api/admin/sentinel/scan" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { season?: number };
          const season = Number(body.season || env.ACTIVE_SEASON || "2027");
          const result = await runSentinelScan(env, season);
          return json(result);
        }

        // POST /api/admin/sentinel/alert
        if (pathname === "/api/admin/sentinel/alert" && request.method === "POST") {
          const body = (await request.json().catch(() => null)) as {
            season?: number;
            celebrity?: string;
            message?: string;
            sourceUrl?: string;
          } | null;
          if (!body?.message?.trim()) return json({ error: "Alert message is required." }, 400);
          const season = Number(body.season || env.ACTIVE_SEASON || "2027");
          const id = crypto.randomUUID();
          const msg = body.message.trim().startsWith("Grim News Feed:")
            ? body.message.trim()
            : `Grim News Feed: ${body.message.trim()}`;
          await env.DB.prepare(
            `INSERT INTO sentinel_events (id, season, event_type, celebrity, canonical_name, message, source_url, source_title, created_at)
             VALUES (?, ?, 'alert', ?, ?, ?, ?, 'Commissioner Alert', ?)`
          )
            .bind(
              id,
              season,
              body.celebrity?.trim() || null,
              body.celebrity?.trim() || null,
              msg,
              body.sourceUrl?.trim() || null,
              new Date().toISOString()
            )
            .run();
          return json({ ok: true, id });
        }

        // DELETE /api/admin/sentinel/:id
        const sentinelDelMatch = /^\/api\/admin\/sentinel\/([a-zA-Z0-9-]+)$/.exec(pathname);
        if (sentinelDelMatch && request.method === "DELETE") {
          await env.DB.prepare(`UPDATE sentinel_events SET dismissed = 1 WHERE id = ?`)
            .bind(sentinelDelMatch[1])
            .run();
          return json({ ok: true });
        }

        // GET /api/admin/export/:year -> clean archive JSON ready to commit to public/data/<year>.json
        const exportMatch = /^\/api\/admin\/export\/(\d{4})$/.exec(pathname);
        if (exportMatch && request.method === "GET") {
          const year = Number(exportMatch[1]);
          const full = await buildLiveSeasonPayload(request, env, year, true);
          if (!full) return json({ error: `Season ${year} not found` }, 404);
          const standings = computeStandings(full as unknown as SeasonData);
          const summary = computeSeasonSummary(full as unknown as SeasonData, standings);
          const archiveSnapshot = {
            season: full.season,
            title: full.title,
            subtitle: full.subtitle,
            status: full.status,
            entriesLocked: full.entriesLocked,
            snapshotDate: new Date().toISOString().slice(0, 10),
            timezone: full.timezone,
            timezoneLabel: full.timezoneLabel,
            entryDeadline: full.entryDeadline,
            eligibleStart: full.eligibleStart,
            eligibleEnd: full.eligibleEnd,
            picksPerPlayer: full.picksPerPlayer,
            seasonFinalized: summary.isFinalized,
            winners: summary.champions,
            endOfSeasonBonuses: {
              quantityNotQuality: summary.quantityNotQuality,
              lastBlood: summary.lastBlood,
              firstBlood: summary.firstBlood,
            },
            rules: full.rules,
            celebrities: full.celebrities,
            players: (full.players as Array<Record<string, unknown>>).map((p) => ({
              name: p.name,
              picks: p.picks,
            })),
            sentinel: full.sentinel,
            standingsSnapshot: standings.map((s) => ({
              rank: s.rank,
              name: s.name,
              deaths: s.deaths,
              basePoints: s.basePoints,
              bonusPoints: s.bonusPoints,
              bonuses: s.bonuses,
              score: s.score,
            })),
          };
          return new Response(JSON.stringify(archiveSnapshot, null, 2), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="${year}.json"`,
              "Cache-Control": "no-store",
            },
          });
        }
      }

      return json({ error: "API route not found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: "api_unhandled_error", path: pathname, error: message }));
      return json({ error: "Internal server error" }, 500);
    }
  },

  async scheduled(controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext): Promise<void> {
    const tz = env.DEFAULT_TIMEZONE || "America/Bogota";
    const todayLocal = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    const runAll = async () => {
      const rowsRes = await env.DB.prepare(
        `SELECT season, status, entries_locked, entry_deadline_iso, eligible_start, eligible_end
         FROM season_settings
         WHERE status != 'archived'
         ORDER BY season ASC`
      ).all<SeasonSettingsRow>();

      const dueSeasons: number[] = [];
      for (const row of rowsRes.results ?? []) {
        const deadlinePassed = Date.now() > Date.parse(row.entry_deadline_iso);
        const locked = Boolean(row.entries_locked) || deadlinePassed;
        if (!locked) continue;
        if (todayLocal >= row.eligible_start && todayLocal <= row.eligible_end) {
          dueSeasons.push(row.season);
        }
      }

      if (dueSeasons.length === 0) {
        const fallback = Number(env.ACTIVE_SEASON || "2027");
        console.log(JSON.stringify({ message: "cron_sentinel_skipped_no_active_window", cron: controller.cron, todayLocal, fallback }));
        return;
      }

      for (const season of dueSeasons) {
        console.log(JSON.stringify({ message: "cron_sentinel_triggered", cron: controller.cron, season, todayLocal }));
        await runSentinelScan(env, season);
      }
    };

    ctx.waitUntil(runAll());
  },
} satisfies ExportedHandler<WorkerEnv>;
