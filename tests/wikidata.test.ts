import { describe, it, expect } from "vitest";
import { scoreNameMatch, cleanWikipediaTitle } from "../src/wikidata";

describe("Celebrity search name matching", () => {
  it("matches by last name, partial word, and arbitrary mid-word substring", () => {
    const lastName = scoreNameMatch(["Rudy Giuliani"], "Giuliani");
    expect(lastName.matched).toBe(true);
    expect(lastName.score).toBeGreaterThanOrEqual(140);

    const prefix = scoreNameMatch(["Arnold Schwarzenegger"], "Schwarzen");
    expect(prefix.matched).toBe(true);
    expect(prefix.score).toBeGreaterThanOrEqual(115);

    const midWord = scoreNameMatch(["Rudy Giuliani"], "uliani");
    expect(midWord.matched).toBe(true);
    expect(midWord.score).toBeGreaterThanOrEqual(100);
  });

  it("handles diacritics and aliases and penalizes unrelated names", () => {
    const accent = scoreNameMatch(["Khloé Kardashian"], "khloe");
    expect(accent.matched).toBe(true);

    const alias = scoreNameMatch(["Charles III", "King Charles III", "King Charles"], "King Charles");
    expect(alias.matched).toBe(true);
    expect(alias.score).toBe(190);

    const unrelated = scoreNameMatch(["Wayne Gretzky"], "Kardash");
    expect(unrelated.matched).toBe(false);
    expect(unrelated.score).toBeLessThan(0);
  });

  it("cleans parenthetical disambiguation from Wikipedia article titles", () => {
    expect(cleanWikipediaTitle("Mojtaba Khamenei")).toBe("Mojtaba Khamenei");
    expect(cleanWikipediaTitle("John Smith (politician)")).toBe("John Smith");
    expect(cleanWikipediaTitle("Steve Martin (actor, born 1945)")).toBe("Steve Martin");
  });
});
