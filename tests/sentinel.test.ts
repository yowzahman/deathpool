import { describe, it, expect, vi } from "vitest";
import {
  stripOutletSuffix,
  headlineMentionsCelebrity,
  isNewsItemRecent,
  filterCandidateHeadlines,
  formatDeathFeedMessage,
  consolidateDeathEvents,
  filterRecentSentinelEvents,
  parseWorkersAiJson,
  evaluateWithWorkersAi,
  type NewsItem,
} from "../src/sentinel";

const TEST_NOW_MS = Date.parse("2026-12-28T16:00:00Z");

function makeItem(
  title: string,
  source = "Test News",
  link = "https://example.com/article",
  pubDate = "Sun, 27 Dec 2026 00:00:00 GMT"
): NewsItem {
  return {
    title,
    source,
    link,
    pubDate,
  };
}

describe("stripOutletSuffix", () => {
  it("strips trailing news outlet name separated by dash", () => {
    expect(stripOutletSuffix("Cancer Research Has Been Disrupted Under Trump - The New York Times")).toBe(
      "Cancer Research Has Been Disrupted Under Trump"
    );
    expect(
      stripOutletSuffix("MTV star Denosh Bennett, who performed with Justin Timberlake, dead at 50 - Yahoo")
    ).toBe("MTV star Denosh Bennett, who performed with Justin Timberlake, dead at 50");
  });

  it("returns original trimmed text when no outlet suffix exists", () => {
    expect(stripOutletSuffix("  Mitch McConnell hospitalized  ")).toBe("Mitch McConnell hospitalized");
  });
});

describe("headlineMentionsCelebrity", () => {
  it("handles generational suffixes like Jr without matching 'jr'", () => {
    expect(
      headlineMentionsCelebrity(
        "FDA approves clinical trial that will inject cancer patients with bleach",
        "Robert F Kennedy Jr"
      )
    ).toBe(false);
    expect(
      headlineMentionsCelebrity("RFK Jr. and Kennedy family address health report", "Robert F Kennedy Jr")
    ).toBe(true);
  });

  it("normalizes dotted initials, possessives, diacritics, titles, and single names", () => {
    expect(headlineMentionsCelebrity("J.K. Rowling reacts to parody account", "JK Rowling")).toBe(true);
    expect(headlineMentionsCelebrity("Elon Musk's SpaceX faces lawsuit", "Elon Musk")).toBe(true);
    expect(headlineMentionsCelebrity("Khloe Kardashian hospitalized", "Khloé Kardashian")).toBe(true);
    expect(headlineMentionsCelebrity("King Charles III treated in hospital", "Charles III")).toBe(true);
    expect(headlineMentionsCelebrity("Madonna hospitalized after bacterial infection", "Madonna")).toBe(true);
    expect(headlineMentionsCelebrity("Madonna fan club holds tribute", "Wayne Gretzky")).toBe(false);
  });
});

describe("isNewsItemRecent", () => {
  it("accepts articles published within 7 days and rejects stale, undated, or far-future articles", () => {
    expect(isNewsItemRecent({ pubDate: "Sun, 27 Dec 2026 00:00:00 GMT" }, TEST_NOW_MS)).toBe(true);
    expect(isNewsItemRecent({ pubDate: "Mon, 21 Dec 2026 16:00:00 GMT" }, TEST_NOW_MS)).toBe(true);
    expect(isNewsItemRecent({ pubDate: "Mon, 21 Dec 2026 15:59:59 GMT" }, TEST_NOW_MS)).toBe(false);
    expect(isNewsItemRecent({ pubDate: "Wed, 15 Jul 2026 12:00:00 GMT" }, TEST_NOW_MS)).toBe(false);
    expect(isNewsItemRecent({ pubDate: "" }, TEST_NOW_MS)).toBe(false);
    expect(isNewsItemRecent({ pubDate: "invalid-date" }, TEST_NOW_MS)).toBe(false);
    expect(isNewsItemRecent({ pubDate: "Wed, 30 Dec 2026 18:00:00 GMT" }, TEST_NOW_MS)).toBe(false);
  });
});

