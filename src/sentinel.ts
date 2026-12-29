import { calculateAgeOnDate, isEligibleDeathDate, type PlayerPick } from "./scoring";
import { batchCheckWikidataDeaths } from "./wikidata";

export interface SentinelRunResult {
  runId: string;
  season: number;
  checkedCount: number;
  deathsFound: number;
  alertsFound: number;
  status: "ok" | "partial" | "error";
  summary: string;
  newDeaths: Array<{ celebrity: string; deathDate: string; ageAtDeath: number }>;
  newAlerts: Array<{ celebrity: string; message: string; sourceUrl: string | null }>;
}

export interface NewsItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

const SENTINEL_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;

const SENTINEL_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    subject_is_target: { type: "boolean" },
    is_personal_health_or_death: { type: "boolean" },
    is_breaking_recent_event: { type: "boolean" },
    relevant: { type: "boolean" },
    severity: { type: "string", enum: ["death_report", "serious_health", "none"] },
    headlineIndex: { type: "integer" },
    summary: { type: "string" },
  },
  required: [
    "subject_is_target",
    "is_personal_health_or_death",
    "is_breaking_recent_event",
    "relevant",
    "severity",
    "headlineIndex",
    "summary",
  ],
  additionalProperties: false,
} as const;

const HEALTH_KEYWORDS =
  /\b(hospitalized|hospitalised|icu|intensive care|critical condition|cancer|stroke|heart attack|cardiac|hospice|surgery|emergency room|life support|coma|tumor|tumour|terminal|illness|health scare|rushed to hospital|died|dead at|passes away|passed away)\b/i;

const NOISE_KEYWORDS =
  /\b(cancer\s+(research|funding|patients?|trials?|treatment|treatments|charity|foundation|center|centre|drugs?|vaccine|vaccines|screening|bill|care|rates?|moonshot)|sued by|lawsuit|employee who died|worker who died|staffer who died|fan who died|co-?star|performed with|worked with|collaborated with|starred with|tribute to|mourns|pays tribute|remembers|reacts to death|on the death of|parody|meme|tweet|twitter|x post|defends|claps back|feud|slams|mocks|jokes?|satire|died laughing|died twice|dying of laughter|movie|film|trailer|season \d|episode|box office|netflix|hbo|album|tour dates|soundtrack|lookalike|biopic|character dies|role as|remake|anniversary of|political loneliness)\b/i;

const LEADING_TITLES = new Set([
  "king",
  "queen",
  "prince",
  "princess",
  "pope",
  "sir",
  "dr",
  "ayatollah",
  "lord",
  "lady",
  "president",
  "senator",
  "rep",
  "gov",
  "governor",
  "justice",
]);

