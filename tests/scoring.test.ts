import { describe, it, expect } from "vitest";
import season2026Json from "../public/data/2026.json";
import { computeStandings, calculateAgeOnDate, getSundayWeekKey, type SeasonData } from "../src/scoring";

describe("Death Pool scoring engine", () => {
  it("reproduces exact verified 2026 standings from public/data/2026.json", () => {
    const season2026 = season2026Json as unknown as SeasonData;
    const standings = computeStandings(season2026);

    expect(standings.map((s) => [s.name, s.deaths, s.score])).toEqual([
      ["Aidan", 6, 144],
      ["Manuel", 4, 81],
      ["James & Margaret", 2, 78],
      ["Tonya", 2, 76],
      ["Erica", 1, 47],
      ["Bill", 2, 19],
      ["Justin", 1, 5],
      ["Carolina", 0, 0],
    ]);
  });

  it("awards Birthday Death (+50), Crime (+10), Suicide (+20), Two-Fer (+30), Last Blood (+20), and Quantity not Quality (+30)", () => {
    const testSeason: SeasonData = {
      season: 2027,
      status: "archived",
      entriesLocked: true,
      seasonFinalized: true,
      eligibleStart: "2027-01-05",
      eligibleEnd: "2027-12-31",
      celebrities: {
        "Alpha": {
          birthDate: "1947-02-10",
          deceased: true,
          deathDate: "2027-02-10", // Birthday Death (+50), age 80 -> 20 base, First Blood (+10)
          ageAtDeath: 80,
        },
        "Beta": {
          birthDate: "1957-06-01",
          deceased: true,
          deathDate: "2027-02-12", // Same Sun-Sat week as Alpha -> Two-Fer (+30), Crime (+10), age 69 -> 31 base
          ageAtDeath: 69,
          crimeBonus: true,
        },
        "Gamma": {
          birthDate: "1977-01-01",
          deceased: true,
          deathDate: "2027-08-15", // Suicide (+20), Last Blood (+20 for Player B), age 50 -> 50 base
          ageAtDeath: 50,
          suicideBonus: true,
        },
      },
      players: [
        {
          name: "Player A",
          picks: [
            { pickNumber: 1, displayName: "Alpha", canonicalName: "Alpha" },
            { pickNumber: 2, displayName: "Beta", canonicalName: "Beta" },
          ],
        },
        {
          name: "Player B",
          picks: [{ pickNumber: 1, displayName: "Gamma", canonicalName: "Gamma" }],
        },
      ],
    };

    const standings = computeStandings(testSeason);
    const a = standings.find((r) => r.name === "Player A")!;
    const b = standings.find((r) => r.name === "Player B")!;

    // Player A: Alpha (20 + 50 birthday + 10 first blood) + Beta (31 + 10 crime) + 30 Two-Fer + 30 Quantity = 181
    expect(a.basePoints).toBe(51);
    expect(a.bonusPoints).toBe(130);
    expect(a.score).toBe(181);

    // Player B: Gamma (50 + 20 suicide) + 20 Last Blood = 90
    expect(b.basePoints).toBe(50);
    expect(b.bonusPoints).toBe(40);
    expect(b.score).toBe(90);
  });

  it("calculates exact age and Sunday-Saturday week keys", () => {
    expect(calculateAgeOnDate("1977-03-08", "2026-02-11")).toBe(48);
    expect(calculateAgeOnDate("1977-03-08", "2026-03-08")).toBe(49);
    // Feb 10, 2027 (Wed) and Feb 12, 2027 (Fri) share Sunday Feb 7, 2027
    expect(getSundayWeekKey("2027-02-10")).toBe("2027-02-07");
    expect(getSundayWeekKey("2027-02-12")).toBe("2027-02-07");
    // Feb 14, 2027 is the next Sunday
    expect(getSundayWeekKey("2027-02-14")).toBe("2027-02-14");
  });
});
