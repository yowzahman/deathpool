import { describe, it, expect, vi } from "vitest";
import {
  stripOutletSuffix,
  headlineMentionsCelebrity,
  filterCandidateHeadlines,
  parseWorkersAiJson,
  evaluateWithWorkersAi,
  type NewsItem,
} from "../src/sentinel";

function makeItem(title: string, source = "Test News", link = "https://example.com/article"): NewsItem {
  return {
    title,
    source,
    link,
    pubDate: "Sun, 27 Dec 2026 00:00:00 GMT",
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

describe("filterCandidateHeadlines", () => {
  it("passes Mitch McConnell hospitalization and rejects all noisy production headlines from this week", () => {
    const mitch = makeItem(
      "Senate Republican leaders say they've spoken to Mitch McConnell as he remains hospitalized - ABC News - Breaking News, Latest News and Videos",
      "ABC News"
    );
    expect(filterCandidateHeadlines("Mitch McConnell", [mitch])).toEqual([mitch]);

    const timberlake = makeItem(
      "MTV star Denosh Bennett, who performed with Justin Timberlake, Mariah Carey and Rihanna, dead at 50 - Yahoo",
      "Yahoo"
    );
    expect(filterCandidateHeadlines("Justin Timberlake", [timberlake])).toEqual([]);

    const rowling = makeItem(
      "J.K. Rowling Defends ‘If Only’ Reply After Parody Account Says It ‘Died Twice’ Watching ‘Harry Potter’ - Yahoo",
      "Yahoo"
    );
    expect(filterCandidateHeadlines("JK Rowling", [rowling])).toEqual([]);

    const musk = makeItem(
      "Elon Musk's SpaceX sued by mother of 24-year-old employee who died by suicide: He allegedly worked 80-hou - The Times of India",
      "The Times of India"
    );
    expect(filterCandidateHeadlines("Elon Musk", [musk])).toEqual([]);

    const trump = makeItem("Cancer Research Has Been Disrupted Under Trump - The New York Times", "NYT");
    expect(filterCandidateHeadlines("Donald Trump", [trump])).toEqual([]);

    const rfk = makeItem(
      "FDA approves clinical trial that will inject cancer patients with bleach: ‘This is insane’ - The Guardian",
      "The Guardian"
    );
    expect(filterCandidateHeadlines("Robert F Kennedy Jr", [rfk])).toEqual([]);

    const bidenEssay = makeItem(
      "The winter of Joe Biden: cancer, political loneliness and the battle for his legacy against Trump - Demócrata",
      "Demócrata"
    );
    expect(filterCandidateHeadlines("Joe Biden", [bidenEssay])).toEqual([]);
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

    expect(await evaluateWithWorkersAi({} as Env, "Mitch McConnell", 83, [mitchHeadline])).toBeNull();

    const throwingEnv = {
      AI: {
        run: vi.fn().mockRejectedValue(new Error("AI outage")),
      },
    } as unknown as Env;
    expect(await evaluateWithWorkersAi(throwingEnv, "Mitch McConnell", 83, [mitchHeadline])).toBeNull();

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

    expect(await evaluateWithWorkersAi(env, "Joe Biden", 83, [bidenHeadline])).toBeNull();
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

    const result = await evaluateWithWorkersAi(env, "Mitch McConnell", 83, [nonCandidate, mitchHeadline]);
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

    expect(await evaluateWithWorkersAi(env, "Mitch McConnell", 83, [mitchHeadline])).toBeNull();
  });
});