const TRAILING_SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "v", "phd", "md", "esq"]);

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeText(str: string): string {
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b([a-z])\.\s*(?=[a-z]\.)/g, "$1")
    .replace(/\b([a-z])\.(?=\s|$)/g, "$1")
    .replace(/['’]s\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripOutletSuffix(title: string): string {
  const trimmed = title.trim();
  const stripped = trimmed.replace(/\s+-\s+[^-]+$/, "").trim();
  return stripped || trimmed;
}

export function headlineMentionsCelebrity(title: string, celebrityName: string): boolean {
  const normTitle = normalizeText(title);
  const normName = normalizeText(celebrityName);
  if (!normTitle || !normName) return false;

  const tokens = normName.split(" ").filter(Boolean);
  while (tokens.length > 1 && LEADING_TITLES.has(tokens[0])) tokens.shift();
  while (tokens.length > 1 && TRAILING_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();

  const coreTokens = tokens.filter((t) => t.length >= 2);
  if (coreTokens.length === 0) return false;

  const fullCore = coreTokens.join(" ");
  if (new RegExp(`\\b${escapeRegExp(fullCore)}\\b`).test(normTitle)) {
    return true;
  }

  const surname = coreTokens[coreTokens.length - 1];
  return new RegExp(`\\b${escapeRegExp(surname)}\\b`).test(normTitle);
}

export const MAX_NEWS_AGE_DAYS = 7;

export function isNewsItemRecent(
  item: Pick<NewsItem, "pubDate">,
  nowMs = Date.now(),
  maxAgeDays = MAX_NEWS_AGE_DAYS
): boolean {
  const raw = (item.pubDate || "").trim();
  if (!raw) return false;
  const publishedMs = Date.parse(raw);
  if (!Number.isFinite(publishedMs)) return false;
  const maxFutureMs = nowMs + 24 * 3600 * 1000;
  if (publishedMs > maxFutureMs) return false;
  return nowMs - publishedMs <= maxAgeDays * 24 * 3600 * 1000;
}

export function filterCandidateHeadlines(
  celebrityName: string,
  items: NewsItem[],
  nowMs = Date.now()
): NewsItem[] {
  return items.filter((it) => {
    if (!isNewsItemRecent(it, nowMs)) return false;
    const coreTitle = stripOutletSuffix(it.title);
    if (!headlineMentionsCelebrity(coreTitle, celebrityName)) return false;
    if (NOISE_KEYWORDS.test(coreTitle)) return false;
    return HEALTH_KEYWORDS.test(coreTitle);
  });
}

export interface DeathRosterLookupEntry {
  canonicalName: string;
  players: string[];
  ageAtDeath?: number | null;
}

export function formatDeathFeedMessage(
  celebrityName: string,
  players: string[],
  ageAtDeath?: number | null
): string {
  const uniquePlayers = Array.from(new Set(players.map((p) => p.trim()).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b)
  );
  const agePart =
    typeof ageAtDeath === "number" && Number.isFinite(ageAtDeath) ? ` (Age ${Math.round(ageAtDeath)})` : "";
  const playersPart = uniquePlayers.length > 0 ? ` — Picked by: ${uniquePlayers.join(", ")}` : "";
  return `${celebrityName} declared dead${agePart}${playersPart}`;
}

export function consolidateDeathEvents<
  T extends {
    type?: string;
    celebrity?: string | null;
    canonicalName?: string | null;
    player?: string | null;
    message?: string;
  },
>(events: T[], rosterLookup?: Map<string, DeathRosterLookupEntry>): T[] {
  const output: T[] = [];
  const deathEntries = new Map<
    string,
    { index: number; canonicalName: string; players: Set<string>; ageAtDeath: number | null }
  >();

  for (const ev of events) {
    if (ev.type !== "death") {
      output.push(ev);
      continue;
    }

    const rawName = (ev.canonicalName || ev.celebrity || "").trim();
    const info = rosterLookup?.get(rawName.toLowerCase());
    const canonicalName = info?.canonicalName || rawName;
    const key = canonicalName.toLowerCase();

    const parsedAgeMatch = /\(Age\s+(\d+)\b/i.exec(ev.message || "");
    const extractedAge = parsedAgeMatch ? Number(parsedAgeMatch[1]) : null;
    const resolvedAge =
      typeof info?.ageAtDeath === "number" && Number.isFinite(info.ageAtDeath)
        ? info.ageAtDeath
        : extractedAge;

    let entry = deathEntries.get(key);
    if (!entry) {
      entry = {
        index: output.length,
        canonicalName,
        players: new Set<string>(),
        ageAtDeath: resolvedAge,
      };
      deathEntries.set(key, entry);
      output.push({ ...ev });
    } else if (entry.ageAtDeath === null && resolvedAge !== null) {
      entry.ageAtDeath = resolvedAge;
    }

    if (typeof ev.player === "string" && ev.player.trim()) {
      for (const p of ev.player.split(/,\s*/)) {
        const trimmed = p.trim();
        if (trimmed) entry.players.add(trimmed);
      }
    }
    if (info?.players) {
      for (const p of info.players) {
        const trimmed = p.trim();
        if (trimmed) entry.players.add(trimmed);
      }
    }
  }

  for (const entry of deathEntries.values()) {
    const sortedPlayers = Array.from(entry.players).sort((a, b) => a.localeCompare(b));
    const current = output[entry.index];
    output[entry.index] = {
      ...current,
      celebrity: entry.canonicalName,
      canonicalName: entry.canonicalName,
      player: sortedPlayers.join(", ") || null,
      message: formatDeathFeedMessage(entry.canonicalName, sortedPlayers, entry.ageAtDeath),
    };
  }

  return output;
}

export function getThreeMonthCutoffMs(nowMs = Date.now()): number {
  const cutoff = new Date(nowMs);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 3);
  return cutoff.getTime();
}

export function filterRecentSentinelEvents<
  T extends { timestamp?: string | null; displayTime?: string | null },
>(events: T[], nowMs = Date.now()): T[] {
  const cutoffMs = getThreeMonthCutoffMs(nowMs);
  return events.filter((ev) => {
    const raw = ev.timestamp || ev.displayTime || "";
    const parsedMs = Date.parse(raw);
    if (!Number.isFinite(parsedMs)) return false;
    return parsedMs > cutoffMs;
  });
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
}

function parseGoogleNewsRss(xml: string): NewsItem[] {
  const items: NewsItem[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) !== null && items.length < 6) {
    const block = match[1];
    const title = decodeXmlEntities(/<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "");
    const link = decodeXmlEntities(/<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "");
    const pubDate = decodeXmlEntities(/<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1] ?? "");
    const source = decodeXmlEntities(/<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)?.[1] ?? "");
    if (title && link) {
      items.push({ title, link, pubDate, source });
    }
  }
  return items;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchGoogleNewsHealth(celebrityName: string, nowMs = Date.now()): Promise<NewsItem[]> {
  const cutoffDate = new Date(nowMs - MAX_NEWS_AGE_DAYS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const q = `"${celebrityName}" (hospitalized OR cancer OR "critical condition" OR hospice OR stroke OR "heart attack" OR died OR "passed away") -"cancer research" -"cancer patients" -"clinical trial" after:${cutoffDate} when:7d`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; YowzahDeathPoolSentinel/2027)",
        Accept: "application/rss+xml, application/xml, text/xml",
      },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return parseGoogleNewsRss(xml);
  } catch {
    return [];
  }
}