describe("filterCandidateHeadlines", () => {
  it("passes Mitch McConnell hospitalization and rejects all noisy production headlines from this week", () => {
    const mitch = makeItem(
      "Senate Republican leaders say they've spoken to Mitch McConnell as he remains hospitalized - ABC News - Breaking News, Latest News and Videos",
      "ABC News"
    );
    expect(filterCandidateHeadlines("Mitch McConnell", [mitch], TEST_NOW_MS)).toEqual([mitch]);

    const staleMitch = makeItem(
      "Senate Republican leaders say they've spoken to Mitch McConnell as he remains hospitalized - ABC News - Breaking News, Latest News and Videos",
      "ABC News",
      "https://example.com/old-mitch",
      "Wed, 15 Jul 2026 14:00:00 GMT"
    );
    expect(filterCandidateHeadlines("Mitch McConnell", [staleMitch], TEST_NOW_MS)).toEqual([]);

    const timberlake = makeItem(
      "MTV star Denosh Bennett, who performed with Justin Timberlake, Mariah Carey and Rihanna, dead at 50 - Yahoo",
      "Yahoo"
    );
    expect(filterCandidateHeadlines("Justin Timberlake", [timberlake], TEST_NOW_MS)).toEqual([]);

    const rowling = makeItem(
      "J.K. Rowling Defends ‘If Only’ Reply After Parody Account Says It ‘Died Twice’ Watching ‘Harry Potter’ - Yahoo",
      "Yahoo"
    );
    expect(filterCandidateHeadlines("JK Rowling", [rowling], TEST_NOW_MS)).toEqual([]);

    const musk = makeItem(
      "Elon Musk's SpaceX sued by mother of 24-year-old employee who died by suicide: He allegedly worked 80-hou - The Times of India",
      "The Times of India"
    );
    expect(filterCandidateHeadlines("Elon Musk", [musk], TEST_NOW_MS)).toEqual([]);

    const trump = makeItem("Cancer Research Has Been Disrupted Under Trump - The New York Times", "NYT");
    expect(filterCandidateHeadlines("Donald Trump", [trump], TEST_NOW_MS)).toEqual([]);

    const rfk = makeItem(
      "FDA approves clinical trial that will inject cancer patients with bleach: ‘This is insane’ - The Guardian",
      "The Guardian"
    );
    expect(filterCandidateHeadlines("Robert F Kennedy Jr", [rfk], TEST_NOW_MS)).toEqual([]);

    const bidenEssay = makeItem(
      "The winter of Joe Biden: cancer, political loneliness and the battle for his legacy against Trump - Demócrata",
      "Demócrata"
    );
    expect(filterCandidateHeadlines("Joe Biden", [bidenEssay], TEST_NOW_MS)).toEqual([]);
  });
});

describe("parseWorkersAiJson", () => {
  it("handles object response, string response, markdown-fenced JSON, OpenAI choices, and invalid input", () => {
    const payload = { relevant: true, severity: "serious_health" };
    expect(parseWorkersAiJson({ response: payload })).toEqual(payload);
    expect(parseWorkersAiJson({ response: JSON.stringify(payload) })).toEqual(payload);
    expect(parseWorkersAiJson({ response: "```json\n" + JSON.stringify(payload) + "\n```" })).toEqual(payload);
    expect(parseWorkersAiJson({ choices: [{ message: { content: JSON.stringify(payload) } }] })).toEqual(payload);
    expect(parseWorkersAiJson({ choices: [{ message: { content: payload } }] })).toEqual(payload);
    expect(parseWorkersAiJson(JSON.stringify(payload))).toEqual(payload);
    expect(parseWorkersAiJson({ response: "not valid json" })).toBeNull();
    expect(parseWorkersAiJson(null)).toBeNull();
  });
});

