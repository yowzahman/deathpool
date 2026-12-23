import { calculateAgeOnDate } from "./scoring";

export interface CelebrityLookupResult {
  wikidataId: string;
  canonicalName: string;
  description: string;
  birthDate: string | null;
  age: number | null;
  alreadyDeceased: boolean;
  deathDate: string | null;
  wikipediaUrl: string | null;
}

const USER_AGENT = "YowzahDeathPool/2027 (https://deathpool2027.yowzahdesign.com; contact@yowzahdesign.com)";

function parseWikidataTime(claim: unknown): string | null {
  try {
    const arr = claim as Array<{
      mainsnak?: { datavalue?: { value?: { time?: string; precision?: number } } };
      rank?: string;
    }>;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    // Prefer preferred rank, otherwise first normal rank
    const preferred = arr.find((c) => c.rank === "preferred") ?? arr.find((c) => c.rank !== "deprecated") ?? arr[0];
    const raw = preferred?.mainsnak?.datavalue?.value?.time;
    if (!raw || typeof raw !== "string") return null;
    // Format: +1942-11-20T00:00:00Z
    const m = /^\+?(\d{4})-(\d{2})-(\d{2})/.exec(raw);
    if (!m) return null;
    const year = m[1];
    const month = m[2] === "00" ? "01" : m[2];
    const day = m[3] === "00" ? "01" : m[3];
    return `${year}-${month}-${day}`;
  } catch {
    return null;
  }
}

function isHumanEntity(claims: Record<string, unknown> | undefined): boolean {
  const p31 = claims?.P31 as Array<{
    mainsnak?: { datavalue?: { value?: { id?: string } } };
  }> | undefined;
  if (!Array.isArray(p31)) return false;
  return p31.some((c) => c?.mainsnak?.datavalue?.value?.id === "Q5");
}

export async function searchCelebrities(query: string, referenceDate?: string): Promise<CelebrityLookupResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const searchUrl = new URL("https://www.wikidata.org/w/api.php");
  searchUrl.searchParams.set("action", "wbsearchentities");
  searchUrl.searchParams.set("search", trimmed);
  searchUrl.searchParams.set("language", "en");
  searchUrl.searchParams.set("format", "json");
  searchUrl.searchParams.set("limit", "8");
  searchUrl.searchParams.set("type", "item");

  const searchRes = await fetch(searchUrl.toString(), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!searchRes.ok) return [];

  const searchJson = (await searchRes.json()) as {
    search?: Array<{ id: string; label?: string; description?: string }>;
  };
  const candidates = searchJson.search ?? [];
  if (candidates.length === 0) return [];

  const ids = candidates.map((c) => c.id).join("|");
  const entitiesUrl = new URL("https://www.wikidata.org/w/api.php");
  entitiesUrl.searchParams.set("action", "wbgetentities");
  entitiesUrl.searchParams.set("ids", ids);
  entitiesUrl.searchParams.set("props", "labels|descriptions|claims|sitelinks");
  entitiesUrl.searchParams.set("languages", "en");
  entitiesUrl.searchParams.set("sitefilter", "enwiki");
  entitiesUrl.searchParams.set("format", "json");

  const entRes = await fetch(entitiesUrl.toString(), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!entRes.ok) return [];

  const entJson = (await entRes.json()) as {
    entities?: Record<
      string,
      {
        id: string;
        labels?: { en?: { value?: string } };
        descriptions?: { en?: { value?: string } };
        claims?: Record<string, unknown>;
        sitelinks?: { enwiki?: { title?: string } };
      }
    >;
  };

  const refDate = referenceDate || new Date().toISOString().slice(0, 10);
  const results: CelebrityLookupResult[] = [];

  for (const cand of candidates) {
    const ent = entJson.entities?.[cand.id];
    if (!ent || !isHumanEntity(ent.claims)) continue;
    const birthDate = parseWikidataTime(ent.claims?.P569);
    const deathDate = parseWikidataTime(ent.claims?.P570);
    const wikiTitle = ent.sitelinks?.enwiki?.title;
    const wikipediaUrl = wikiTitle
      ? `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTitle.replace(/ /g, "_"))}`
      : null;

    results.push({
      wikidataId: ent.id,
      canonicalName: ent.labels?.en?.value || cand.label || trimmed,
      description: ent.descriptions?.en?.value || cand.description || "",
      birthDate,
      age: birthDate ? calculateAgeOnDate(birthDate, deathDate || refDate) : null,
      alreadyDeceased: Boolean(deathDate),
      deathDate,
      wikipediaUrl,
    });
  }

  return results.slice(0, 6);
}

