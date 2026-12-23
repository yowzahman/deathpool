export interface CelebrityRecord {
  birthDate?: string | null;
  age?: number | null;
  wikidataId?: string | null;
  deceased: boolean;
  deathDate?: string | null;
  ageAtDeath?: number | null;
  crimeBonus?: boolean;
  suicideBonus?: boolean;
  birthdayBonus?: boolean;
  source?: string;
  sourceUrl?: string | null;
  notes?: string | null;
}

export interface PlayerPick {
  pickNumber: number;
  displayName: string;
  canonicalName: string;
  wikidataId?: string | null;
  birthDate?: string | null;
  ageAtStart?: number | null;
}

export interface PlayerRoster {
  id?: string;
  name: string;
  submittedAt?: string;
  sealed?: boolean;
  pickCount?: number;
  picks: PlayerPick[];
}

export interface SeasonData {
  season: number;
  title?: string;
  subtitle?: string;
  status: string;
  entriesLocked: boolean;
  seasonFinalized?: boolean;
  entryDeadline?: string;
  eligibleStart: string;
  eligibleEnd: string;
  picksPerPlayer?: number;
  celebrities: Record<string, CelebrityRecord>;
  players: PlayerRoster[];
}

export interface BonusItem {
  type: string;
  label: string;
  points: number;
  celebrity?: string;
}

export interface ScoredPick extends PlayerPick {
  age: number | null;
  deceased: boolean;
  deathDate: string | null;
  ageAtDeath: number | null;
  basePoints: number;
  bonuses: BonusItem[];
  totalPoints: number;
}

export interface StandingRow {
  rank: number;
  name: string;
  deaths: number;
  basePoints: number;
  bonusPoints: number;
  score: number;
  bonuses: BonusItem[];
  scoredPicks: ScoredPick[];
}