export interface AiAlertAssessment {
  relevant: boolean;
  severity: "death_report" | "serious_health" | "none";
  summary: string;
  headlineIndex: number;
  chosenItem: NewsItem;
}

function parseJsonObjectFromString(text: string): Record<string, unknown> | null {
  const jsonMatch = /\{[\s\S]*\}/.exec(text.trim());
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseWorkersAiJson(aiRes: unknown): Record<string, unknown> | null {
  if (typeof aiRes === "string") {
    return parseJsonObjectFromString(aiRes);
  }
  if (!aiRes || typeof aiRes !== "object" || Array.isArray(aiRes)) {
    return null;
  }

  const obj = aiRes as {
    response?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
  };

  if (obj.response !== undefined && obj.response !== null) {
    if (typeof obj.response === "object" && !Array.isArray(obj.response)) {
      return obj.response as Record<string, unknown>;
    }
    if (typeof obj.response === "string") {
      return parseJsonObjectFromString(obj.response);
    }
  }

  const choiceContent = obj.choices?.[0]?.message?.content;
  if (choiceContent !== undefined && choiceContent !== null) {
    if (typeof choiceContent === "object" && !Array.isArray(choiceContent)) {
      return choiceContent as Record<string, unknown>;
    }
    if (typeof choiceContent === "string") {
      return parseJsonObjectFromString(choiceContent);
    }
  }

  return null;
}

export async function evaluateWithWorkersAi(
  env: Env,
  celebrityName: string,
  age: number | null,
  items: NewsItem[],
  nowMs = Date.now()
): Promise<AiAlertAssessment | null> {
  const candidateItems = filterCandidateHeadlines(celebrityName, items, nowMs);
  if (candidateItems.length === 0) return null;

  if (!env.AI) {
    console.warn(
      JSON.stringify({
        message: "workers_ai_sentinel_skipped",
        celebrity: celebrityName,
        reason: "AI binding unavailable",
      })
    );
    return null;
  }

  try {
    const todayIsoDate = new Date(nowMs).toISOString().slice(0, 10);
    const headlineList = candidateItems
      .slice(0, 4)
      .map((it, idx) => `${idx}. [${it.source || "News"} | ${it.pubDate}] ${it.title}`)
      .join("\n");

    const prompt = [
      `You are the strict filter for the Death Pool Grim News Feed.`,
      `Today's date (UTC): ${todayIsoDate}.`,
      `Target celebrity: ${celebrityName}${age !== null ? ` (age ${age})` : ""}.`,
      `Candidate headlines (published within the last ${MAX_NEWS_AGE_DAYS} days):`,
      headlineList,
      ``,
      `Evaluate whether ANY headline should be shown in the feed. Only mark relevant=true if ALL THREE conditions are clearly true:`,
      `1. subject_is_target: ${celebrityName} personally is the person who died or is experiencing the serious illness/hospitalization. NEVER true if the death/illness happened to someone they worked with, performed with, employed, knew, or reacted to.`,
      `2. is_personal_health_or_death: The headline reports an actual death or acute serious personal medical crisis (hospitalization, ICU, hospice, coma, life support, stroke, heart attack, new cancer/terminal diagnosis, emergency surgery). NEVER true for politics, policy, cancer research/FDA/government trials, lawsuits, social media drama, parody/jokes/metaphors (e.g. "died twice"), or movie/TV roles.`,
      `3. is_breaking_recent_event: It reports a brand-new death or new/active medical crisis that happened within the last ${MAX_NEWS_AGE_DAYS} days relative to ${todayIsoDate}. NEVER true for old articles, re-indexed stories from prior months, opinion essays, political/legacy profiles, retrospectives, or passing references to an old/already-known diagnosis.`,
      ``,
      `Default to relevant=false whenever uncertain.`,
      `If relevant=true, set headlineIndex to the best matching candidate index (0-${Math.min(candidateItems.length, 4) - 1}), severity to "death_report" or "serious_health", and summary to one concise factual sentence starting with "Grim News Feed: " that explicitly names ${celebrityName}.`,
      `If relevant=false, set severity="none", headlineIndex=0, and summary="".`,
    ].join("\n");

    const aiRes = await env.AI.run(SENTINEL_AI_MODEL, {
      messages: [
        { role: "system", content: "You are a strict factual news classifier. Return only JSON matching the schema." },
        { role: "user", content: prompt },
      ],
      response_format: {
        type: "json_schema",
        json_schema: SENTINEL_RESPONSE_SCHEMA,
      },
      max_tokens: 260,
      temperature: 0,
    });

    const parsed = parseWorkersAiJson(aiRes);
    if (!parsed) {
      console.error(
        JSON.stringify({
          message: "workers_ai_sentinel_error",
          celebrity: celebrityName,
          error: "Unable to parse JSON object from Workers AI response",
        })
      );
      return null;
    }

    const severity = parsed.severity;
    const idx = parsed.headlineIndex;
    const rawSummary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";

    if (
      parsed.relevant !== true ||
      parsed.subject_is_target !== true ||
      parsed.is_personal_health_or_death !== true ||
      parsed.is_breaking_recent_event !== true ||
      (severity !== "death_report" && severity !== "serious_health") ||
      typeof idx !== "number" ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= candidateItems.length ||
      rawSummary.length <= 15 ||
      !headlineMentionsCelebrity(rawSummary, celebrityName)
    ) {
      return null;
    }

    const summaryText = rawSummary.startsWith("Grim News Feed:")
      ? rawSummary
      : `Grim News Feed: ${rawSummary}`;

    return {
      relevant: true,
      severity,
      summary: summaryText,
      headlineIndex: idx,
      chosenItem: candidateItems[idx],
    };
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "workers_ai_sentinel_error",
        celebrity: celebrityName,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}

export async function runSentinelScan(env: Env, season: number): Promise<SentinelRunResult> {
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO sentinel_runs (id, season, checked_count, deaths_found, alerts_found, status, summary, started_at)
     VALUES (?, ?, 0, 0, 0, 'running', 'Scan in progress', ?)`
  )
    .bind(runId, season, startedAt)
    .run();

  try {
    const settings = await env.DB.prepare(`SELECT * FROM season_settings WHERE season = ?`)
      .bind(season)
      .first<{ eligible_start: string; eligible_end: string }>();

    const eligibleStart = settings?.eligible_start ?? `${season}-01-05`;
    const eligibleEnd = settings?.eligible_end ?? `${season}-12-31`;

    // Load all entries for the season
    const entriesRes = await env.DB.prepare(`SELECT player_name, picks_json FROM entries WHERE season = ?`)
      .bind(season)
      .all<{ player_name: string; picks_json: string }>();

    // Load existing death records (including active=0 admin-undone ones so we never re-trigger an undone death!)
    const deathsRes = await env.DB.prepare(
      `SELECT canonical_name, active FROM death_records WHERE season = ?`
    )
      .bind(season)
      .all<{ canonical_name: string; active: number }>();

    const knownDeathOrUndone = new Set<string>();
    for (const row of deathsRes.results ?? []) {
      knownDeathOrUndone.add(row.canonical_name);
    }

    const baseStatic = await (async (): Promise<{
      celebrities?: Record<string, { birthDate?: string | null; age?: number | null; wikidataId?: string | null; deceased?: boolean }>;
      players?: Array<{ name: string; picks: PlayerPick[] }>;
    } | null> => {
      try {
        if (!env.ASSETS) return null;
        const assetRes = await env.ASSETS.fetch(new Request(`https://assets.local/data/${season}.json`));
        if (!assetRes.ok) return null;
        return (await assetRes.json()) as {
          celebrities?: Record<string, { birthDate?: string | null; age?: number | null; wikidataId?: string | null; deceased?: boolean }>;
          players?: Array<{ name: string; picks: PlayerPick[] }>;
        };
      } catch {
        return null;
      }
    })();

    if (baseStatic?.celebrities) {
      for (const [celebName, rec] of Object.entries(baseStatic.celebrities)) {
        if (rec?.deceased) {
          knownDeathOrUndone.add(celebName);
        }
      }
    }

    // Build unique living celebrity targets + who drafted them
    const targetMap = new Map<
      string,
      { canonicalName: string; wikidataId: string | null; birthDate: string | null; age: number | null; players: string[] }
    >();

    const rosterRows: Array<{ playerName: string; picks: PlayerPick[] }> = [];
    for (const row of entriesRes.results ?? []) {
      try {
        const picks = JSON.parse(row.picks_json) as PlayerPick[];
        if (Array.isArray(picks)) rosterRows.push({ playerName: row.player_name, picks });
      } catch {
        continue;
      }
    }
    if (rosterRows.length === 0 && Array.isArray(baseStatic?.players)) {
      for (const pl of baseStatic.players) {
        if (pl?.name && Array.isArray(pl.picks)) {
          rosterRows.push({ playerName: pl.name, picks: pl.picks });
        }
      }
    }

    for (const row of rosterRows) {
      for (const p of row.picks) {
        const key = (p.canonicalName || p.displayName || "").trim();
        if (!key) continue;
        const baseRec = baseStatic?.celebrities?.[key];
        const existing = targetMap.get(key);
        if (existing) {
          if (!existing.players.includes(row.playerName)) {
            existing.players.push(row.playerName);
          }
          if (!existing.wikidataId && (p.wikidataId || baseRec?.wikidataId)) {
            existing.wikidataId = p.wikidataId ?? baseRec?.wikidataId ?? null;
          }
          if (!existing.birthDate && (p.birthDate || baseRec?.birthDate)) {
            existing.birthDate = p.birthDate ?? baseRec?.birthDate ?? null;
          }
        } else {
          const birthDate = p.birthDate ?? baseRec?.birthDate ?? null;
          const age =
            p.ageAtStart ??
            baseRec?.age ??
            (birthDate ? calculateAgeOnDate(birthDate, new Date().toISOString().slice(0, 10)) : null);
          targetMap.set(key, {
            canonicalName: key,
            wikidataId: p.wikidataId ?? baseRec?.wikidataId ?? null,
            birthDate,
            age,
            players: [row.playerName],
          });
        }
      }
    }

    const livingTargets = Array.from(targetMap.values()).filter((t) => !knownDeathOrUndone.has(t.canonicalName));

    if (livingTargets.length === 0) {
      const summary = "No active living picks to monitor yet for this season.";
      await env.DB.prepare(
        `UPDATE sentinel_runs SET checked_count = 0, deaths_found = 0, alerts_found = 0, status = 'ok', summary = ?, finished_at = ? WHERE id = ?`
      )
        .bind(summary, new Date().toISOString(), runId)
        .run();
      return {
        runId,
        season,
        checkedCount: 0,
        deathsFound: 0,
        alertsFound: 0,
        status: "ok",
        summary,
        newDeaths: [],
        newAlerts: [],
      };
    }

    const newDeaths: SentinelRunResult["newDeaths"] = [];
    const newAlerts: SentinelRunResult["newAlerts"] = [];

    // 1) Batch-check Wikidata P570 (with Wikipedia cross-check) for confirmed deaths
    const wikidataResults = await batchCheckWikidataDeaths(livingTargets);
    for (const target of livingTargets) {
      const check = wikidataResults.get(target.canonicalName);
      if (!check || !check.deathDate) continue;
      if (!isEligibleDeathDate(check.deathDate, eligibleStart, eligibleEnd)) continue;

      if (check.verifiedByWikipedia) {
        const birthDate = check.birthDate ?? target.birthDate;
        const ageAtDeath =
          (birthDate ? calculateAgeOnDate(birthDate, check.deathDate) : target.age) ?? 100;
        const birthdayBonus =
          birthDate && check.deathDate && birthDate.slice(5, 10) === check.deathDate.slice(5, 10) ? 1 : 0;

        await env.DB.prepare(
          `INSERT OR IGNORE INTO death_records
           (id, season, canonical_name, wikidata_id, birth_date, death_date, age_at_death, source, source_url, birthday_bonus, active, confirmed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'auto-wikidata', ?, ?, 1, ?)`
        )
          .bind(
            crypto.randomUUID(),
            season,
            target.canonicalName,
            check.wikidataId,
            birthDate,
            check.deathDate,
            ageAtDeath,
            check.wikipediaUrl,
            birthdayBonus,
            new Date().toISOString()
          )
          .run();

        const sortedPlayers = Array.from(new Set(target.players.map((p) => p.trim()).filter(Boolean))).sort((a, b) =>
          a.localeCompare(b)
        );
        const fp = await sha256Hex(`death:${season}:${target.canonicalName}`);
        await env.DB.prepare(
          `INSERT OR IGNORE INTO sentinel_events
           (id, season, event_type, celebrity, canonical_name, player_name, message, source_url, source_title, fingerprint, created_at)
           VALUES (?, ?, 'death', ?, ?, ?, ?, ?, 'Wikipedia / Wikidata Auto-Confirmed', ?, ?)`
        )
          .bind(
            crypto.randomUUID(),
            season,
            target.canonicalName,
            target.canonicalName,
            sortedPlayers.join(", ") || null,
            formatDeathFeedMessage(target.canonicalName, sortedPlayers, ageAtDeath),
            check.wikipediaUrl,
            fp,
            new Date().toISOString()
          )
          .run();

        newDeaths.push({ celebrity: target.canonicalName, deathDate: check.deathDate, ageAtDeath });
        knownDeathOrUndone.add(target.canonicalName);
      } else {
        // Wikidata has a P570 date not yet corroborated by Wikipedia summary -> raise high-priority Sentinel Alert
        const fp = await sha256Hex(`wikidata-unverified:${season}:${target.canonicalName}:${check.deathDate}`);
        const msg = `Grim News Feed: Wikidata lists a possible death date (${check.deathDate}) for ${target.canonicalName}; awaiting Wikipedia/commissioner verification.`;
        const inserted = await env.DB.prepare(
          `INSERT OR IGNORE INTO sentinel_events
           (id, season, event_type, celebrity, canonical_name, message, source_url, source_title, fingerprint, created_at)
           VALUES (?, ?, 'alert', ?, ?, ?, ?, 'Wikidata Monitor', ?, ?)`
        )
          .bind(
            crypto.randomUUID(),
            season,
            target.canonicalName,
            target.canonicalName,
            msg,
            check.wikipediaUrl,
            fp,
            new Date().toISOString()
          )
          .run();
        if ((inserted.meta?.changes ?? 0) > 0) {
          newAlerts.push({ celebrity: target.canonicalName, message: msg, sourceUrl: check.wikipediaUrl });
        }
      }
    }

    // 2) News RSS + Workers AI health scan on a bounded slice per run (staying comfortably within Worker subrequest limits)
    // Prioritize multi-picked celebs and rotate deterministically by 6-hour time slot across all living celebs
    const remainingLiving = livingTargets
      .filter((t) => !knownDeathOrUndone.has(t.canonicalName))
      .sort((a, b) => b.players.length - a.players.length || a.canonicalName.localeCompare(b.canonicalName));

    const maxNewsChecks = 12;
    const slot = Math.floor(Date.now() / (6 * 3600 * 1000));
    const offset = remainingLiving.length > maxNewsChecks ? (slot * maxNewsChecks) % remainingLiving.length : 0;
    const newsSlice: typeof remainingLiving = [];
    for (let i = 0; i < Math.min(maxNewsChecks, remainingLiving.length); i++) {
      newsSlice.push(remainingLiving[(offset + i) % remainingLiving.length]);
    }

    const scanNowMs = Date.now();
    for (const target of newsSlice) {
      const items = await fetchGoogleNewsHealth(target.canonicalName, scanNowMs);
      if (items.length === 0) continue;
      const assessment = await evaluateWithWorkersAi(env, target.canonicalName, target.age, items, scanNowMs);
      if (!assessment || !assessment.relevant) continue;

      // Deduplicate over a 7-day window (including dismissed rows) to avoid repeating the same story
      // or re-inserting commissioner-dismissed noise, while still allowing illness -> death escalation.
      const recent = await env.DB.prepare(
        `SELECT event_type, message FROM sentinel_events
         WHERE season = ? AND canonical_name = ? AND created_at >= datetime('now', '-7 days')
         LIMIT 10`
      )
        .bind(season, target.canonicalName)
        .all<{ event_type: string; message: string }>();

      const recentRows = recent.results ?? [];
      if (assessment.severity === "serious_health" && recentRows.length > 0) {
        continue;
      }
      if (
        assessment.severity === "death_report" &&
        recentRows.some(
          (r) =>
            r.event_type === "death" ||
            /\b(died|dead|passed away|passes away|death)\b/i.test(r.message || "")
        )
      ) {
        continue;
      }

      const chosen = assessment.chosenItem;
      const parsedPubMs = Date.parse(chosen.pubDate || "");
      const eventCreatedAt =
        Number.isFinite(parsedPubMs) && parsedPubMs <= scanNowMs
          ? new Date(parsedPubMs).toISOString()
          : new Date(scanNowMs).toISOString();
      const dayBucket = eventCreatedAt.slice(0, 10);
      const fp = await sha256Hex(`alert:${season}:${target.canonicalName}:${dayBucket}:${assessment.severity}`);

      const inserted = await env.DB.prepare(
        `INSERT OR IGNORE INTO sentinel_events
         (id, season, event_type, celebrity, canonical_name, message, source_url, source_title, fingerprint, created_at)
         VALUES (?, ?, 'alert', ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          crypto.randomUUID(),
          season,
          target.canonicalName,
          target.canonicalName,
          assessment.summary,
          chosen.link,
          chosen.source || "Google News",
          fp,
          eventCreatedAt
        )
        .run();

      if ((inserted.meta?.changes ?? 0) > 0) {
        newAlerts.push({
          celebrity: target.canonicalName,
          message: assessment.summary,
          sourceUrl: chosen.link,
        });
      }
    }

    const summary = `Checked ${livingTargets.length} targets on Wikidata & ${newsSlice.length} on News RSS. Auto-confirmed ${newDeaths.length} death(s), logged ${newAlerts.length} health alert(s).`;
    await env.DB.prepare(
      `UPDATE sentinel_runs
       SET checked_count = ?, deaths_found = ?, alerts_found = ?, status = 'ok', summary = ?, finished_at = ?
       WHERE id = ?`
    )
      .bind(livingTargets.length, newDeaths.length, newAlerts.length, summary, new Date().toISOString(), runId)
      .run();

    console.log(
      JSON.stringify({
        message: "sentinel_scan_complete",
        season,
        checkedCount: livingTargets.length,
        deathsFound: newDeaths.length,
        alertsFound: newAlerts.length,
      })
    );

    return {
      runId,
      season,
      checkedCount: livingTargets.length,
      deathsFound: newDeaths.length,
      alertsFound: newAlerts.length,
      status: "ok",
      summary,
      newDeaths,
      newAlerts,
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "sentinel_scan_failed", season, error: errMsg }));
    await env.DB.prepare(
      `UPDATE sentinel_runs SET status = 'error', summary = ?, finished_at = ? WHERE id = ?`
    )
      .bind(`Scan failed: ${errMsg}`, new Date().toISOString(), runId)
      .run();
    throw error;
  }
}