export interface DeathCheckResult {
  wikidataId: string | null;
  canonicalName: string;
  birthDate: string | null;
  deathDate: string | null;
  wikipediaUrl: string | null;
  verifiedByWikipedia: boolean;
}

/**
 * Batch-checks Wikidata entities (by Q-ID) for confirmed P570 (date of death).
 */
export async function batchCheckWikidataDeaths(
  targets: Array<{ canonicalName: string; wikidataId?: string | null; birthDate?: string | null }>
): Promise<Map<string, DeathCheckResult>> {
  const out = new Map<string, DeathCheckResult>();
  if (targets.length === 0) return out;

  // Resolve any missing wikidataIds first (up to 10 per run to stay well within subrequest budgets)
  const resolvedIds = new Map<string, string>();
  let lookupBudget = 10;
  for (const t of targets) {
    if (t.wikidataId && /^Q\d+$/.test(t.wikidataId)) {
      resolvedIds.set(t.canonicalName, t.wikidataId);
    } else if (lookupBudget > 0) {
      lookupBudget -= 1;
      try {
        const hits = await searchCelebrities(t.canonicalName);
        if (hits.length > 0) {
          resolvedIds.set(t.canonicalName, hits[0].wikidataId);
        }
      } catch {
        // Non-fatal
      }
    }
  }

  const uniqueIds = Array.from(new Set(resolvedIds.values()));
  if (uniqueIds.length === 0) return out;

  // Wikidata allows up to 50 IDs per wbgetentities call
  for (let i = 0; i < uniqueIds.length; i += 45) {
    const chunk = uniqueIds.slice(i, i + 45);
    const url = new URL("https://www.wikidata.org/w/api.php");
    url.searchParams.set("action", "wbgetentities");
    url.searchParams.set("ids", chunk.join("|"));
    url.searchParams.set("props", "labels|claims|sitelinks");
    url.searchParams.set("languages", "en");
    url.searchParams.set("sitefilter", "enwiki");
    url.searchParams.set("format", "json");

    const res = await fetch(url.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!res.ok) continue;

    const data = (await res.json()) as {
      entities?: Record<
        string,
        {
          id: string;
          claims?: Record<string, unknown>;
          sitelinks?: { enwiki?: { title?: string } };
        }
      >;
    };

    for (const t of targets) {
      const qid = resolvedIds.get(t.canonicalName);
      if (!qid) continue;
      const ent = data.entities?.[qid];
      if (!ent || !isHumanEntity(ent.claims)) continue;

      const birthDate = parseWikidataTime(ent.claims?.P569) ?? t.birthDate ?? null;
      const deathDate = parseWikidataTime(ent.claims?.P570);
      const wikiTitle = ent.sitelinks?.enwiki?.title;
      const wikipediaUrl = wikiTitle
        ? `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTitle.replace(/ /g, "_"))}`
        : null;

      let verifiedByWikipedia = false;
      if (deathDate && wikiTitle) {
        // Double-check against English Wikipedia REST summary to guard against transient Wikidata vandalism
        try {
          const sumRes = await fetch(
            `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(wikiTitle.replace(/ /g, "_"))}`,
            { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } }
          );
          if (sumRes.ok) {
            const summary = (await sumRes.json()) as { extract?: string; description?: string };
            const text = `${summary.description ?? ""} ${summary.extract ?? ""}`;
            const deathYear = deathDate.slice(0, 4);
            if (text.includes(deathYear) && /\b(was|died|passed away|–\s*[A-Z]|\d{4}\s*[–-]\s*20\d{2})/i.test(text)) {
              verifiedByWikipedia = true;
            }
          }
        } catch {
          // If Wikipedia summary fails transiently, require explicit Wikidata match only if valid date
          verifiedByWikipedia = false;
        }
      }

      out.set(t.canonicalName, {
        wikidataId: qid,
        canonicalName: t.canonicalName,
        birthDate,
        deathDate,
        wikipediaUrl,
        verifiedByWikipedia,
      });
    }
  }

  return out;
}