export function calculateAgeOnDate(birthDate: string, targetDate: string): number | null {
  if (!birthDate || !targetDate) return null;
  const bMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(birthDate);
  const tMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(targetDate);
  if (!bMatch || !tMatch) return null;
  const by = Number(bMatch[1]);
  const bm = Number(bMatch[2]);
  const bd = Number(bMatch[3]);
  const ty = Number(tMatch[1]);
  const tm = Number(tMatch[2]);
  const td = Number(tMatch[3]);
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

/**
 * Returns the Sunday (YYYY-MM-DD) of the Sunday–Saturday week containing dateStr.
 */
export function getSundayWeekKey(dateStr: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const day = dt.getUTCDay(); // 0 = Sun ... 6 = Sat
  dt.setUTCDate(dt.getUTCDate() - day);
  return dt.toISOString().slice(0, 10);
}

export function isEligibleDeathDate(dateStr: string | null | undefined, start: string, end: string): boolean {
  if (!dateStr) return false;
  const normalized = dateStr.slice(0, 10);
  return normalized >= start && normalized <= end;
}

export function computeStandings(season: SeasonData): StandingRow[] {
  const celebs = season.celebrities || {};
  const start = season.eligibleStart || `${season.season}-01-05`;
  const end = season.eligibleEnd || `${season.season}-12-31`;

  // Gather all eligible deceased celebrities actually drafted by at least one player
  const draftedCanonical = new Set<string>();
  for (const player of season.players || []) {
    for (const pick of player.picks || []) {
      draftedCanonical.add(pick.canonicalName);
    }
  }

  let earliestDeathDate: string | null = null;
  for (const name of draftedCanonical) {
    const c = celebs[name];
    if (c && c.deceased && isEligibleDeathDate(c.deathDate, start, end)) {
      const d = c.deathDate!.slice(0, 10);
      if (!earliestDeathDate || d < earliestDeathDate) {
        earliestDeathDate = d;
      }
    }
  }

  const rows: StandingRow[] = (season.players || []).map((player) => {
    let deaths = 0;
    let basePoints = 0;
    const playerBonuses: BonusItem[] = [];
    const weekCounts = new Map<string, string[]>();
    let firstDeathDate: string | null = null;
    let gotFirstBlood = false;

    const scoredPicks: ScoredPick[] = (player.picks || []).map((pick) => {
      const c = celebs[pick.canonicalName];
      const deceased = Boolean(c?.deceased && (!c.deathDate || isEligibleDeathDate(c.deathDate, start, end)));
      const birthDate = c?.birthDate ?? pick.birthDate ?? null;
      const age = c?.age ?? pick.ageAtStart ?? (birthDate ? calculateAgeOnDate(birthDate, start) : null);

      if (!deceased) {
        return {
          ...pick,
          age,
          deceased: false,
          deathDate: null,
          ageAtDeath: null,
          basePoints: 0,
          bonuses: [],
          totalPoints: 0,
        };
      }

      const deathDate = c?.deathDate ? c.deathDate.slice(0, 10) : null;
      const ageAtDeath =
        c?.ageAtDeath ??
        (birthDate && deathDate ? calculateAgeOnDate(birthDate, deathDate) : age) ??
        100;
      const pts = Math.max(0, 100 - ageAtDeath);
      const pickBonuses: BonusItem[] = [];

      // Birthday Death (+50)
      const birthdayMatch =
        Boolean(c?.birthdayBonus) ||
        Boolean(birthDate && deathDate && birthDate.slice(5, 10) === deathDate.slice(5, 10));
      if (birthdayMatch) {
        pickBonuses.push({ type: "birthday_death", label: "Birthday Death", points: 50, celebrity: pick.canonicalName });
      }
      if (c?.crimeBonus) {
        pickBonuses.push({ type: "crime_involved", label: "Crime Involved", points: 10, celebrity: pick.canonicalName });
      }
      if (c?.suicideBonus) {
        pickBonuses.push({ type: "suicide", label: "Suicide", points: 20, celebrity: pick.canonicalName });
      }

      deaths += 1;
      basePoints += pts;
      for (const b of pickBonuses) {
        playerBonuses.push(b);
      }

      if (deathDate) {
        if (!firstDeathDate || deathDate < firstDeathDate) {
          firstDeathDate = deathDate;
        }
        if (earliestDeathDate && deathDate === earliestDeathDate && !gotFirstBlood) {
          gotFirstBlood = true;
          playerBonuses.push({ type: "first_blood", label: "First Blood", points: 10, celebrity: pick.canonicalName });
        }
        const weekKey = getSundayWeekKey(deathDate);
        if (weekKey) {
          const list = weekCounts.get(weekKey) ?? [];
          list.push(pick.canonicalName);
          weekCounts.set(weekKey, list);
        }
      }

      const pickBonusSum = pickBonuses.reduce((s, b) => s + b.points, 0);
      return {
        ...pick,
        age,
        deceased: true,
        deathDate,
        ageAtDeath,
        basePoints: pts,
        bonuses: pickBonuses,
        totalPoints: pts + pickBonusSum,
      };
    });

    // Two-Fer (+30 per qualifying Sunday-Saturday week with 2+ deaths)
    for (const [, names] of weekCounts) {
      if (names.length >= 2) {
        const pairs = Math.floor(names.length / 2);
        for (let i = 0; i < pairs; i++) {
          playerBonuses.push({
            type: "two_fer",
            label: "Two-Fer",
            points: 30,
            celebrity: names.slice(i * 2, i * 2 + 2).join(" & "),
          });
        }
      }
    }

    return {
      rank: 0,
      name: player.name,
      deaths,
      basePoints,
      bonusPoints: 0,
      score: 0,
      bonuses: playerBonuses,
      scoredPicks,
      _firstDeathDate: firstDeathDate,
    } as StandingRow & { _firstDeathDate: string | null };
  });

  // Last Blood (+20): only if every player has at least 1 death
  if (rows.length > 1 && rows.every((r) => r.deaths >= 1)) {
    let latestFirst: string | null = null;
    for (const r of rows as Array<StandingRow & { _firstDeathDate?: string | null }>) {
      if (r._firstDeathDate && (!latestFirst || r._firstDeathDate > latestFirst)) {
        latestFirst = r._firstDeathDate;
      }
    }
    if (latestFirst) {
      for (const r of rows as Array<StandingRow & { _firstDeathDate?: string | null }>) {
        if (r._firstDeathDate === latestFirst) {
          r.bonuses.push({ type: "last_blood", label: "Last Blood", points: 20 });
        }
      }
    }
  }

  // Quantity, not Quality (+30): awarded once season is finalized
  if (season.seasonFinalized && rows.length > 0) {
    const maxDeaths = Math.max(...rows.map((r) => r.deaths));
    if (maxDeaths > 0) {
      for (const r of rows) {
        if (r.deaths === maxDeaths) {
          r.bonuses.push({ type: "quantity_not_quality", label: "Quantity, not Quality", points: 30 });
        }
      }
    }
  }

  for (const r of rows as Array<StandingRow & { _firstDeathDate?: string | null }>) {
    delete r._firstDeathDate;
    r.bonusPoints = r.bonuses.reduce((sum, b) => sum + b.points, 0);
    r.score = r.basePoints + r.bonusPoints;
  }

  rows.sort((a, b) => b.score - a.score || b.deaths - a.deaths || a.name.localeCompare(b.name));
  rows.forEach((r, idx) => {
    r.rank = idx + 1;
  });

  return rows;
}