describe("evaluateWithWorkersAi", () => {
  const mitchHeadline = makeItem(
    "Senate Republican leaders say they've spoken to Mitch McConnell as he remains hospitalized - ABC News - Breaking News, Latest News and Videos",
    "ABC News",
    "https://example.com/mitch"
  );

  it("fails closed when env.AI is missing or throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await evaluateWithWorkersAi({} as Env, "Mitch McConnell", 83, [mitchHeadline], TEST_NOW_MS)).toBeNull();

    const throwingEnv = {
      AI: {
        run: vi.fn().mockRejectedValue(new Error("AI outage")),
      },
    } as unknown as Env;
    expect(await evaluateWithWorkersAi(throwingEnv, "Mitch McConnell", 83, [mitchHeadline], TEST_NOW_MS)).toBeNull();

    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("fails closed when any gating boolean is false (e.g., political essay about known illness)", async () => {
    const bidenHeadline = makeItem(
      "Joe Biden discusses cancer diagnosis at summit - Politico",
      "Politico",
      "https://example.com/biden"
    );
    const env = {
      AI: {
        run: vi.fn().mockResolvedValue({
          response: {
            subject_is_target: true,
            is_personal_health_or_death: true,
            is_breaking_recent_event: false,
            relevant: true,
            severity: "serious_health",
            headlineIndex: 0,
            summary: "Grim News Feed: Joe Biden discussed his cancer diagnosis.",
          },
        }),
      },
    } as unknown as Env;

    expect(await evaluateWithWorkersAi(env, "Joe Biden", 83, [bidenHeadline], TEST_NOW_MS)).toBeNull();
  });

  it("returns chosenItem from candidateItems rather than unfiltered items", async () => {
    const nonCandidate = makeItem("Mitch McConnell speaks on Senate budget vote - Politico", "Politico", "https://example.com/noise");
    const env = {
      AI: {
        run: vi.fn().mockResolvedValue({
          response: {
            subject_is_target: true,
            is_personal_health_or_death: true,
            is_breaking_recent_event: true,
            relevant: true,
            severity: "serious_health",
            headlineIndex: 0,
            summary: "Grim News Feed: Mitch McConnell (83) remains hospitalized according to Senate leaders.",
          },
        }),
      },
    } as unknown as Env;

    const result = await evaluateWithWorkersAi(env, "Mitch McConnell", 83, [nonCandidate, mitchHeadline], TEST_NOW_MS);
    expect(result).not.toBeNull();
    expect(result?.chosenItem).toEqual(mitchHeadline);
    expect(result?.severity).toBe("serious_health");
    expect(result?.summary).toContain("Mitch McConnell");
  });

  it("rejects summaries that do not mention the target celebrity", async () => {
    const env = {
      AI: {
        run: vi.fn().mockResolvedValue({
          response: {
            subject_is_target: true,
            is_personal_health_or_death: true,
            is_breaking_recent_event: true,
            relevant: true,
            severity: "serious_health",
            headlineIndex: 0,
            summary: "Grim News Feed: A prominent senator remains hospitalized according to leaders.",
          },
        }),
      },
    } as unknown as Env;

    expect(await evaluateWithWorkersAi(env, "Mitch McConnell", 83, [mitchHeadline], TEST_NOW_MS)).toBeNull();
  });
});

describe("formatDeathFeedMessage", () => {
  it("formats single, multiple (including ampersand names), deduplicated, and ageless entries", () => {
    expect(formatDeathFeedMessage("Jesse Jackson", ["James & Margaret"], 84)).toBe(
      "Jesse Jackson declared dead (Age 84) — Picked by: James & Margaret"
    );
    expect(
      formatDeathFeedMessage("James Van Der Beek", ["Tonya", "Aidan", "James & Margaret", "Aidan"], 48)
    ).toBe("James Van Der Beek declared dead (Age 48) — Picked by: Aidan, James & Margaret, Tonya");
    expect(formatDeathFeedMessage("Clint Eastwood", ["Bill", "Aidan"], null)).toBe(
      "Clint Eastwood declared dead — Picked by: Aidan, Bill"
    );
    expect(formatDeathFeedMessage("Nobody Picked", [], 70)).toBe("Nobody Picked declared dead (Age 70)");
  });
});

describe("consolidateDeathEvents", () => {
  it("collapses duplicate per-player deaths and alias names while preserving order with alerts", () => {
    const lookup = new Map([
      [
        "ayatollah ali khamenei",
        { canonicalName: "Ayatollah Ali Khamenei", players: ["Aidan", "Bill", "Manuel", "Tonya"], ageAtDeath: 86 },
      ],
      [
        "ayatollah khamenei",
        { canonicalName: "Ayatollah Ali Khamenei", players: ["Aidan", "Bill", "Manuel", "Tonya"], ageAtDeath: 86 },
      ],
      [
        "khamenei, leader of iran",
        { canonicalName: "Ayatollah Ali Khamenei", players: ["Aidan", "Bill", "Manuel", "Tonya"], ageAtDeath: 86 },
      ],
      ["clint eastwood", { canonicalName: "Clint Eastwood", players: ["Aidan", "Bill"], ageAtDeath: 95 }],
    ]);

    const events = [
      {
        type: "death",
        celebrity: "Clint Eastwood",
        player: "Aidan",
        timestamp: "2026-12-23T09:01:00-05:00",
        message: "Clint Eastwood marked as DIED (Player: Aidan)",
      },
      {
        type: "death",
        celebrity: "Clint Eastwood",
        player: "Bill",
        timestamp: "2026-12-23T09:00:00-05:00",
        message: "Clint Eastwood marked as DIED (Player: Bill)",
      },
      {
        type: "alert",
        celebrity: "Mitch McConnell",
        player: null,
        timestamp: "2026-12-27T00:00:24Z",
        message: "Grim News Feed: Mitch McConnell remains hospitalized.",
      },
      {
        type: "death",
        celebrity: "Khamenei, leader of Iran",
        player: "Tonya",
        timestamp: "2026-02-28T15:36:00-05:00",
        message: "Khamenei, leader of Iran marked as DIED (Player: Tonya)",
      },
      {
        type: "death",
        celebrity: "Ayatollah Khamenei",
        player: "Bill",
        timestamp: "2026-02-28T15:36:00-05:00",
        message: "Ayatollah Khamenei marked as DIED (Player: Bill)",
      },
      {
        type: "death",
        celebrity: "Ayatollah Ali Khamenei",
        player: "Manuel",
        timestamp: "2026-02-28T15:36:00-05:00",
        message: "Ayatollah Ali Khamenei marked as DIED (Player: Manuel)",
      },
      {
        type: "death",
        celebrity: "Ayatollah Ali Khamenei",
        player: "Aidan",
        timestamp: "2026-02-28T15:36:00-05:00",
        message: "Ayatollah Ali Khamenei marked as DIED (Player: Aidan)",
      },
    ];

    const out = consolidateDeathEvents(events, lookup);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({
      type: "death",
      celebrity: "Clint Eastwood",
      canonicalName: "Clint Eastwood",
      player: "Aidan, Bill",
      message: "Clint Eastwood declared dead (Age 95) — Picked by: Aidan, Bill",
    });
    expect(out[1]).toEqual(events[2]);
    expect(out[2]).toMatchObject({
      type: "death",
      celebrity: "Ayatollah Ali Khamenei",
      canonicalName: "Ayatollah Ali Khamenei",
      player: "Aidan, Bill, Manuel, Tonya",
      message: "Ayatollah Ali Khamenei declared dead (Age 86) — Picked by: Aidan, Bill, Manuel, Tonya",
    });
  });

  it("extracts age from legacy message when roster lookup is absent", () => {
    const out = consolidateDeathEvents([
      {
        type: "death",
        celebrity: "Jane Doe",
        player: "Bob",
        message: "Jane Doe auto-confirmed DIED via Wikidata/Wikipedia (Age 77, Player: Bob)",
      },
      {
        type: "death",
        celebrity: "Jane Doe",
        player: "Alice",
        message: "Jane Doe auto-confirmed DIED via Wikidata/Wikipedia (Age 77, Player: Alice)",
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].message).toBe("Jane Doe declared dead (Age 77) — Picked by: Alice, Bob");
  });
});

describe("filterRecentSentinelEvents", () => {
  it("keeps only entries strictly less than 3 months old", () => {
    const nowMs = Date.parse("2026-12-28T16:00:00Z");
    const events = [
      { id: "mitch", timestamp: "2026-12-27T00:00:24Z" },
      { id: "patrick", timestamp: "2026-10-29T15:08:00-05:00" },
      { id: "edge-in", timestamp: "2026-09-28T16:00:01Z" },
      { id: "edge-exact", timestamp: "2026-09-28T16:00:00Z" },
      { id: "april", timestamp: "2026-04-12T03:00:00-05:00" },
      { id: "invalid", timestamp: "" },
    ];

    expect(filterRecentSentinelEvents(events, nowMs).map((e) => e.id)).toEqual([
      "mitch",
      "patrick",
      "edge-in",
    ]);
  });
});
