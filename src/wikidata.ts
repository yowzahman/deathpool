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

function normalizeForMatch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function sanitizeCirrusTerm(value: string): string {
  return value.replace(/["*:~\\/?^$[\]{}()]/g, " ").replace(/\s+/g, " ").trim();
}

function buildWildcardQuery(cleaned: string): string {
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return "";
  const last = tokens[tokens.length - 1];
  if (last.length >= 3) {
    tokens[tokens.length - 1] = `${last}*`;
  }
  return tokens.join(" ");
}

export function cleanWikipediaTitle(title: string): string {
  return title.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

async function fetchWikipediaSearchQids(srsearch: string, limit: number): Promise<string[]> {
  if (!srsearch.trim()) return [];
  try {
    const url = new URL("https://en.wikipedia.org/w/api.php");
    url.searchParams.set("action", "query");
    url.searchParams.set("generator", "search");
    url.searchParams.set("gsrsearch", srsearch);
    url.searchParams.set("gsrenablerewrites", "1");
    url.searchParams.set("gsrnamespace", "0");
    url.searchParams.set("gsrlimit", String(limit));
    url.searchParams.set("prop", "pageprops");
    url.searchParams.set("ppprop", "wikibase_item");
    url.searchParams.set("format", "json");

    const res = await fetch(url.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      query?: {
        pages?: Record<
          string,
          { index?: number; pageprops?: { wikibase_item?: string } }
        >;
      };
    };
    const pages = Object.values(json.query?.pages ?? {}).sort(
      (a, b) => (a.index ?? 999) - (b.index ?? 999)
    );
    const ids: string[] = [];
    for (const p of pages) {
      const qid = p.pageprops?.wikibase_item;
      if (qid && /^Q\d+$/.test(qid)) ids.push(qid);
    }
    return ids;
  } catch {
    return [];
  }
}

async function fetchWikipediaFuzzyPrefixQids(query: string, limit: number): Promise<string[]> {
  if (!query.trim()) return [];
  try {
    const url = new URL("https://en.wikipedia.org/w/api.php");
    url.searchParams.set("action", "query");
    url.searchParams.set("generator", "prefixsearch");
    url.searchParams.set("gpssearch", query);
    url.searchParams.set("gpsprofile", "fuzzy");
    url.searchParams.set("gpsnamespace", "0");
    url.searchParams.set("gpslimit", String(limit));
    url.searchParams.set("prop", "pageprops");
    url.searchParams.set("ppprop", "wikibase_item");
    url.searchParams.set("format", "json");

    const res = await fetch(url.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      query?: {
        pages?: Record<
          string,
          { index?: number; pageprops?: { wikibase_item?: string } }
        >;
      };
    };
    const pages = Object.values(json.query?.pages ?? {}).sort(
      (a, b) => (a.index ?? 999) - (b.index ?? 999)
    );
    const ids: string[] = [];
    for (const p of pages) {
      const qid = p.pageprops?.wikibase_item;
      if (qid && /^Q\d+$/.test(qid)) ids.push(qid);
    }
    return ids;
  } catch {
    return [];
  }
}

async function fetchWikidataPrefixQids(query: string, limit: number): Promise<string[]> {
  try {
    const url = new URL("https://www.wikidata.org/w/api.php");
    url.searchParams.set("action", "wbsearchentities");
    url.searchParams.set("search", query);
    url.searchParams.set("language", "en");
    url.searchParams.set("format", "json");
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("type", "item");

    const res = await fetch(url.toString(), {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      search?: Array<{ id?: string }>;
    };
    return (json.search ?? [])
      .map((s) => s.id)
      .filter((id): id is string => Boolean(id && /^Q\d+$/.test(id)));
  } catch {
    return [];
  }
}

interface WikidataEntityRecord {
  id: string;
  labels?: { en?: { value?: string } };
  aliases?: { en?: Array<{ value?: string }> };
  descriptions?: { en?: { value?: string } };
  claims?: Record<string, unknown>;
  sitelinks?: Record<string, { title?: string }>;
}

async function fetchWikidataEntities(ids: string[]): Promise<Record<string, WikidataEntityRecord>> {
  if (ids.length === 0) return {};
  const unique = Array.from(new Set(ids)).slice(0, 40);
  const url = new URL("https://www.wikidata.org/w/api.php");
  url.searchParams.set("action", "wbgetentities");
  url.searchParams.set("ids", unique.join("|"));
  url.searchParams.set("props", "labels|aliases|descriptions|claims|sitelinks");
  url.searchParams.set("languages", "en");
  url.searchParams.set("format", "json");

  const res = await fetch(url.toString(), {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!res.ok) return {};
  const json = (await res.json()) as { entities?: Record<string, WikidataEntityRecord> };
  return json.entities ?? {};
}

export function scoreNameMatch(names: string[], rawQuery: string): { matched: boolean; score: number } {
  const qNorm = normalizeForMatch(rawQuery);
  const qTokens = qNorm.split(/\s+/).filter(Boolean);
  if (!qNorm || qTokens.length === 0) return { matched: false, score: 0 };

  let bestScore = -1;
  for (const raw of names) {
    const n = normalizeForMatch(raw);
    if (!n) continue;
    const words = n.split(/[\s'-]+/).filter(Boolean);

    if (n === qNorm) {
      bestScore = Math.max(bestScore, 190);
    } else if (n.startsWith(qNorm)) {
      bestScore = Math.max(bestScore, 130);
    } else if (qTokens.every((t) => words.some((w) => w === t))) {
      // Exact word match (e.g. last name "Giuliani" in "Rudy Giuliani")
      bestScore = Math.max(bestScore, 145);
    } else if (qTokens.every((t) => words.some((w) => w.startsWith(t)))) {
      // Word-prefix match (e.g. "Schwarzen" -> "Arnold Schwarzenegger", "McConn" -> "Mitch McConnell")
      bestScore = Math.max(bestScore, 120);
    } else if (n.includes(qNorm)) {
      // Contiguous arbitrary substring match (e.g. "uliani" -> "Rudy Giuliani")
      bestScore = Math.max(bestScore, 105);
    } else if (qTokens.every((t) => n.includes(t))) {
      bestScore = Math.max(bestScore, 95);
    } else if (qTokens.some((t) => t.length >= 3 && n.includes(t))) {
      bestScore = Math.max(bestScore, 35);
    }
  }

  return bestScore >= 0 ? { matched: true, score: bestScore } : { matched: false, score: -120 };
}

export async function searchCelebrities(query: string, referenceDate?: string): Promise<CelebrityLookupResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const cleaned = sanitizeCirrusTerm(trimmed);
  const wildcard = buildWildcardQuery(cleaned);

  // Fire four complementary Wikimedia searches in parallel:
  // 1. Wikipedia Living People (with trailing wildcard so last names & prefixes like "Giuliani", "Schwarzen", "Kardash" hit instantly)
  // 2. Wikipedia Fuzzy Prefixsearch (handles slight misspellings like "Mojtaba Khameini" -> "Mojtaba Khamenei" or "Rudy Guiliani")
  // 3. General Wikipedia search (finds recently deceased public figures so we warn "ALREADY DECEASED", plus titles/nicknames like "King Charles")
  // 4. Wikidata prefix entity search (exact labels & aliases)
  const [wpLivingIds, wpFuzzyIds, wpGeneralIds, wbPrefixIds] = await Promise.all([
    wildcard ? fetchWikipediaSearchQids(`incategory:"Living people" ${wildcard}`, 12) : Promise.resolve([]),
    fetchWikipediaFuzzyPrefixQids(trimmed, 8),
    cleaned ? fetchWikipediaSearchQids(cleaned, 12) : Promise.resolve([]),
    fetchWikidataPrefixQids(trimmed, 8),
  ]);

  let orderedIds = Array.from(new Set([...wpFuzzyIds, ...wpLivingIds, ...wpGeneralIds, ...wbPrefixIds])).slice(0, 30);
  let entities = await fetchWikidataEntities(orderedIds);

  const refDate = referenceDate || new Date().toISOString().slice(0, 10);

  const buildCandidates = (
    ids: string[],
    entMap: Record<string, WikidataEntityRecord>,
    regexIds: string[] = []
  ) => {
    const scored: Array<{ result: CelebrityLookupResult; score: number; nameMatched: boolean }> = [];
    const seen = new Set<string>();

    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);

      const ent = entMap[id];
      if (!ent || !isHumanEntity(ent.claims)) continue;

      const label = ent.labels?.en?.value?.trim();
      const wikiTitle = ent.sitelinks?.enwiki?.title;
      // Prefer the English Wikipedia article title (heavily patrolled/protected against vandalism)
      // over the unmoderated Wikidata label (which can be vandalized on high-profile figures).
      const canonicalName = (wikiTitle ? cleanWikipediaTitle(wikiTitle) : "") || label || "";
      if (!canonicalName) continue;

      const birthDate = parseWikidataTime(ent.claims?.P569);
      const deathDate = parseWikidataTime(ent.claims?.P570);
      const alreadyDeceased = Boolean(deathDate);
      const wikipediaUrl = wikiTitle
        ? `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTitle.replace(/ /g, "_"))}`
        : null;

      const aliases = (ent.aliases?.en ?? []).map((a) => a.value ?? "").filter(Boolean);
      const candidateNames = [canonicalName, ...(wikiTitle ? [wikiTitle] : []), ...(label ? [label] : []), ...aliases];
      const match = scoreNameMatch(candidateNames, trimmed);
      const fuzzyIdx = wpFuzzyIds.indexOf(id);

      const sitelinkCount = Object.keys(ent.sitelinks ?? {}).length;
      let score = (match.matched ? match.score : fuzzyIdx !== -1 ? 110 : match.score) + Math.min(sitelinkCount, 180);
      if (wikiTitle) score += 20;
      if (!alreadyDeceased) score += 35;

      if (fuzzyIdx !== -1) score += Math.max(0, 60 - fuzzyIdx * 6);
      const livingIdx = wpLivingIds.indexOf(id);
      if (livingIdx !== -1) score += Math.max(0, 55 - livingIdx * 4);
      const generalIdx = wpGeneralIds.indexOf(id);
      if (generalIdx !== -1) score += Math.max(0, 45 - generalIdx * 4);
      const wbIdx = wbPrefixIds.indexOf(id);
      if (wbIdx !== -1) score += Math.max(0, 30 - wbIdx * 4);
      const regexIdx = regexIds.indexOf(id);
      if (regexIdx !== -1) score += Math.max(0, 45 - regexIdx * 4);

      scored.push({
        nameMatched: match.matched || fuzzyIdx !== -1,
        score,
        result: {
          wikidataId: ent.id,
          canonicalName,
          description: ent.descriptions?.en?.value || "",
          birthDate,
          age: birthDate ? calculateAgeOnDate(birthDate, deathDate || refDate) : null,
          alreadyDeceased,
          deathDate,
          wikipediaUrl,
        },
      });
    }

    return scored;
  };

  let scored = buildCandidates(orderedIds, entities);

  // Mid-word / arbitrary substring fallback (e.g. "uliani", "negger", "ardash")
  // Triggered only when the fast searches found fewer than 3 humans whose name/alias matched the query.
  const nameMatchedCount = scored.filter((s) => s.nameMatched).length;
  if (nameMatchedCount < 3 && cleaned.length >= 3) {
    const regexPattern = cleaned
      .split(/\s+/)
      .filter(Boolean)
      .map(escapeRegex)
      .join(".*");
    const regexIds = await fetchWikipediaSearchQids(
      `incategory:"Living people" intitle:/${regexPattern}/i`,
      10
    );
    const missingIds = regexIds.filter((id) => !entities[id]);
    if (missingIds.length > 0) {
      const extraEntities = await fetchWikidataEntities(missingIds);
      entities = { ...entities, ...extraEntities };
    }
    if (regexIds.length > 0) {
      orderedIds = Array.from(new Set([...orderedIds, ...regexIds]));
      scored = buildCandidates(orderedIds, entities, regexIds);
    }
  }

  // If we have direct name/alias/fuzzy matches, drop unrelated people who only matched via article body text
  const directMatches = scored.filter((s) => s.nameMatched);
  const finalPool = directMatches.length > 0 ? directMatches : scored;

  finalPool.sort((a, b) => b.score - a.score);
  return finalPool.slice(0, 8).map((s) => s.result);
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
