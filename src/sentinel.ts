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

interface NewsItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

const HEALTH_KEYWORDS =
  /\b(hospitalized|hospitalised|icu|intensive care|critical condition|cancer|stroke|heart attack|cardiac|hospice|surgery|emergency room|life support|coma|tumor|tumour|terminal|illness|health scare|rushed to hospital|died|dead at|passes away|passed away)\b/i;

const NOISE_KEYWORDS =
  /\b(movie|film|trailer|season \d|episode|box office|netflix|hbo|album|tour dates|soundtrack|lookalike|biopic|character dies|role as|remake|anniversary of)\b/i;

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

async function fetchGoogleNewsHealth(celebrityName: string): Promise<NewsItem[]> {
  const q = `"${celebrityName}" (hospitalized OR cancer OR "critical condition" OR hospice OR stroke OR "heart attack" OR died OR "passed away") when:7d`;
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

interface AiAlertAssessment {
  relevant: boolean;
  severity: "death_report" | "serious_health" | "none";
  summary: string;
  headlineIndex: number;
}

async function evaluateWithWorkersAi(
  env: Env,
  celebrityName: string,
  age: number | null,
  items: NewsItem[]
): Promise<AiAlertAssessment | null> {
  const candidateItems = items.filter((it) => {
    const lower = it.title.toLowerCase();
    const lastName = celebrityName.split(/\s+/).pop()?.toLowerCase() ?? "";
    if (lastName.length >= 3 && !lower.includes(lastName)) return false;
    if (NOISE_KEYWORDS.test(it.title)) return false;
    return HEALTH_KEYWORDS.test(it.title);
  });

  if (candidateItems.length === 0) return null;

  // Try Cloudflare Workers AI (free tier) to filter hoaxes/noise and craft a clean 1-sentence Sentinel Alert
  if (env.AI) {
    try {
      const headlineList = candidateItems
        .slice(0, 4)
        .map((it, idx) => `${idx}. [${it.source || "News"} | ${it.pubDate}] ${it.title}`)
        .join("\n");

      const prompt = [
        `You are the Grim News Feed, a factual news monitor tracking real deaths and serious medical/health events for public figures.`,
        `Subject: ${celebrityName}${age !== null ? ` (age ${age})` : ""}.`,
        `Recent headlines (last 7 days):`,
        headlineList,
        ``,
        `Rules:`,
        `- Ignore celebrity death hoaxes unless major outlets are explicitly debunking a viral rumor.`,
        `- Ignore movie roles, fictional characters, old retrospectives, or unrelated people with a similar name.`,
        `- Only mark relevant=true if there is a real recent death report, hospitalization, ICU admission, cancer/terminal diagnosis, stroke, heart attack, major surgery, or major public health scare about ${celebrityName}.`,
        `- Return ONLY valid JSON with no markdown fences: {"relevant":boolean,"severity":"death_report"|"serious_health"|"none","headlineIndex":number,"summary":"One concise factual sentence starting with 'Grim News Feed: '"}`,
      ].join("\n");

      const aiRes = (await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
        messages: [
          { role: "system", content: "Respond only with compact valid JSON." },
          { role: "user", content: prompt },
        ],
        max_tokens: 180,
        temperature: 0.1,
      })) as { response?: string };

      const raw = (aiRes?.response ?? "").trim();
      const jsonMatch = /\{[\s\S]*\}/.exec(raw);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as Partial<AiAlertAssessment>;
        if (parsed.relevant === true && typeof parsed.summary === "string" && parsed.summary.trim().length > 10) {
          const idx =
            typeof parsed.headlineIndex === "number" &&
            parsed.headlineIndex >= 0 &&
            parsed.headlineIndex < candidateItems.length
              ? parsed.headlineIndex
              : 0;
          const summaryText = parsed.summary.trim().startsWith("Grim News Feed:")
            ? parsed.summary.trim()
            : `Grim News Feed: ${parsed.summary.trim()}`;
          return {
            relevant: true,
            severity: parsed.severity === "death_report" ? "death_report" : "serious_health",
            summary: summaryText,
            headlineIndex: idx,
          };
        }
        return null;
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "workers_ai_sentinel_fallback",
          celebrity: celebrityName,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }

  // Fallback without AI: only alert on strong reputable medical/death headline
  const top = candidateItems[0];
  const ageSuffix = age !== null ? ` (${age})` : "";
  return {
    relevant: true,
    severity: /\b(died|dead at|passes away|passed away)\b/i.test(top.title) ? "death_report" : "serious_health",
    summary: `Grim News Feed: ${celebrityName}${ageSuffix} — ${top.title}`,
    headlineIndex: 0,
  };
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

        for (const player of target.players) {
          const fp = await sha256Hex(`death:${season}:${target.canonicalName}:${player}`);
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
              player,
              `${target.canonicalName} auto-confirmed DIED 💀 via Wikidata/Wikipedia (Age ${ageAtDeath}, Player: ${player})`,
              check.wikipediaUrl,
              fp,
              new Date().toISOString()
            )
            .run();
        }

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

    for (const target of newsSlice) {
      const items = await fetchGoogleNewsHealth(target.canonicalName);
      if (items.length === 0) continue;
      const assessment = await evaluateWithWorkersAi(env, target.canonicalName, target.age, items);
      if (!assessment || !assessment.relevant) continue;

      const chosen = items[assessment.headlineIndex] ?? items[0];
      const dayBucket = new Date().toISOString().slice(0, 10);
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
          new Date().toISOString()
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
