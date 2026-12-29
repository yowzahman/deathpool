// Death Pool Multi-Year Frontend — Pure Vanilla ES Module (Zero Build Step)

const state = {
  seasonsIndex: null,
  currentYear: 2027,
  seasonData: null,
  allSeasonsCache: new Map(),
  activeTab: "leaderboard",
  isAdminRoute: false,
  adminAuthed: false,
  adminYear: null,
  adminData: null,
  rosterFilters: {
    player: "ALL",
    query: "",
    status: "ALL",
    viewMode: "cards", // 'cards' | 'matrix'
  },
  sentinelFilter: "ALL",
  loneWolfShowAll: false,
  draft: {
    playerName: "",
    picks: [], // [{ displayName, canonicalName, wikidataId, birthDate, ageAtStart }]
    loadedFromCloud: false,
    isComplete: false,
    isSecret: false,
    password: "",
  },
  draftsBySeason: new Map(),
  autoSave: {
    status: "idle", // 'idle' | 'saving' | 'saved' | 'needs-name' | 'error'
    message: "",
    inFlight: false,
    queued: false,
    timer: null,
  },
  countdownTimer: null,
  marquee: {
    paused: false,
    signature: "",
    baseHtml: "",
    fillerCopies: 0,
    durationSec: 0,
    observer: null,
  },
};

const DRAFT_STORAGE_KEY = "deathpool_draft_v1_";
const MARQUEE_PX_PER_SEC = 76;
const MARQUEE_MIN_DURATION_SEC = 18;

// ==================== Safe Escaping & Utilities ====================

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(message, isError = false) {
  const region = document.getElementById("status-region");
  if (!region) return;
  const el = document.createElement("div");
  el.className = `toast${isError ? " is-error" : ""}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => el.remove(), 4800);
}

function calculateAgeOnDate(birthDate, targetDate) {
  if (!birthDate || !targetDate) return null;
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(birthDate);
  const t = /^(\d{4})-(\d{2})-(\d{2})/.exec(targetDate);
  if (!b || !t) return null;
  let age = Number(t[1]) - Number(b[1]);
  if (Number(t[2]) < Number(b[2]) || (Number(t[2]) === Number(b[2]) && Number(t[3]) < Number(b[3]))) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

function getSundayWeekKey(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || "");
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() - dt.getUTCDay());
  return dt.toISOString().slice(0, 10);
}

function isEligibleDeath(dateStr, start, end) {
  if (!dateStr) return false;
  const d = dateStr.slice(0, 10);
  return d >= start && d <= end;
}

function isSeasonEnded(season) {
  if (!season?.eligibleEnd) return false;
  const endMs = Date.parse(`${String(season.eligibleEnd).slice(0, 10)}T23:59:59-05:00`);
  return Number.isFinite(endMs) && Date.now() > endMs;
}

function isSeasonFinalized(season) {
  if (!season) return false;
  if (season.seasonFinalized === true || season.status === "archived") return true;
  return Boolean(season.entriesLocked && isSeasonEnded(season));
}

// Client-side scoring engine matching src/scoring.ts 1:1
function computeStandings(season) {
  const celebs = season.celebrities || {};
  const start = season.eligibleStart || `${season.season}-01-05`;
  const end = season.eligibleEnd || `${season.season}-12-31`;
  const finalized = isSeasonFinalized(season);

  const drafted = new Set();
  for (const p of season.players || []) {
    for (const pk of p.picks || []) drafted.add(pk.canonicalName);
  }

  let earliestDeathDate = null;
  for (const name of drafted) {
    const c = celebs[name];
    if (c && c.deceased && isEligibleDeath(c.deathDate, start, end)) {
      const d = c.deathDate.slice(0, 10);
      if (!earliestDeathDate || d < earliestDeathDate) earliestDeathDate = d;
    }
  }

  const rows = (season.players || []).map((player) => {
    let deaths = 0;
    let basePoints = 0;
    const bonuses = [];
    const weekMap = new Map();
    let firstDeathDate = null;
    let gotFirstBlood = false;

    const scoredPicks = (player.picks || []).map((pick) => {
      const c = celebs[pick.canonicalName];
      const deceased = Boolean(c?.deceased && (!c.deathDate || isEligibleDeath(c.deathDate, start, end)));
      const birthDate = c?.birthDate ?? pick.birthDate ?? null;
      const age = c?.age ?? pick.ageAtStart ?? (birthDate ? calculateAgeOnDate(birthDate, start) : null);

      if (!deceased) {
        return { ...pick, age, deceased: false, deathDate: null, ageAtDeath: null, basePoints: 0, bonuses: [], totalPoints: 0 };
      }

      const deathDate = c?.deathDate ? c.deathDate.slice(0, 10) : null;
      const ageAtDeath = c?.ageAtDeath ?? (birthDate && deathDate ? calculateAgeOnDate(birthDate, deathDate) : age) ?? 100;
      const pts = Math.max(0, 100 - ageAtDeath);
      const pickBonuses = [];

      const bdayMatch = Boolean(c?.birthdayBonus) || Boolean(birthDate && deathDate && birthDate.slice(5, 10) === deathDate.slice(5, 10));
      if (bdayMatch) pickBonuses.push({ type: "birthday_death", label: "Birthday Death", points: 50, celebrity: pick.canonicalName });
      if (c?.crimeBonus) pickBonuses.push({ type: "crime_involved", label: "Crime Involved", points: 10, celebrity: pick.canonicalName });
      if (c?.suicideBonus) pickBonuses.push({ type: "suicide", label: "Suicide", points: 20, celebrity: pick.canonicalName });

      deaths += 1;
      basePoints += pts;
      bonuses.push(...pickBonuses);

      if (deathDate) {
        if (!firstDeathDate || deathDate < firstDeathDate) firstDeathDate = deathDate;
        if (earliestDeathDate && deathDate === earliestDeathDate && !gotFirstBlood) {
          gotFirstBlood = true;
          bonuses.push({ type: "first_blood", label: "First Blood", points: 10, celebrity: pick.canonicalName });
        }
        const wk = getSundayWeekKey(deathDate);
        if (wk) {
          if (!weekMap.has(wk)) weekMap.set(wk, []);
          weekMap.get(wk).push(pick.canonicalName);
        }
      }

      const pbSum = pickBonuses.reduce((s, b) => s + b.points, 0);
      return { ...pick, age, deceased: true, deathDate, ageAtDeath, basePoints: pts, bonuses: pickBonuses, totalPoints: pts + pbSum };
    });

    for (const [, names] of weekMap) {
      if (names.length >= 2) {
        const pairs = Math.floor(names.length / 2);
        for (let i = 0; i < pairs; i++) {
          bonuses.push({ type: "two_fer", label: "Two-Fer", points: 30, celebrity: names.slice(i * 2, i * 2 + 2).join(" & ") });
        }
      }
    }

    return { rank: 0, name: player.name, sealed: Boolean(player.sealed), submittedAt: player.submittedAt, deaths, basePoints, bonusPoints: 0, score: 0, bonuses, scoredPicks, _firstDeathDate: firstDeathDate };
  });

  const activeRows = rows.filter((r) => r.scoredPicks.length > 0);
  if (activeRows.length > 1 && activeRows.every((r) => r.deaths >= 1)) {
    let latest = null;
    for (const r of activeRows) {
      if (r._firstDeathDate && (!latest || r._firstDeathDate > latest)) latest = r._firstDeathDate;
    }
    if (latest) {
      for (const r of activeRows) {
        if (r._firstDeathDate === latest) r.bonuses.push({ type: "last_blood", label: "Last Blood", points: 20 });
      }
    }
  }

  if (finalized && activeRows.length > 0) {
    const maxDeaths = Math.max(...activeRows.map((r) => r.deaths));
    if (maxDeaths > 0) {
      for (const r of activeRows) {
        if (r.deaths === maxDeaths) r.bonuses.push({ type: "quantity_not_quality", label: "Quantity, not Quality", points: 30 });
      }
    }
  }

  for (const r of rows) {
    delete r._firstDeathDate;
    r.bonusPoints = r.bonuses.reduce((s, b) => s + b.points, 0);
    r.score = r.basePoints + r.bonusPoints;
  }

  rows.sort((a, b) => b.score - a.score || b.deaths - a.deaths || a.name.localeCompare(b.name));
  rows.forEach((r, i) => {
    if (i > 0 && r.score === rows[i - 1].score) {
      r.rank = rows[i - 1].rank;
    } else {
      r.rank = i + 1;
    }
  });
  return rows;
}

function computeSeasonSummary(season, standingsInput) {
  const standings = standingsInput || computeStandings(season);
  const seasonEnded = isSeasonEnded(season);
  const finalized = isSeasonFinalized(season);

  const activeRows = standings.filter((r) => r.scoredPicks.length > 0);
  const maxDeaths = activeRows.length > 0 ? Math.max(...activeRows.map((r) => r.deaths)) : 0;
  const qnqLeaders = maxDeaths > 0 ? activeRows.filter((r) => r.deaths === maxDeaths).map((r) => r.name) : [];

  const firstBloodRecipients = standings
    .filter((r) => r.bonuses.some((b) => b.type === "first_blood"))
    .map((r) => r.name);
  let earliestDate = null;
  for (const r of standings) {
    for (const pk of r.scoredPicks) {
      if (pk.deceased && pk.deathDate && (!earliestDate || pk.deathDate < earliestDate)) {
        earliestDate = pk.deathDate;
      }
    }
  }

  const lastBloodRecipients = standings
    .filter((r) => r.bonuses.some((b) => b.type === "last_blood"))
    .map((r) => r.name);
  const zeroDeathPlayers = activeRows.filter((r) => r.deaths === 0).map((r) => r.name);

  const champions =
    finalized && standings.length > 0 && standings[0].score > 0
      ? standings
          .filter((r) => r.rank === 1)
          .map((r) => ({
            name: r.name,
            score: r.score,
            deaths: r.deaths,
            basePoints: r.basePoints,
            bonusPoints: r.bonusPoints,
          }))
      : [];

  return {
    isFinalized: finalized,
    seasonEnded,
    champions,
    quantityNotQuality: {
      points: 30,
      awarded: finalized && maxDeaths > 0,
      maxDeaths,
      leaders: qnqLeaders,
    },
    lastBlood: {
      points: 20,
      awarded: lastBloodRecipients.length > 0,
      recipients: lastBloodRecipients,
      zeroDeathPlayers,
    },
    firstBlood: {
      points: 10,
      awarded: firstBloodRecipients.length > 0,
      recipients: firstBloodRecipients,
      date: earliestDate,
    },
  };
}

function computeAnalytics(season) {
  const celebs = season.celebrities || {};
  const players = (season.players || []).filter((p) => !p.sealed && (p.picks || []).length > 0);
  const counts = new Map(); // canonicalName -> { name, age, picks, hunters: [] }

  for (const p of players) {
    const uniquePerPlayer = new Set();
    for (const pk of p.picks || []) {
      const key = pk.canonicalName || pk.displayName;
      if (uniquePerPlayer.has(key)) continue;
      uniquePerPlayer.add(key);
      const c = celebs[key];
      const age = c?.age ?? pk.ageAtStart ?? (c?.birthDate ? calculateAgeOnDate(c.birthDate, season.eligibleStart || `${season.season}-01-05`) : null);
      if (!counts.has(key)) {
        counts.set(key, { name: key, age, picks: 0, hunters: [], deceased: Boolean(c?.deceased) });
      }
      const entry = counts.get(key);
      entry.picks += 1;
      entry.hunters.push(p.name);
    }
  }

  const allTargets = Array.from(counts.values());
  const mostWanted = [...allTargets]
    .filter((t) => t.picks >= 2)
    .sort((a, b) => b.picks - a.picks || (b.age ?? 0) - (a.age ?? 0) || a.name.localeCompare(b.name))
    .slice(0, 10);

  // Pairwise Shared Braincells
  const pairs = [];
  for (let i = 0; i < players.length; i++) {
    const setA = new Set(players[i].picks.map((x) => x.canonicalName));
    for (let j = i + 1; j < players.length; j++) {
      let overlap = 0;
      for (const pk of players[j].picks) {
        if (setA.has(pk.canonicalName)) overlap += 1;
      }
      if (overlap > 0) {
        pairs.push({ pair: `${players[i].name} & ${players[j].name}`, matches: overlap });
      }
    }
  }
  pairs.sort((a, b) => b.matches - a.matches || a.pair.localeCompare(b.pair));

  const loneWolves = allTargets
    .filter((t) => t.picks === 1)
    .sort((a, b) => (b.age ?? 0) - (a.age ?? 0) || a.name.localeCompare(b.name));

  const centuryClub = allTargets
    .filter((t) => typeof t.age === "number" && t.age >= 90)
    .sort((a, b) => b.age - a.age || b.picks - a.picks || a.name.localeCompare(b.name));

  const youthGoneWild = allTargets
    .filter((t) => typeof t.age === "number" && t.age < 50)
    .sort((a, b) => a.age - b.age || b.picks - a.picks || a.name.localeCompare(b.name));

  const buckets = [
    { range: "0-29", count: 0 },
    { range: "30-49", count: 0 },
    { range: "50-69", count: 0 },
    { range: "70-89", count: 0 },
    { range: "90+", count: 0 },
  ];
  let ageSum = 0;
  let ageCount = 0;
  for (const t of allTargets) {
    if (typeof t.age !== "number") continue;
    ageSum += t.age;
    ageCount += 1;
    if (t.age < 30) buckets[0].count += 1;
    else if (t.age < 50) buckets[1].count += 1;
    else if (t.age < 70) buckets[2].count += 1;
    else if (t.age < 90) buckets[3].count += 1;
    else buckets[4].count += 1;
  }

  return {
    totalUnique: allTargets.length,
    mostWanted,
    sharedBraincells: pairs.slice(0, 10),
    loneWolves,
    centuryClub: centuryClub.slice(0, 12),
    youthGoneWild: youthGoneWild.slice(0, 12),
    ageBuckets: buckets,
    averageAge: ageCount > 0 ? (ageSum / ageCount).toFixed(1) : "—",
  };
}

// ==================== Native Dialog Helper ====================

function openDialog({ title, bodyHtml, footerHtml = "", onOpen = null }) {
  const dlg = document.getElementById("app-dialog");
  document.getElementById("dialog-title").textContent = title;
  document.getElementById("dialog-body").innerHTML = bodyHtml;
  document.getElementById("dialog-footer").innerHTML =
    footerHtml || `<button type="button" class="btn btn-secondary" data-dialog-close>Close</button>`;

  dlg.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => dlg.close("cancel"));
  });
  if (typeof onOpen === "function") onOpen(dlg);
  dlg.showModal();
}

function setupDialogLightDismissFallback() {
  const dlg = document.getElementById("app-dialog");
  document.getElementById("dialog-close-btn").addEventListener("click", () => dlg.close("cancel"));
  dlg.addEventListener("close", () => {
    dlg.returnValue = "";
  });
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOut = false;
    dlg.addEventListener("pointerdown", (e) => {
      pressedOut = outside(e);
    });
    dlg.addEventListener("pointerup", (e) => {
      if (pressedOut && outside(e)) dlg.close("cancel");
    });
  }
}

// ==================== Data Loading ====================

async function fetchJsonWithFallback(apiPath, staticPath) {
  try {
    const res = await fetch(apiPath, { credentials: "same-origin" });
    if (res.ok) return await res.json();
  } catch {
    // fallback below
  }
  if (staticPath) {
    const res = await fetch(staticPath);
    if (res.ok) return await res.json();
  }
  throw new Error(`Failed to load ${apiPath}`);
}

async function loadSeasonsIndex() {
  state.seasonsIndex = await fetchJsonWithFallback("/api/seasons", "/data/seasons.json");
  return state.seasonsIndex;
}

async function loadSeason(year) {
  syncDraftInputsFromDom();
  if (state.seasonData && (state.draft.playerName || state.draft.picks.length > 0 || state.draft.password || state.draft.loadedFromCloud)) {
    state.draftsBySeason.set(state.currentYear, {
      ...state.draft,
      picks: [...state.draft.picks],
    });
  }
  const data = await fetchJsonWithFallback(`/api/season/${year}`, `/data/${year}.json`);
  state.currentYear = year;
  state.seasonData = data;
  state.allSeasonsCache.set(year, data);
  const inMemory = state.draftsBySeason.get(year);
  if (inMemory) {
    state.draft = { ...inMemory, picks: [...inMemory.picks] };
  } else {
    loadDraftFromStorage(year);
  }
  return data;
}

async function ensureAllSeasonsLoaded() {
  if (!state.seasonsIndex) await loadSeasonsIndex();
  await Promise.all(
    state.seasonsIndex.seasons.map(async (s) => {
      if (!state.allSeasonsCache.has(s.year)) {
        try {
          const d = await fetchJsonWithFallback(`/api/season/${s.year}`, s.file);
          state.allSeasonsCache.set(s.year, d);
        } catch {
          // ignore individual failure
        }
      }
    })
  );
}

// ==================== Header, Marquee & Navigation ====================

function syncUrl() {
  const url = new URL(window.location.href);
  if (state.isAdminRoute) {
    url.pathname = "/admin";
    url.search = "";
  } else {
    url.pathname = "/";
    url.searchParams.set("season", String(state.currentYear));
    url.searchParams.set("tab", state.activeTab);
  }
  history.replaceState(null, "", url.toString());
}

function renderSeasonHeader() {
  const s = state.seasonData;
  document.getElementById("season-title").textContent = s?.title || `DEATH POOL ${state.currentYear}`;
  document.getElementById("season-subtitle").textContent = s?.subtitle || "THE CLOCK IS TICKING";
  document.title = `${s?.title || `DEATH POOL ${state.currentYear}`} — Multi-Year Reaper Tracker`;

  // Render History / Season Switcher pills
  const pillsWrap = document.getElementById("season-pills");
  pillsWrap.innerHTML = "";
  for (const item of state.seasonsIndex?.seasons || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `season-pill${!state.isAdminRoute && item.year === state.currentYear ? " is-active" : ""}`;
    const tag =
      item.status === "archived"
        ? "Archive"
        : item.seasonFinalized
          ? "Final"
          : item.status === "in_progress"
            ? "Active"
            : item.entriesLocked
              ? "Live"
              : "Open";
    btn.innerHTML = `${esc(item.year)}<span class="pill-tag">${esc(tag)}</span>`;
    btn.addEventListener("click", async () => {
      state.isAdminRoute = false;
      await loadSeason(item.year);
      if (state.seasonData.status === "open" && !state.seasonData.entriesLocked) {
        state.activeTab = "entry";
      } else if (state.activeTab === "entry") {
        state.activeTab = "leaderboard";
      }
      renderAll();
      syncUrl();
    });
    pillsWrap.appendChild(btn);
  }

  // Context banner for archived, finalized/complete, or still-running prior seasons
  const banner = document.getElementById("archive-banner");
  const isArchived = !state.isAdminRoute && s?.status === "archived";
  const isFinalizedLive = !state.isAdminRoute && !isArchived && isSeasonFinalized(s);
  const isInProgressPrior = !state.isAdminRoute && !isFinalizedLive && s?.status === "in_progress";
  banner.hidden = !(isArchived || isFinalizedLive || isInProgressPrior);
  const pillEl = banner.querySelector(".archive-pill");
  if (isFinalizedLive) {
    if (pillEl) pillEl.textContent = `${s.season} SEASON COMPLETE`;
    document.getElementById("archive-banner-text").textContent =
      `Death Pool ${s.season} has concluded — end-of-season bonuses (including Quantity, not Quality +30) are tallied and the official winner is declared below.`;
  } else if (isInProgressPrior) {
    if (pillEl) pillEl.textContent = `${s.season} SEASON IN PROGRESS`;
    document.getElementById("archive-banner-text").textContent =
      `Death Pool ${s.season} is live through Dec 31, ${s.season} — deaths & Grim News Feed update automatically; end-of-season bonuses tally automatically at season close.`;
  } else if (isArchived) {
    const snap = s.snapshotDate ? ` · Snapshot ${s.snapshotDate}` : "";
    if (pillEl) pillEl.textContent = "ARCHIVED SEASON";
    document.getElementById("archive-banner-text").textContent =
      `Viewing permanently finalized ${s.season} Death Pool records${snap} — all end-of-season bonuses included.`;
  }

  // Show/hide Entry Portal tab whenever an open pre-season exists (so clicking it from 2026 jumps straight to 2027)
  const entryTab = document.getElementById("tab-entry");
  const openMeta = (state.seasonsIndex?.seasons || []).find((x) => {
    if (x.status !== "open") return false;
    const cached = state.allSeasonsCache.get(x.year);
    return !cached || (!cached.entriesLocked && cached.status === "open");
  });
  const currentCanSubmit = Boolean(s && !s.entriesLocked && s.status === "open");
  const entryTargetYear = currentCanSubmit ? s.season : openMeta ? openMeta.year : null;
  entryTab.hidden = !entryTargetYear;
  if (entryTargetYear) {
    entryTab.dataset.targetSeason = String(entryTargetYear);
    entryTab.querySelector("span:last-child").textContent = `${entryTargetYear} Entry Portal`;
  } else {
    delete entryTab.dataset.targetSeason;
  }

  // Admin nav button active highlight
  document.getElementById("admin-nav-btn").classList.toggle("is-active", state.isAdminRoute);
}

function setupMarqueeControls() {
  const bar = document.getElementById("marquee-bar");
  const viewport = document.getElementById("marquee-viewport");
  const toggleBtn = document.getElementById("marquee-toggle");
  const badgeBtn = document.getElementById("marquee-badge-btn");

  if (badgeBtn) {
    badgeBtn.addEventListener("click", () => {
      selectTab("sentinel");
      const panel = document.getElementById("panel-sentinel");
      if (panel) panel.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  if (!bar || !toggleBtn) return;

  const pauseIcon = toggleBtn.querySelector(".marquee-icon-pause");
  const playIcon = toggleBtn.querySelector(".marquee-icon-play");
  const label = toggleBtn.querySelector(".marquee-toggle-label");

  const applyPausedUi = (paused) => {
    bar.classList.toggle("is-paused", paused);
    if (pauseIcon) pauseIcon.toggleAttribute("hidden", paused);
    if (playIcon) playIcon.toggleAttribute("hidden", !paused);
    if (label) label.textContent = paused ? "Play" : "Pause";
    toggleBtn.setAttribute("aria-label", paused ? "Play Grim News Feed" : "Pause Grim News Feed");
  };

  toggleBtn.addEventListener("click", () => {
    state.marquee.paused = !state.marquee.paused;
    applyPausedUi(state.marquee.paused);
  });

  if (document.fonts && typeof document.fonts.ready?.then === "function") {
    document.fonts.ready.then(() => syncMarqueeTiming());
  }

  if (viewport && typeof ResizeObserver !== "undefined" && !state.marquee.observer) {
    state.marquee.observer = new ResizeObserver(() => syncMarqueeTiming());
    state.marquee.observer.observe(viewport);
  }
}

function buildMarqueeMarkup(baseHtml, fillerCopies) {
  let groupInner = baseHtml;
  for (let i = 0; i < fillerCopies; i += 1) {
    groupInner += `<span class="marquee-filler" aria-hidden="true">${baseHtml}</span>`;
  }
  return `<div class="marquee-group">${groupInner}</div><div class="marquee-group" aria-hidden="true">${groupInner}</div>`;
}

function syncMarqueeTiming() {
  const track = document.getElementById("marquee-track");
  const viewport = document.getElementById("marquee-viewport");
  if (!track || !viewport || !state.marquee.baseHtml) return;

  const firstGroup = track.querySelector(".marquee-group");
  if (!firstGroup) return;

  const viewportWidth = viewport.getBoundingClientRect().width;
  const groupWidth = firstGroup.getBoundingClientRect().width;
  const currentCopies = 1 + state.marquee.fillerCopies;
  const baseWidth = currentCopies > 0 ? groupWidth / currentCopies : 0;

  const neededFillers =
    baseWidth > 0 && viewportWidth > baseWidth ? Math.min(5, Math.ceil(viewportWidth / baseWidth) - 1) : 0;

  if (neededFillers !== state.marquee.fillerCopies) {
    state.marquee.fillerCopies = neededFillers;
    track.innerHTML = buildMarqueeMarkup(state.marquee.baseHtml, neededFillers);
  }

  const loopWidth = track.querySelector(".marquee-group")?.getBoundingClientRect().width || 0;
  if (loopWidth > 0) {
    const nextDuration = Math.max(MARQUEE_MIN_DURATION_SEC, loopWidth / MARQUEE_PX_PER_SEC);
    if (!state.marquee.durationSec || Math.abs(nextDuration - state.marquee.durationSec) > 0.75) {
      state.marquee.durationSec = nextDuration;
      track.style.setProperty("--marquee-duration", `${nextDuration.toFixed(2)}s`);
    }
    track.classList.add("is-ready");
  }
}

function getConsolidatedSentinelEvents(s) {
  const cutoffDate = new Date();
  cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - 3);
  const cutoffMs = cutoffDate.getTime();
  const events = (s?.sentinel || []).filter((ev) => {
    const raw = ev?.timestamp || ev?.displayTime || "";
    const parsedMs = Date.parse(raw);
    return Number.isFinite(parsedMs) && parsedMs > cutoffMs;
  });
  const rosterLookup = new Map();
  for (const pl of s?.players || []) {
    const playerName = (pl?.name || "").trim();
    for (const pk of Array.isArray(pl?.picks) ? pl.picks : []) {
      const canonicalRaw = (pk?.canonicalName || pk?.displayName || "").trim();
      const canonical = canonicalRaw.toLowerCase();
      const display = (pk?.displayName || "").trim().toLowerCase();
      if (!canonicalRaw) continue;
      const rec = s?.celebrities?.[canonicalRaw] || s?.celebrities?.[pk?.displayName || ""];
      const ageAtDeath =
        typeof rec?.ageAtDeath === "number" && Number.isFinite(rec.ageAtDeath) ? rec.ageAtDeath : null;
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

  const output = [];
  const deathEntries = new Map();
  for (const ev of events) {
    if (ev.type !== "death") {
      output.push(ev);
      continue;
    }
    const rawName = String(ev.canonicalName || ev.celebrity || "").trim();
    const info = rosterLookup.get(rawName.toLowerCase());
    const canonicalName = info?.canonicalName || rawName;
    const key = canonicalName.toLowerCase();
    const parsedAgeMatch = /\(Age\s+(\d+)\b/i.exec(ev.message || "");
    const extractedAge = parsedAgeMatch ? Number(parsedAgeMatch[1]) : null;
    const resolvedAge = info?.ageAtDeath ?? extractedAge;

    let entry = deathEntries.get(key);
    if (!entry) {
      entry = {
        index: output.length,
        canonicalName,
        players: new Set(),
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
    const agePart =
      typeof entry.ageAtDeath === "number" && Number.isFinite(entry.ageAtDeath)
        ? ` (Age ${Math.round(entry.ageAtDeath)})`
        : "";
    const playersPart = sortedPlayers.length > 0 ? ` — Picked by: ${sortedPlayers.join(", ")}` : "";
    output[entry.index] = {
      ...output[entry.index],
      celebrity: entry.canonicalName,
      canonicalName: entry.canonicalName,
      player: sortedPlayers.join(", ") || null,
      message: `${entry.canonicalName} declared dead${agePart}${playersPart}`,
    };
  }

  return output;
}

function stripMarqueeSource(message, sourceTitle) {
  let clean = String(message || "").replace(/^Grim News Feed:\s*/i, "").trim();
  const src = String(sourceTitle || "").trim();
  if (src) {
    const suffixRe = new RegExp(`\\s+[-–—]\\s+${src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
    clean = clean.replace(suffixRe, "").trim();
  }
  return clean;
}

function renderMarquee() {
  const track = document.getElementById("marquee-track");
  if (!track) return;
  const s = state.seasonData;
  const items = [];

  if (s && isSeasonFinalized(s) && (s.players || []).length > 0 && !s.picksSealed) {
    const standings = computeStandings(s);
    const summary = computeSeasonSummary(s, standings);
    if (summary.champions.length > 0) {
      const names = summary.champions.map((c) => c.name).join(" & ");
      const label = summary.champions.length > 1 ? "CO-CHAMPIONS" : "OFFICIAL CHAMPION";
      items.push({
        text: `🏆 ${s.season} ${label}: ${names} (${summary.champions[0].score} PTS · ${summary.champions[0].deaths} Deaths) — End-of-season bonuses tallied!`,
      });
    }
  }

  for (const ev of getConsolidatedSentinelEvents(s).slice(0, 6)) {
    const prefix = ev.type === "death" ? "💀" : "⚡";
    const cleanMsg = stripMarqueeSource(ev.message, ev.sourceTitle);
    items.push({
      prefix,
      time: ev.displayTime || "",
      text: cleanMsg,
    });
  }

  if (items.length === 0) {
    if (s && !s.entriesLocked && s.status === "open") {
      const allEntries = s.players || [];
      const sealedCount = allEntries.filter((p) => p.isComplete !== false).length;
      const draftCount = allEntries.length - sealedCount;
      items.push({
        text: `✍️ ${s.season} ENTRY PORTAL OPEN — Save partial progress anytime & finalize all 20 picks by Jan 4, ${s.season} 11:59 PM COT`,
      });
      items.push({
        text: `🔒 ${sealedCount} complete roster${sealedCount === 1 ? "" : "s"}${draftCount > 0 ? ` · ${draftCount} partial list${draftCount === 1 ? "" : "s"} in progress` : ""} — Optional password keeps picks hidden until Jan 4`,
      });
      items.push({
        text: `📜 Toggle "2026 Active" in the top bar anytime to follow the ongoing 2026 season (runs through Dec 31)`,
      });
      items.push({
        text: `🤖 Automated Grim News Feed standing by via Cloudflare Cron + Wikidata + Workers AI`,
      });
    } else {
      items.push({ text: `💀 DEATH POOL ${state.currentYear} — The Grim News Feed is watching` });
      items.push({ text: `⚖️ Scoring: 100 - Age at Death + 7 Bonus Categories` });
    }
  }

  const signature = JSON.stringify(items);
  if (signature === state.marquee.signature && track.classList.contains("is-ready")) {
    return;
  }

  const baseHtml = items
    .map((item) => {
      const parts = [];
      if (item.prefix) parts.push(`<span aria-hidden="true">${esc(item.prefix)}</span>`);
      if (item.time) parts.push(`<span class="marquee-time">${esc(item.time)}</span>`);
      parts.push(`<span class="marquee-text">${esc(item.text)}</span>`);
      return `<span class="marquee-item">${parts.join(" ")}</span><span class="marquee-sep" aria-hidden="true">◆</span>`;
    })
    .join("");

  state.marquee.signature = signature;
  state.marquee.baseHtml = baseHtml;
  state.marquee.fillerCopies = 0;
  state.marquee.durationSec = 0;

  track.classList.remove("is-ready");
  track.innerHTML = buildMarqueeMarkup(baseHtml, 0);
  syncMarqueeTiming();
}

function selectTab(tabName) {
  state.isAdminRoute = false;
  state.activeTab = tabName;

  document.getElementById("panel-admin").hidden = true;
  document.getElementById("admin-nav-btn").classList.remove("is-active");

  const tabs = Array.from(document.querySelectorAll('#main-tablist [role="tab"]'));
  for (const tab of tabs) {
    const isSel = tab.dataset.tab === tabName;
    tab.setAttribute("aria-selected", String(isSel));
    const panel = document.getElementById(`panel-${tab.dataset.tab}`);
    if (panel) panel.hidden = !isSel;
  }

  renderCurrentView();
  syncUrl();
}

function openAdminView() {
  state.isAdminRoute = true;
  state.adminYear = state.currentYear;
  for (const tab of document.querySelectorAll('#main-tablist [role="tab"]')) {
    tab.setAttribute("aria-selected", "false");
    const panel = document.getElementById(`panel-${tab.dataset.tab}`);
    if (panel) panel.hidden = true;
  }
  document.getElementById("panel-admin").hidden = false;
  renderSeasonHeader();
  renderAdminView();
  syncUrl();
}

// ==================== Leaderboard View ====================

function renderLeaderboard() {
  const container = document.getElementById("view-leaderboard");
  const s = state.seasonData;
  if (!s) return;

  if (s.status === "open" && !s.entriesLocked) {
    const players = s.players || [];
    container.innerHTML = `
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(s.season)} Pre-Season Roster Status</h2>
          <p class="section-subtitle">Entries are open until <strong>Jan 4, ${esc(s.season)} 11:59 PM COT</strong>. Password-protected lists remain secret until lock; open lists can be viewed on the Rosters tab.</p>
        </div>
        <button type="button" class="btn btn-primary" id="lb-go-entry">✍️ Populate / Edit ${esc(s.season)} Picks</button>
      </div>

      <div class="card card-crimson" style="margin-bottom:1.25rem">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:1rem">
          <div>
            <div style="font-family:var(--font-mono);font-size:0.78rem;color:#fca5a5;letter-spacing:0.1em">SUBMISSION STATUS</div>
            <div style="font-family:var(--font-display);font-size:1.5rem;margin-top:0.2rem">${players.filter((p) => p.isComplete !== false).length} Complete · ${players.filter((p) => p.isComplete === false).length} Partial Drafts</div>
          </div>
          <div style="display:flex;gap:0.65rem;flex-wrap:wrap">
            <button type="button" class="btn btn-amber" id="lb-view-2026">📜 View 2026 Season (Active)</button>
          </div>
        </div>
      </div>

      ${
        players.length === 0
          ? `<div class="empty-state">No ${esc(s.season)} entries saved yet — start drafting your 20 souls (or save a partial list!) in the Entry Portal.</div>`
          : `<div class="table-wrapper" tabindex="0" role="region" aria-labelledby="sealed-table-caption">
              <table class="data-table">
                <caption id="sealed-table-caption">${esc(s.season)} Contestants</caption>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Player</th>
                    <th>Souls Drafted</th>
                    <th>Status</th>
                    <th>Privacy</th>
                  </tr>
                </thead>
                <tbody>
                  ${players
                    .map(
                      (p, i) => `
                    <tr>
                      <td><span class="rank-badge">${i + 1}</span></td>
                      <td><strong>${esc(p.name)}</strong></td>
                      <td class="num-cell">${esc(p.pickCount || 0)} / ${esc(s.picksPerPlayer || 20)}</td>
                      <td>${
                        p.isComplete === false
                          ? `<span class="stat-pill stat-pill-amber">✍️ Partial Draft</span>`
                          : `<span class="bonus-chip">✓ Complete</span>`
                      }</td>
                      <td>${
                        p.sealed
                          ? `<span class="bonus-chip">🔒 Secret until Jan 4</span>`
                          : `<span class="stat-row-sub">👁️ Visible on Rosters</span>`
                      }</td>
                    </tr>`
                    )
                    .join("")}
                </tbody>
              </table>
            </div>`
      }
    `;

    container.querySelector("#lb-go-entry")?.addEventListener("click", () => selectTab("entry"));
    container.querySelector("#lb-view-2026")?.addEventListener("click", async () => {
      await loadSeason(2026);
      state.activeTab = "leaderboard";
      renderAll();
      syncUrl();
    });
    return;
  }

  const standings = computeStandings(s);
  if (standings.length === 0) {
    container.innerHTML = `<div class="empty-state">No players found for the ${esc(s.season)} season yet.</div>`;
    return;
  }

  const summary = computeSeasonSummary(s, standings);
  const top3 = standings.slice(0, 3);
  const isFinal = summary.isFinalized;

  function formatPodiumLabel(row, idx) {
    if (isFinal && row.rank === 1) {
      return summary.champions.length > 1 ? "🏆 Co-Champion" : "🏆 Champion";
    }
    if (row.rank === 1) return "🥇 1st Place";
    if (row.rank === 2) return "🥈 2nd Place";
    if (row.rank === 3) return "🥉 3rd Place";
    return `#${row.rank || idx + 1}`;
  }

  const championBannerHtml =
    isFinal && summary.champions.length > 0
      ? `
        <section class="champion-banner" aria-label="${esc(s.season)} Official Winner">
          <div>
            <div class="champion-banner-kicker">
              🏆 ${esc(s.season)} OFFICIAL ${summary.champions.length > 1 ? "CO-CHAMPIONS" : "CHAMPION"}
            </div>
            <div class="champion-banner-name">${esc(summary.champions.map((c) => c.name).join(" & "))}</div>
            <div class="champion-banner-note">
              Season complete — all end-of-season bonuses (including <strong>Quantity, not Quality +30</strong>) have been tallied and added to final totals.
            </div>
          </div>
          <div class="champion-banner-score">
            <span class="champion-banner-pts">${summary.champions[0].score} <span style="font-size:0.95rem;color:var(--text-muted)">PTS</span></span>
            <span class="champion-banner-sub">
              Base ${summary.champions[0].basePoints} + Bonuses +${summary.champions[0].bonusPoints} · 💀 ${summary.champions[0].deaths} Death${summary.champions[0].deaths === 1 ? "" : "s"}
            </span>
          </div>
        </section>`
      : "";

  const qnq = summary.quantityNotQuality;
  const lb = summary.lastBlood;
  const fb = summary.firstBlood;

  const qnqBadge = qnq.awarded
    ? `<span class="eos-badge eos-badge-awarded">✓ Included in Final Totals</span>`
    : isFinal
      ? `<span class="eos-badge eos-badge-none">Not Awarded</span>`
      : `<span class="eos-badge eos-badge-pending">⏳ Tallied Dec 31</span>`;

  const qnqText = qnq.awarded
    ? `Awarded to <strong>${esc(qnq.leaders.join(" & "))}</strong> (${qnq.maxDeaths} death${qnq.maxDeaths === 1 ? "" : "s"}).`
    : isFinal
      ? `No deaths recorded during the ${esc(s.season)} season.`
      : qnq.leaders.length > 0
        ? `Currently leading: <strong>${esc(qnq.leaders.join(" & "))}</strong> (${qnq.maxDeaths} death${qnq.maxDeaths === 1 ? "" : "s"}) — automatically added at season close on Dec 31, ${esc(s.season)}.`
        : `No deaths yet — awarded at season close on Dec 31, ${esc(s.season)} to whoever has the most deaths.`;

  const lbBadge = lb.awarded
    ? `<span class="eos-badge eos-badge-awarded">✓ Included in Totals</span>`
    : isFinal
      ? `<span class="eos-badge eos-badge-none">Not Qualified</span>`
      : `<span class="eos-badge eos-badge-pending">⏳ Pending</span>`;

  const lbText = lb.awarded
    ? `Awarded to <strong>${esc(lb.recipients.join(" & "))}</strong> (last player to get their first death).`
    : isFinal
      ? `Not awarded — ${esc(lb.zeroDeathPlayers.join(", "))} finished with 0 deaths (requires every player to have ≥1 death).`
      : lb.zeroDeathPlayers.length > 0
        ? `Waiting on <strong>${esc(lb.zeroDeathPlayers.join(", "))}</strong> (0 deaths) — awarded once every player has ≥1 death.`
        : `Requires at least 2 players with ≥1 death.`;

  const fbBadge = fb.awarded
    ? `<span class="eos-badge eos-badge-awarded">✓ Included in Totals</span>`
    : isFinal
      ? `<span class="eos-badge eos-badge-none">Not Awarded</span>`
      : `<span class="eos-badge eos-badge-pending">⏳ Pending</span>`;

  const fbText = fb.awarded
    ? `Awarded to <strong>${esc(fb.recipients.join(", "))}</strong>${fb.date ? ` (${esc(fb.date)})` : ""}.`
    : `No deaths recorded yet for ${esc(s.season)}.`;

  const eosBonusCardHtml = `
    <section class="eos-bonus-card" aria-label="Season and End-of-Season Bonus Tally">
      <div class="eos-bonus-head">
        <h3>${isFinal ? `⚖️ ${esc(s.season)} Final Pool &amp; End-of-Season Bonuses` : `⚖️ ${esc(s.season)} Pool &amp; End-of-Season Bonus Tracker`}</h3>
        <span class="stat-row-sub">${
          isFinal
            ? "All qualifying bonuses are tallied into the scores below"
            : `End-of-season bonuses tally automatically after Dec 31, ${esc(s.season)} 11:59 PM COT`
        }</span>
      </div>
      <div class="eos-bonus-grid">
        <div class="eos-bonus-item${qnq.awarded ? " is-awarded" : ""}">
          <div class="eos-bonus-top">
            <span class="eos-bonus-title">Quantity, not Quality</span>
            <span class="eos-bonus-pts">+30 pts</span>
          </div>
          ${qnqBadge}
          <div class="eos-bonus-status">${qnqText}</div>
        </div>
        <div class="eos-bonus-item${lb.awarded ? " is-awarded" : ""}">
          <div class="eos-bonus-top">
            <span class="eos-bonus-title">Last Blood</span>
            <span class="eos-bonus-pts">+20 pts</span>
          </div>
          ${lbBadge}
          <div class="eos-bonus-status">${lbText}</div>
        </div>
        <div class="eos-bonus-item${fb.awarded ? " is-awarded" : ""}">
          <div class="eos-bonus-top">
            <span class="eos-bonus-title">First Blood</span>
            <span class="eos-bonus-pts">+10 pts</span>
          </div>
          ${fbBadge}
          <div class="eos-bonus-status">${fbText}</div>
        </div>
      </div>
    </section>
  `;

  container.innerHTML = `
    ${championBannerHtml}

    <div class="section-header">
      <div>
        <h2 class="section-title">${esc(s.season)} ${isFinal ? "Final Standings" : "Live Standings"}</h2>
        <p class="section-subtitle">Click any player to inspect their full scored breakdown and bonuses.</p>
      </div>
      <div style="font-family:var(--font-mono);font-size:0.8rem;color:var(--text-muted)">
        ${standings.length} Players · ${standings.reduce((acc, r) => acc + r.deaths, 0)} Total Death Hits
      </div>
    </div>

    <div class="podium-grid">
      ${top3
        .map(
          (row, idx) => `
        <button type="button" class="podium-card podium-${Math.min(3, row.rank)}" data-inspect-player="${esc(row.name)}">
          <div class="podium-top">
            <span class="podium-rank">${formatPodiumLabel(row, idx)}</span>
            <span class="podium-deaths">💀 ${row.deaths} Death${row.deaths === 1 ? "" : "s"}</span>
          </div>
          <div class="podium-name">${esc(row.name)}</div>
          <div class="podium-score-row">
            <span class="podium-score">${row.score}</span>
            <span class="podium-pts-label">PTS</span>
          </div>
          ${
            row.bonuses.length > 0
              ? `<div class="bonus-chip-row">${row.bonuses
                  .map(
                    (b) =>
                      `<span class="bonus-chip${b.type === "quantity_not_quality" ? " bonus-chip-eos" : ""}">+${b.points} ${esc(b.label)}</span>`
                  )
                  .join("")}</div>`
              : `<div class="stat-row-sub">Base points only (${row.basePoints})</div>`
          }
        </button>`
        )
        .join("")}
    </div>

    ${eosBonusCardHtml}

    <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="standings-caption">
      <table class="data-table">
        <caption id="standings-caption">Full ${esc(s.season)} ${isFinal ? "Final " : ""}Standings Table</caption>
        <thead>
          <tr>
            <th>#</th>
            <th>Player</th>
            <th style="text-align:right">Deaths</th>
            <th style="text-align:right">Base Pts</th>
            <th style="text-align:right">Bonuses</th>
            <th style="text-align:right">Score</th>
          </tr>
        </thead>
        <tbody>
          ${standings
            .map(
              (row) => `
            <tr class="clickable-row" data-inspect-player="${esc(row.name)}">
              <td><span class="rank-badge ${row.rank <= 3 ? `rank-${row.rank}` : ""}">${row.rank}</span></td>
              <td>
                <strong>${esc(row.name)}</strong>${isFinal && row.rank === 1 && row.score > 0 ? ` <span class="bonus-chip bonus-chip-eos">🏆 ${summary.champions.length > 1 ? "Co-Champion" : "Winner"}</span>` : ""}
                ${
                  row.bonuses.length > 0
                    ? `<div class="bonus-chip-row" style="margin-top:0.25rem">${row.bonuses
                        .map(
                          (b) =>
                            `<span class="bonus-chip${b.type === "quantity_not_quality" ? " bonus-chip-eos" : ""}">+${b.points} ${esc(b.label)}</span>`
                        )
                        .join("")}</div>`
                    : ""
                }
              </td>
              <td class="num-cell">${row.deaths > 0 ? `💀 ${row.deaths}` : "0"}</td>
              <td class="num-cell">${row.basePoints}</td>
              <td class="num-cell">${row.bonusPoints > 0 ? `+${row.bonusPoints}` : "—"}</td>
              <td class="score-cell">${row.score}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;

  container.querySelectorAll("[data-inspect-player]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = standings.find((r) => r.name === el.dataset.inspectPlayer);
      if (target) openPlayerBreakdownModal(target);
    });
  });
}

function openPlayerBreakdownModal(row) {
  const deadPicks = row.scoredPicks.filter((p) => p.deceased);
  const alivePicks = row.scoredPicks.filter((p) => !p.deceased);

  const bodyHtml = `
    <div style="display:flex;flex-wrap:wrap;gap:1rem;margin-bottom:1.1rem;padding:0.9rem;background:rgba(15,23,42,0.85);border-radius:10px;border:1px solid var(--border-subtle)">
      <div><div class="stat-row-sub">RANK</div><strong style="font-size:1.2rem;font-family:var(--font-mono)">#${row.rank}</strong></div>
      <div><div class="stat-row-sub">DEATHS</div><strong style="font-size:1.2rem;font-family:var(--font-mono);color:#fca5a5">💀 ${row.deaths}</strong></div>
      <div><div class="stat-row-sub">BASE PTS</div><strong style="font-size:1.2rem;font-family:var(--font-mono)">${row.basePoints}</strong></div>
      <div><div class="stat-row-sub">BONUSES</div><strong style="font-size:1.2rem;font-family:var(--font-mono);color:#c084fc">+${row.bonusPoints}</strong></div>
      <div style="margin-inline-start:auto"><div class="stat-row-sub">TOTAL</div><strong style="font-size:1.45rem;font-family:var(--font-mono);color:var(--amber-bright)">${row.score}</strong></div>
    </div>

    ${
      row.bonuses.length > 0
        ? `<h2 style="font-family:var(--font-display);font-size:0.95rem;color:var(--amber-bright);margin:0 0 0.5rem">Bonuses Earned</h2>
           <div class="bonus-chip-row" style="margin-bottom:1rem">
             ${row.bonuses.map((b) => `<span class="bonus-chip">+${b.points} ${esc(b.label)}${b.celebrity ? ` (${esc(b.celebrity)})` : ""}</span>`).join("")}
           </div>`
        : ""
    }

    <h2 style="font-family:var(--font-display);font-size:0.95rem;color:#fca5a5;margin:0 0 0.5rem">Deceased Picks (${deadPicks.length})</h2>
    ${
      deadPicks.length === 0
        ? `<p class="stat-row-sub" style="margin-bottom:1rem">None yet.</p>`
        : `<ul class="roster-list" style="margin-bottom:1rem">
            ${deadPicks
              .map(
                (p) => `
              <li class="pick-row is-deceased">
                <div class="pick-row-left">
                  <span aria-hidden="true">💀</span>
                  <span class="pick-name">${esc(p.displayName)}</span>
                  <span class="pick-age">Age ${esc(p.ageAtDeath)} · ${esc(p.deathDate || "")}</span>
                </div>
                <span class="pick-pts-badge">+${p.totalPoints} pts</span>
              </li>`
              )
              .join("")}
          </ul>`
    }

    <h2 style="font-family:var(--font-display);font-size:0.95rem;color:var(--text-secondary);margin:0 0 0.5rem">Still Living (${alivePicks.length})</h2>
    <ul class="roster-list">
      ${alivePicks
        .map(
          (p) => `
        <li class="pick-row">
          <div class="pick-row-left">
            <span class="pick-num">#${p.pickNumber}</span>
            <span class="pick-name">${esc(p.displayName)}</span>
          </div>
          <span class="pick-age">${p.age != null ? `Age ${p.age}` : "—"}</span>
        </li>`
        )
        .join("")}
    </ul>
  `;

  openDialog({ title: `${row.name} — ${state.currentYear} Breakdown`, bodyHtml });
}

// ==================== Rosters View ====================

function renderRosters() {
  const container = document.getElementById("view-rosters");
  const s = state.seasonData;
  if (!s) return;

  if (s.picksSealed && (s.players || []).length === 0) {
    container.innerHTML = `
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(s.season)} Rosters</h2>
          <p class="section-subtitle">No entries submitted yet for ${esc(s.season)}. Password-protected lists stay hidden until Jan 4, ${esc(s.season)} 11:59 PM COT.</p>
        </div>
        <button type="button" class="btn btn-primary" id="ros-go-entry">✍️ Populate Your Picks</button>
      </div>
      <div class="empty-state">No rosters started yet for ${esc(s.season)}.</div>
    `;
    container.querySelector("#ros-go-entry")?.addEventListener("click", () => selectTab("entry"));
    return;
  }

  const standings = computeStandings(s);
  const playerMetaMap = new Map((s.players || []).map((p) => [p.name, p]));
  const f = state.rosterFilters;
  const playerNames = standings.map((r) => r.name).sort((a, b) => a.localeCompare(b));

  const filteredStandings = standings
    .filter((r) => f.player === "ALL" || r.name === f.player)
    .map((r) => {
      const q = f.query.trim().toLowerCase();
      const picks = r.scoredPicks.filter((pk) => {
        if (f.status === "DECEASED" && !pk.deceased) return false;
        if (f.status === "ALIVE" && pk.deceased) return false;
        if (q && !pk.displayName.toLowerCase().includes(q) && !pk.canonicalName.toLowerCase().includes(q)) {
          return false;
        }
        return true;
      });
      return { ...r, filteredPicks: picks };
    })
    .filter((r) => r.sealed || r.filteredPicks.length > 0 || (f.query === "" && f.status === "ALL"));

  let bodyMarkup = "";
  if (f.viewMode === "matrix" && f.player === "ALL" && !f.query && f.status === "ALL") {
    const sortedAlpha = [...standings].sort((a, b) => a.name.localeCompare(b.name));
    const maxRows = Math.max(20, ...sortedAlpha.map((r) => r.scoredPicks.length));
    bodyMarkup = `
      <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="matrix-caption">
        <table class="data-table matrix-table">
          <caption id="matrix-caption">Master Roster Sheet (${esc(s.season)})</caption>
          <thead>
            <tr>
              <th>#</th>
              ${sortedAlpha.map((p) => `<th>${esc(p.name)}${p.sealed ? " 🔒" : ""}</th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${Array.from({ length: maxRows }, (_, idx) => {
              return `<tr>
                <th>${idx + 1}</th>
                ${sortedAlpha
                  .map((p) => {
                    if (p.sealed) return idx === 0 ? `<td><span class="bonus-chip">🔒 Secret until Jan 4</span></td>` : `<td style="color:var(--text-muted)">•••</td>`;
                    const pk = p.scoredPicks[idx];
                    if (!pk) return `<td>—</td>`;
                    return pk.deceased
                      ? `<td class="cell-deceased">💀 ${esc(pk.displayName)} <span class="pick-pts-badge">+${pk.totalPoints}</span></td>`
                      : `<td>${esc(pk.displayName)}</td>`;
                  })
                  .join("")}
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    `;
  } else {
    bodyMarkup =
      filteredStandings.length === 0
        ? `<div class="empty-state">No picks match your current filter.</div>`
        : `<div class="rosters-grid">
            ${filteredStandings
              .map((r) => {
                const meta = playerMetaMap.get(r.name);
                if (r.sealed) {
                  const pCount = meta?.pickCount || 0;
                  return `
                  <article class="roster-card">
                    <div class="roster-card-head">
                      <h3 class="roster-player-name">${esc(r.name)}</h3>
                      <span class="bonus-chip">🔒 Secret</span>
                    </div>
                    <div class="sealed-vault">
                      <div class="sealed-vault-icon" aria-hidden="true">🕯️</div>
                      <div><strong>${esc(pCount)} / ${esc(s.picksPerPlayer || 20)} Souls Hidden by Password</strong></div>
                      <div class="stat-row-sub">${meta?.isComplete === false ? "Partial draft in progress · " : ""}Reveals automatically on Jan 4, ${esc(s.season)}</div>
                    </div>
                  </article>`;
                }
                return `
                <article class="roster-card">
                  <div class="roster-card-head">
                    <h3 class="roster-player-name">${esc(r.name)}</h3>
                    <span class="roster-player-stats">${
                      s.status === "open"
                        ? `${meta?.isComplete === false ? "✍️ Draft" : "✓ Complete"} (${r.scoredPicks.length}/${s.picksPerPlayer || 20})`
                        : `💀 ${r.deaths} · <strong style="color:var(--amber-bright)">${r.score} pts</strong>`
                    }</span>
                  </div>
                  <ol class="roster-list">
                    ${r.filteredPicks
                      .map(
                        (pk) => `
                      <li class="pick-row${pk.deceased ? " is-deceased" : ""}">
                        <div class="pick-row-left">
                          <span class="pick-num">${pk.deceased ? "💀" : `#${pk.pickNumber}`}</span>
                          <span class="pick-name" title="${esc(pk.displayName)}">${esc(pk.displayName)}</span>
                        </div>
                        ${
                          pk.deceased
                            ? `<span class="pick-pts-badge" title="Age ${esc(pk.ageAtDeath)} · ${esc(pk.deathDate || "")}">+${pk.totalPoints}</span>`
                            : `<span class="pick-age">${pk.age != null ? pk.age : "—"}</span>`
                        }
                      </li>`
                      )
                      .join("")}
                  </ol>
                </article>`;
              })
              .join("")}
          </div>`;
  }

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h2 class="section-title">Master Rosters (${esc(s.season)})</h2>
        <p class="section-subtitle">20 picks per player. Deceased targets are struck through with skull marker and points earned.</p>
      </div>
      <div class="segmented-radios" role="group" aria-label="Roster layout mode">
        <label><input type="radio" name="rosterViewMode" value="cards" class="visually-hidden" ${f.viewMode === "cards" ? "checked" : ""}><span>Player Cards</span></label>
        <label><input type="radio" name="rosterViewMode" value="matrix" class="visually-hidden" ${f.viewMode === "matrix" ? "checked" : ""}><span>Master Sheet</span></label>
      </div>
    </div>

    <search>
      <div class="roster-controls">
        <div class="control-group">
          <label for="filter-player">Filter by Player</label>
          <select id="filter-player" class="dp-select">
            <option value="ALL" ${f.player === "ALL" ? "selected" : ""}>All Players (${playerNames.length})</option>
            ${playerNames.map((n) => `<option value="${esc(n)}" ${f.player === n ? "selected" : ""}>${esc(n)}</option>`).join("")}
          </select>
        </div>

        <div class="control-group" style="flex:1.5">
          <label for="filter-celebrity">Search Celebrity</label>
          <input id="filter-celebrity" type="search" class="dp-input" placeholder="e.g. Clint Eastwood, Joe Biden…" value="${esc(f.query)}" autocomplete="off" spellcheck="false" />
        </div>

        <div class="control-group" style="flex:0 1 auto">
          <label>Status</label>
          <div class="segmented-radios">
            <label><input type="radio" name="rosterStatus" value="ALL" class="visually-hidden" ${f.status === "ALL" ? "checked" : ""}><span>All</span></label>
            <label><input type="radio" name="rosterStatus" value="DECEASED" class="visually-hidden" ${f.status === "DECEASED" ? "checked" : ""}><span>💀 Deceased</span></label>
            <label><input type="radio" name="rosterStatus" value="ALIVE" class="visually-hidden" ${f.status === "ALIVE" ? "checked" : ""}><span>Living</span></label>
          </div>
        </div>
      </div>
    </search>

    ${bodyMarkup}
  `;

  container.querySelector("#filter-player").addEventListener("change", (e) => {
    state.rosterFilters.player = e.target.value;
    renderRosters();
  });
  const searchEl = container.querySelector("#filter-celebrity");
  searchEl.addEventListener("input", (e) => {
    state.rosterFilters.query = e.target.value;
    const pos = e.target.selectionStart;
    renderRosters();
    const next = document.getElementById("filter-celebrity");
    if (next) {
      next.focus();
      next.setSelectionRange(pos, pos);
    }
  });
  container.querySelectorAll('input[name="rosterStatus"]').forEach((r) => {
    r.addEventListener("change", (e) => {
      state.rosterFilters.status = e.target.value;
      renderRosters();
    });
  });
  container.querySelectorAll('input[name="rosterViewMode"]').forEach((r) => {
    r.addEventListener("change", (e) => {
      state.rosterFilters.viewMode = e.target.value;
      renderRosters();
    });
  });
}

// ==================== Sentinel View ====================

function renderSentinel() {
  const container = document.getElementById("view-sentinel");
  const s = state.seasonData;
  if (!s) return;

  const allEvents = getConsolidatedSentinelEvents(s);
  const filtered = allEvents.filter((ev) => {
    if (state.sentinelFilter === "DEATH") return ev.type === "death";
    if (state.sentinelFilter === "ALERT") return ev.type === "alert";
    return true;
  });

  const lastRun = (s.sentinelRuns || [])[0];
  const runStatusText =
    s.status === "archived"
      ? `Archived ${s.season} Grim News Feed Log`
      : s.status === "in_progress"
        ? `${s.season} Season In Progress (active through Dec 31, ${s.season}) — Archive locks after Dec 31`
        : lastRun
          ? `Last Automated Cloud Scan: ${new Date(lastRun.started_at).toLocaleString()} — ${lastRun.summary}`
          : `Automated Grim News Feed scans every 6 hours via Cloudflare Cron + Wikidata + Google News RSS + Workers AI`;

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h2 class="section-title">Grim News Feed</h2>
        <p class="section-subtitle">Automated Health &amp; Death Intelligence (${esc(s.season)})</p>
      </div>
      <div class="segmented-radios" role="group" aria-label="Filter Grim News Feed events">
        <label><input type="radio" name="sentFilter" value="ALL" class="visually-hidden" ${state.sentinelFilter === "ALL" ? "checked" : ""}><span>All (${allEvents.length})</span></label>
        <label><input type="radio" name="sentFilter" value="DEATH" class="visually-hidden" ${state.sentinelFilter === "DEATH" ? "checked" : ""}><span>💀 Deaths (${allEvents.filter((e) => e.type === "death").length})</span></label>
        <label><input type="radio" name="sentFilter" value="ALERT" class="visually-hidden" ${state.sentinelFilter === "ALERT" ? "checked" : ""}><span>⚡ Alerts (${allEvents.filter((e) => e.type === "alert").length})</span></label>
      </div>
    </div>

    <div class="sentinel-status-bar">
      <span><span class="pulse-dot" style="display:inline-block;margin-right:0.5rem" aria-hidden="true"></span>${esc(runStatusText)}</span>
    </div>

    ${
      filtered.length === 0
        ? `<div class="empty-state">All quiet on the Grim News Feed for ${esc(s.season)}. Once 2027 rosters are submitted, automated 6-hour scans monitor Wikidata &amp; breaking health news continuously.</div>`
        : `<div class="timeline">
            ${filtered
              .map(
                (ev) => `
              <article class="timeline-card${ev.type === "death" ? " is-death" : ""}">
                <div class="timeline-marker" aria-hidden="true">${ev.type === "death" ? "💀" : "⚡"}</div>
                <div class="timeline-head">
                  ${ev.celebrity ? `<h3 class="timeline-title">${esc(ev.celebrity)}</h3>` : `<h3 class="timeline-title" style="color:var(--amber-bright)">Health Watch Alert</h3>`}
                  <span class="timeline-time">${esc(ev.displayTime || ev.timestamp || "")}</span>
                </div>
                <p class="timeline-msg">${esc(ev.message)}</p>
                ${
                  ev.sourceUrl
                    ? `<div class="timeline-source"><a href="${esc(ev.sourceUrl)}" target="_blank" rel="noopener noreferrer">Source: ${esc(ev.sourceTitle || ev.sourceUrl)} ↗</a></div>`
                    : ""
                }
              </article>`
              )
              .join("")}
          </div>`
    }
  `;

  container.querySelectorAll('input[name="sentFilter"]').forEach((r) => {
    r.addEventListener("change", (e) => {
      state.sentinelFilter = e.target.value;
      renderSentinel();
    });
  });
}

// ==================== Analytics View ====================

function renderAnalytics() {
  const container = document.getElementById("view-analytics");
  const s = state.seasonData;
  if (!s) return;

  if (s.picksSealed) {
    container.innerHTML = `
      <div class="section-header">
        <div>
          <h2 class="section-title">${esc(s.season)} Death Analytics</h2>
          <p class="section-subtitle">Deep dive into picking overlap, age brackets, and lone wolf targets.</p>
        </div>
      </div>
      <div class="empty-state">
        🔒 ${esc(s.season)} analytics unlock automatically once the entry deadline passes (Jan 4, ${esc(s.season)} 11:59 PM COT).<br /><br />
        <button type="button" class="btn btn-amber" id="an-view-2026">Inspect 2026 Season Analytics →</button>
      </div>
    `;
    container.querySelector("#an-view-2026")?.addEventListener("click", async () => {
      await loadSeason(2026);
      state.activeTab = "analytics";
      renderAll();
      syncUrl();
    });
    return;
  }

  const stats = computeAnalytics(s);
  if (stats.totalUnique === 0) {
    container.innerHTML = `<div class="empty-state">No drafted picks available yet for ${esc(s.season)} analytics.</div>`;
    return;
  }

  const maxBucket = Math.max(1, ...stats.ageBuckets.map((b) => b.count));
  const shownLoneWolves = state.loneWolfShowAll ? stats.loneWolves : stats.loneWolves.slice(0, 10);

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h2 class="section-title">Death Analytics (${esc(s.season)})</h2>
        <p class="section-subtitle">${stats.totalUnique} unique souls drafted across ${(s.players || []).filter((p) => !p.sealed && (p.picks || []).length > 0).length} visible roster${(s.players || []).filter((p) => !p.sealed && (p.picks || []).length > 0).length === 1 ? "" : "s"} · Average Target Age: <strong>${esc(stats.averageAge)}</strong>${s.hasSecretEntries ? " · 🔒 Password-protected secret lists excluded until Jan 4" : ""}</p>
      </div>
    </div>

    <div class="analytics-grid">
      <!-- 1. Most Wanted -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>MOST WANTED</h3>
          <span class="stat-row-sub">Top Consensus Picks</span>
        </div>
        <ul class="stat-list">
          ${stats.mostWanted
            .map(
              (t) => `
            <li class="stat-row">
              <div class="stat-row-main">
                <span class="stat-row-name">${t.deceased ? "💀 " : ""}${esc(t.name)}</span>
                <span class="stat-row-sub">${t.age != null ? `(${t.age})` : ""}</span>
              </div>
              <span class="stat-pill">${t.picks} picks</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <!-- 2. Shared Braincells -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>SHARED BRAINCELLS</h3>
          <span class="stat-row-sub">Roster Overlap</span>
        </div>
        <ul class="stat-list">
          ${stats.sharedBraincells
            .map(
              (p) => `
            <li class="stat-row">
              <span class="stat-row-name">${esc(p.pair)}</span>
              <span class="stat-pill stat-pill-amber">${p.matches} shared</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <!-- 3. Lone Wolf Picks -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>LONE WOLF PICKS (${stats.loneWolves.length})</h3>
          <button type="button" class="btn btn-secondary btn-sm" id="toggle-lone-wolves">
            ${state.loneWolfShowAll ? "Show Top 10" : `Show All (${stats.loneWolves.length})`}
          </button>
        </div>
        <ul class="stat-list">
          ${shownLoneWolves
            .map(
              (t) => `
            <li class="stat-row">
              <div class="stat-row-main">
                <span class="stat-row-name">${t.deceased ? "💀 " : ""}${esc(t.name)}</span>
                <span class="stat-row-sub">${t.age != null ? `(${t.age})` : ""}</span>
              </div>
              <span class="stat-row-sub">${esc(t.hunters[0])}</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <!-- 4. Century Club (90+) -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>THE CENTURY CLUB (90+)</h3>
          <span class="stat-row-sub">Elder Statesmen</span>
        </div>
        <ul class="stat-list">
          ${stats.centuryClub
            .map(
              (t) => `
            <li class="stat-row">
              <div class="stat-row-main">
                <span class="stat-row-name">${t.deceased ? "💀 " : ""}${esc(t.name)}</span>
                <span class="stat-row-sub">${t.picks} pick${t.picks === 1 ? "" : "s"}</span>
              </div>
              <span class="stat-pill stat-pill-amber">Age ${t.age}</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <!-- 5. Youth Gone Wild (<50) -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>YOUTH GONE WILD (&lt;50)</h3>
          <span class="stat-row-sub">High-Point Longshots</span>
        </div>
        <ul class="stat-list">
          ${stats.youthGoneWild
            .map(
              (t) => `
            <li class="stat-row">
              <div class="stat-row-main">
                <span class="stat-row-name">${t.deceased ? "💀 " : ""}${esc(t.name)}</span>
                <span class="stat-row-sub">${t.picks} pick${t.picks === 1 ? "" : "s"}</span>
              </div>
              <span class="stat-pill">Age ${t.age}</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <!-- 6. Age Distribution -->
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>AGE DISTRIBUTION</h3>
          <span class="stat-row-sub">Unique Drafted Targets</span>
        </div>
        <div class="age-chart" role="img" aria-label="Age distribution bar chart">
          ${stats.ageBuckets
            .map((b) => {
              const pct = Math.max(6, Math.round((b.count / maxBucket) * 100));
              return `
                <div class="age-bar-col">
                  <span class="age-bar-val">${b.count}</span>
                  <div class="age-bar" style="height:${pct}%"></div>
                  <span class="age-bar-label">${esc(b.range)}</span>
                </div>`;
            })
            .join("")}
        </div>
        <div class="age-avg-footer">Average Age: <strong>${esc(stats.averageAge)}</strong></div>
      </article>
    </div>
  `;

  container.querySelector("#toggle-lone-wolves")?.addEventListener("click", () => {
    state.loneWolfShowAll = !state.loneWolfShowAll;
    renderAnalytics();
  });
}

// ==================== Rules View ====================

function renderRules() {
  const container = document.getElementById("view-rules");
  const s = state.seasonData;
  const r = s?.rules;
  if (!r) return;

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h2 class="section-title">Official Rules — The ${esc(s.season)} Reaper Protocols</h2>
        <p class="section-subtitle">${esc(r.objective)}</p>
      </div>
    </div>

    <div class="card card-crimson">
      <div style="font-family:var(--font-mono);font-size:0.75rem;letter-spacing:0.12em;color:#fca5a5">SCORING FORMULA</div>
      <div class="formula-box">${esc(r.formula)}</div>

      <ul class="protocol-list">
        <li><strong>Eligible Deaths:</strong> Must occur from <strong>${esc(r.eligibleWindow)}</strong>.</li>
        <li><strong>Deadlines:</strong> ${esc(r.deadline)}</li>
        ${r.preSeasonDeath ? `<li><strong>Pre-Season Deaths:</strong> ${esc(r.preSeasonDeath)}</li>` : ""}
        <li><strong>Reporting &amp; Grim News Feed:</strong> ${esc(r.reporting)}</li>
        <li><strong>The Golden Rule:</strong> <span style="color:#fca5a5;font-weight:700">${esc(r.goldenRule)}</span></li>
      </ul>
    </div>

    <h3 style="font-family:var(--font-display);margin:1.75rem 0 0.5rem;color:var(--amber-bright);letter-spacing:0.06em">Bonus Schedule</h3>
    <div class="bonus-grid">
      ${(r.bonuses || [])
        .map(
          (b) => `
        <article class="bonus-card bonus-${esc(b.color || "slate")}">
          <div class="bonus-card-head">
            <span class="bonus-card-title">${esc(b.name)}</span>
            <span class="bonus-card-pts">+${esc(b.points)}</span>
          </div>
          <p>${esc(b.description)}</p>
        </article>`
        )
        .join("")}
    </div>
  `;
}

// ==================== All-Time / Hall of Fame View ====================

async function renderAllTime() {
  const container = document.getElementById("view-alltime");
  container.innerHTML = `<div class="loading-state">Compiling multi-year Hall of Fame records…</div>`;
  await ensureAllSeasonsLoaded();

  const seasons = (state.seasonsIndex?.seasons || [])
    .map((meta) => state.allSeasonsCache.get(meta.year))
    .filter((d) => d && !d.picksSealed && (d.players || []).length > 0);

  const careerMap = new Map();
  const champRows = [];
  const globalPickFreq = new Map();
  const topHits = [];

  for (const s of seasons) {
    const standings = computeStandings(s);
    const summary = computeSeasonSummary(s, standings);
    if (standings.length > 0) {
      const topRows = standings.filter((r) => r.rank === 1);
      const runnerUpRow = standings.find((r) => r.rank > 1);
      champRows.push({
        year: s.season,
        status: s.status,
        isFinalized: summary.isFinalized,
        isTie: topRows.length > 1,
        winner: topRows.map((r) => r.name).join(" & "),
        score: topRows[0].score,
        deaths: topRows[0].deaths,
        runnerUp: runnerUpRow ? `${runnerUpRow.name} (${runnerUpRow.score})` : "—",
      });
    }

    for (const r of standings) {
      if (!careerMap.has(r.name)) {
        careerMap.set(r.name, { name: r.name, seasons: 0, deaths: 0, points: 0, bestSeason: 0, titles: 0 });
      }
      const c = careerMap.get(r.name);
      c.seasons += 1;
      c.deaths += r.deaths;
      c.points += r.score;
      if (r.score > c.bestSeason) c.bestSeason = r.score;
      if (summary.isFinalized && r.rank === 1 && r.score > 0) c.titles += 1;

      for (const pk of r.scoredPicks) {
        globalPickFreq.set(pk.canonicalName, (globalPickFreq.get(pk.canonicalName) || 0) + 1);
        if (pk.deceased) {
          topHits.push({ year: s.season, celebrity: pk.canonicalName, age: pk.ageAtDeath, points: pk.basePoints, player: r.name });
        }
      }
    }
  }

  const career = Array.from(careerMap.values()).sort((a, b) => b.points - a.points || b.deaths - a.deaths || a.name.localeCompare(b.name));
  const mostDrafted = Array.from(globalPickFreq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8);

  // Dedupe top single-pick hits by year + celebrity
  const uniqueHits = [];
  const seenHit = new Set();
  for (const h of topHits.sort((a, b) => b.points - a.points)) {
    const k = `${h.year}:${h.celebrity}`;
    if (!seenHit.has(k)) {
      seenHit.add(k);
      uniqueHits.push(h);
    }
  }

  container.innerHTML = `
    <div class="section-header">
      <div>
        <h2 class="section-title">All-Time Hall of Fame</h2>
        <p class="section-subtitle">Cumulative multi-year standings across ${seasons.length} completed/active season${seasons.length === 1 ? "" : "s"}.</p>
      </div>
    </div>

    <div class="podium-grid">
      ${champRows
        .map(
          (ch) => `
        <article class="podium-card podium-1" style="cursor:default">
          <div class="podium-top">
            <span class="podium-rank">${
              ch.isFinalized
                ? `🏆 ${esc(ch.year)} ${ch.isTie ? "Co-Champions" : "Official Champion"}`
                : `👑 ${esc(ch.year)} Current Leader`
            }</span>
            <span class="podium-deaths">💀 ${ch.deaths}</span>
          </div>
          <div class="podium-name">${esc(ch.winner)}</div>
          <div class="podium-score-row">
            <span class="podium-score">${ch.score}</span>
            <span class="podium-pts-label">PTS</span>
          </div>
          <div class="stat-row-sub">Runner-up: ${esc(ch.runnerUp)}${ch.isFinalized ? " · Final (incl. bonuses)" : " · In progress"}</div>
        </article>`
        )
        .join("")}
    </div>

    <div class="table-wrapper" tabindex="0" role="region" aria-labelledby="career-caption" style="margin-bottom:1.5rem">
      <table class="data-table">
        <caption id="career-caption">All-Time Career Standings</caption>
        <thead>
          <tr>
            <th>#</th>
            <th>Player</th>
            <th style="text-align:right">Seasons</th>
            <th style="text-align:right">Total Deaths</th>
            <th style="text-align:right">Best Season</th>
            <th style="text-align:right">Career Points</th>
          </tr>
        </thead>
        <tbody>
          ${career
            .map(
              (c, idx) => `
            <tr>
              <td><span class="rank-badge ${idx < 3 ? `rank-${idx + 1}` : ""}">${idx + 1}</span></td>
              <td><strong>${esc(c.name)}</strong> ${c.titles > 0 ? `<span class="bonus-chip">👑 ${c.titles}</span>` : ""}</td>
              <td class="num-cell">${c.seasons}</td>
              <td class="num-cell">💀 ${c.deaths}</td>
              <td class="num-cell">${c.bestSeason}</td>
              <td class="score-cell">${c.points}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>

    <div class="analytics-grid">
      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>MOST DRAFTED ALL-TIME</h3>
          <span class="stat-row-sub">Cross-Season Appearances</span>
        </div>
        <ul class="stat-list">
          ${mostDrafted
            .map(
              ([name, count]) => `
            <li class="stat-row">
              <span class="stat-row-name">${esc(name)}</span>
              <span class="stat-pill">${count} total picks</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>

      <article class="analytics-card">
        <div class="analytics-card-head">
          <h3>BIGGEST SINGLE-PICK SCORES</h3>
          <span class="stat-row-sub">Base Points (100 - Age)</span>
        </div>
        <ul class="stat-list">
          ${uniqueHits
            .slice(0, 8)
            .map(
              (h) => `
            <li class="stat-row">
              <div class="stat-row-main">
                <span class="stat-row-name">💀 ${esc(h.celebrity)}</span>
                <span class="stat-row-sub">(${esc(h.year)}, Age ${esc(h.age)})</span>
              </div>
              <span class="stat-pill stat-pill-amber">+${h.points} pts</span>
            </li>`
            )
            .join("")}
        </ul>
      </article>
    </div>
  `;
}

// ==================== 2027 Entry Portal ====================

function loadDraftFromStorage(year) {
  try {
    const raw = localStorage.getItem(DRAFT_STORAGE_KEY + year);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.picks)) {
        state.draft = {
          playerName: parsed.playerName || "",
          picks: parsed.isSecret ? [] : parsed.picks.slice(0, 20),
          loadedFromCloud: false,
          isComplete: Boolean(parsed.isComplete),
          isSecret: false,
          password: "",
        };
        return;
      }
    }
  } catch {
    // ignore storage errors
  }
  state.draft = { playerName: "", picks: [], loadedFromCloud: false, isComplete: false, isSecret: false, password: "" };
}

function saveDraftToStorage(year) {
  try {
    // Never persist password-protected picks in localStorage so returning users must enter their password
    if (state.draft.isSecret || state.draft.password) {
      localStorage.removeItem(DRAFT_STORAGE_KEY + year);
      return;
    }
    const { password: _omit, loadedFromCloud: _omitLoaded, ...safeDraft } = state.draft;
    localStorage.setItem(DRAFT_STORAGE_KEY + year, JSON.stringify(safeDraft));
  } catch {
    // ignore
  }
}

function syncDraftInputsFromDom() {
  const nameEl = document.getElementById("entry-player-name");
  const pwEl = document.getElementById("entry-optional-password");
  if (nameEl && !nameEl.readOnly) state.draft.playerName = nameEl.value;
  if (pwEl && !pwEl.readOnly) state.draft.password = pwEl.value;
}

function renderAutoSaveStatusEl() {
  const el = document.getElementById("autosave-status");
  if (!el) return;
  const s = state.seasonData;
  const required = s?.picksPerPlayer || 20;
  const count = state.draft.picks.length;
  const as = state.autoSave;

  if (as.status === "saving") {
    el.innerHTML = `<div class="success-banner" style="margin:0;background:rgba(245,158,11,0.12);border-color:rgba(251,191,36,0.45);color:#fef3c7">☁️ Saving…</div>`;
    return;
  }
  if (as.status === "error") {
    el.innerHTML = `<div class="error-banner" style="margin:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0.5rem">
      <span>${esc(as.message || "Could not save changes.")}</span>
      <button type="button" class="btn btn-secondary btn-sm" id="retry-autosave-btn">Retry Save</button>
    </div>`;
    el.querySelector("#retry-autosave-btn")?.addEventListener("click", () => {
      triggerAutoSave(state.currentYear);
    });
    return;
  }
  if (as.status === "needs-name") {
    el.innerHTML = `<div class="success-banner" style="margin:0;background:rgba(245,158,11,0.12);border-color:rgba(251,191,36,0.45);color:#fef3c7">⚠️ Enter your <strong>Player Name</strong> on the left to save your ${count} pick${count === 1 ? "" : "s"}.</div>`;
    return;
  }
  if (as.status === "saved" || (state.draft.loadedFromCloud && count > 0)) {
    const isFull = count >= required;
    el.innerHTML = `<div class="success-banner" style="margin:0">
      ✓ ${
        isFull
          ? `<strong>Complete ${required}/${required} roster saved</strong>`
          : `<strong>Saved (${count} / ${required} picks)</strong>`
      } · ${state.draft.isSecret ? "🔒 Secret until Jan 4" : "👁️ Visible on Rosters"}
    </div>`;
    return;
  }
  el.innerHTML = "";
}

function scheduleAutoSave(season, delayMs = 650) {
  if (state.autoSave.timer) clearTimeout(state.autoSave.timer);
  state.autoSave.timer = setTimeout(() => {
    state.autoSave.timer = null;
    triggerAutoSave(season);
  }, delayMs);
}

async function refreshSeasonDataSilently(season) {
  try {
    const data = await fetchJsonWithFallback(`/api/season/${season}`, `/data/${season}.json`);
    if (state.currentYear === season) {
      state.seasonData = data;
      state.allSeasonsCache.set(season, data);
      renderMarquee();
      renderLeaderboard();
      renderRosters();
      renderAnalytics();
    }
  } catch {
    // Non-fatal background refresh
  }
}

async function triggerAutoSave(season, { clearPassword = false } = {}) {
  if (state.autoSave.timer) {
    clearTimeout(state.autoSave.timer);
    state.autoSave.timer = null;
  }
  syncDraftInputsFromDom();

  const s = state.seasonData;
  if (!s || s.entriesLocked || s.status !== "open") return;

  const playerName = (state.draft.playerName || "").trim();
  const optPassword = (state.draft.password || "").trim();
  const picks = state.draft.picks || [];
  const required = s.picksPerPlayer || 20;

  if (picks.length < 1) {
    state.autoSave.status = "idle";
    state.autoSave.message = "";
    renderAutoSaveStatusEl();
    return;
  }
  if (playerName.length < 2) {
    state.autoSave.status = "needs-name";
    state.autoSave.message = "";
    renderAutoSaveStatusEl();
    return;
  }
  if (!clearPassword && optPassword.length > 0 && optPassword.length < 3) {
    state.autoSave.status = "error";
    state.autoSave.message = "Optional password must be at least 3 characters (or leave it blank).";
    renderAutoSaveStatusEl();
    return;
  }

  // Prevent accidentally overwriting another team's list when starting a brand-new entry
  if (!state.draft.loadedFromCloud) {
    const existing = (s.players || []).find(
      (p) => p.name.trim().toLowerCase() === playerName.toLowerCase()
    );
    if (existing) {
      state.autoSave.status = "error";
      state.autoSave.message = `A saved list for "${existing.name}" already exists — select "${existing.name}" in the dropdown above to edit it, or use a different team name.`;
      renderAutoSaveStatusEl();
      return;
    }
  }

  if (state.autoSave.inFlight) {
    state.autoSave.queued = true;
    return;
  }

  state.autoSave.inFlight = true;
  state.autoSave.status = "saving";
  state.autoSave.message = "";
  renderAutoSaveStatusEl();

  const wasLoaded = Boolean(state.draft.loadedFromCloud);
  const wasSecret = Boolean(state.draft.isSecret);
  const wasComplete = Boolean(state.draft.isComplete);
  const websiteTrap = document.getElementById("entry-website")?.value || "";

  try {
    const res = await fetch("/api/entries/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        season,
        playerName,
        password: optPassword || undefined,
        clearPassword: clearPassword || undefined,
        createOnly: !wasLoaded,
        website: websiteTrap,
        picks,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      state.autoSave.status = "error";
      state.autoSave.message = data.error || "Could not auto-save progress.";
      renderAutoSaveStatusEl();
      showToast(state.autoSave.message, true);
      return;
    }

    const nextIsSecret = Boolean(data.isSecret);
    const nextIsComplete = Boolean(data.isComplete);
    state.draft.playerName = data.playerName || playerName;
    state.draft.loadedFromCloud = true;
    state.draft.isComplete = nextIsComplete;
    state.draft.isSecret = nextIsSecret;
    if (clearPassword && !nextIsSecret) {
      state.draft.password = "";
    }
    state.draftsBySeason.set(season, { ...state.draft, picks: [...state.draft.picks] });
    saveDraftToStorage(season);

    state.autoSave.status = "saved";
    state.autoSave.message = "";

    await refreshSeasonDataSilently(season);

    // Re-render Entry Portal if cloud-loaded or privacy state changed (e.g. newly created or newly password-hidden),
    // otherwise update live status in place so celebrity search results & focus stay untouched!
    if (!wasLoaded || wasSecret !== nextIsSecret || clearPassword) {
      renderEntryPortal();
    } else {
      renderAutoSaveStatusEl();
      const entriesChipWrap = document.getElementById("entry-so-far-chips");
      if (entriesChipWrap && state.seasonData) {
        const players = state.seasonData.players || [];
        entriesChipWrap.innerHTML = players
          .map((p) => {
            const lockIcon = p.sealed ? "🔒" : "👁️";
            return p.isComplete === false
              ? `<span class="stat-pill stat-pill-amber">${lockIcon} ${esc(p.name)} (${esc(p.pickCount || 0)}/${required})</span>`
              : `<span class="bonus-chip">${lockIcon} ${esc(p.name)} (${esc(p.pickCount || required)}/${required})</span>`;
          })
          .join("");
      }
    }

    if (!wasComplete && nextIsComplete) {
      showToast(`🎉 Complete ${required}/${required} roster saved automatically for ${state.draft.playerName}!`);
    } else if (!wasSecret && nextIsSecret) {
      showToast(`🔒 Password saved — ${state.draft.playerName}'s list is now hidden on Rosters until Jan 4!`);
    } else if (clearPassword && !nextIsSecret) {
      showToast(`👁️ Password removed — ${state.draft.playerName}'s list is now public on Rosters.`);
    }
  } catch {
    state.autoSave.status = "error";
    state.autoSave.message = "Network error while auto-saving.";
    renderAutoSaveStatusEl();
  } finally {
    state.autoSave.inFlight = false;
    if (state.autoSave.queued) {
      state.autoSave.queued = false;
      triggerAutoSave(season);
    }
  }
}

async function resumeSavedDraft({ season, playerName = "", password = "" }) {
  const res = await fetch("/api/entries/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      season,
      playerName: playerName || undefined,
      password: password || undefined,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error || "Could not load saved list.");
    err.passwordRequired = Boolean(data.passwordRequired);
    throw err;
  }
  state.draft = {
    playerName: data.playerName || "",
    picks: Array.isArray(data.picks) ? data.picks : [],
    loadedFromCloud: true,
    isComplete: Boolean(data.isComplete),
    isSecret: Boolean(data.isSecret),
    password: password || "",
  };
  state.draftsBySeason.set(season, { ...state.draft, picks: [...state.draft.picks] });
  state.autoSave.status = "saved";
  state.autoSave.message = "";
  saveDraftToStorage(season);
  return data;
}

function updateCountdownDisplay(deadlineIso) {
  const el = document.getElementById("entry-countdown-val");
  if (!el) return;
  const diff = Date.parse(deadlineIso) - Date.now();
  if (diff <= 0) {
    el.textContent = "ENTRIES LOCKED";
    return;
  }
  const d = Math.floor(diff / 86400000);
  const h = Math.floor((diff % 86400000) / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  const s = Math.floor((diff % 60000) / 1000);
  el.textContent = `${d}d ${String(h).padStart(2, "0")}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

function renderEntryPortal() {
  const container = document.getElementById("view-entry");
  const s = state.seasonData;
  if (!s) return;

  if (state.countdownTimer) clearInterval(state.countdownTimer);

  if (s.entriesLocked || s.status !== "open") {
    container.innerHTML = `<div class="empty-state">Entries for ${esc(s.season)} are now locked. Check the Leaderboard &amp; Rosters tabs!</div>`;
    return;
  }

  const required = s.picksPerPlayer || 20;
  const count = state.draft.picks.length;
  const pct = Math.min(100, Math.round((count / required) * 100));
  const players = s.players || [];
  const completeCount = players.filter((p) => p.isComplete !== false).length;
  const draftCount = players.length - completeCount;
  const submittedNames = players.map((p) => p.name);
  const suggestions = (s.returningPlayers || []).filter((n) => !submittedNames.some((sn) => sn.toLowerCase() === n.toLowerCase()));
  const loadedFromCloud = Boolean(state.draft.loadedFromCloud && state.draft.playerName);

  container.innerHTML = `
    <div class="card card-crimson entry-hero">
      <div>
        <div class="entry-eyebrow">OFFICIAL DRAFT SUBMISSION</div>
        <h2 class="section-title entry-hero-title">Populate Your ${esc(s.season)} Death Pool Picks</h2>
        <p class="section-subtitle entry-hero-subtitle">
          Draft <strong>${required} living celebrities</strong> using live Wikidata age &amp; eligibility verification.
          Entries close and all rosters lock on <strong>Jan 4, ${esc(s.season)} at 11:59 PM COT</strong>.
        </p>
        <div class="entry-callout">
          <strong>Start now, finish later:</strong> You don't need all ${required} picks today! You can save a <strong>partial list (1–${required - 1} picks)</strong> at any time and come back later—just select your team name below to add or swap picks until rosters lock on Jan 4. Want to keep your picks hidden from others until Jan 4? Just add an <strong>optional password</strong> below.
        </div>
      </div>
      <div class="countdown-box">
        <div class="countdown-label">Lock Countdown (COT)</div>
        <div class="countdown-value" id="entry-countdown-val">--</div>
        <div class="countdown-sub">${completeCount} complete${draftCount > 0 ? ` · ${draftCount} in progress` : ""}</div>
      </div>
    </div>

    <!-- Resume Saved List Bar / Active Cloud Draft Banner -->
    <div class="card entry-resume-card">
      ${
        loadedFromCloud
          ? `<div class="entry-cloud-bar">
               <div>
                 <span class="archive-pill entry-cloud-pill">☁️ AUTO-SAVING TO CLOUD</span>
                 <span class="entry-cloud-meta">
                   <strong>${esc(state.draft.playerName)}</strong>
                   · ${state.draft.isSecret ? "🔒 Secret until Jan 4" : "👁️ Public"}
                 </span>
               </div>
               <div class="entry-cloud-actions">
                 <button type="button" class="btn btn-secondary btn-sm" id="unlink-draft-btn">Switch Team / Start New</button>
               </div>
             </div>`
          : `<form id="resume-draft-form" class="entry-resume-form">
               <div class="entry-resume-select-wrap">
                 <label for="resume-player-select" class="entry-resume-label">
                   Returning? Select your team name to continue a saved list or edit picks
                 </label>
                 <select id="resume-player-select" class="dp-select">
                   <option value="">${players.length > 0 ? "Select your team / player name…" : "No saved teams yet — start a new list below"}</option>
                   ${players
                     .map(
                       (p) =>
                         `<option value="${esc(p.name)}" data-secret="${p.sealed ? "1" : "0"}">${p.sealed ? "🔒 " : ""}${esc(p.name)} — ${esc(p.pickCount || 0)}/${required} picks${p.sealed ? " (Password Required)" : ""}</option>`
                     )
                     .join("")}
                 </select>
               </div>
               <div id="resume-pw-wrap" class="entry-resume-pw-wrap" hidden>
                 <label for="resume-pw-input" class="entry-resume-label">Optional Password (Required)</label>
                 <input id="resume-pw-input" type="password" class="dp-input" placeholder="Enter your list password" autocomplete="off" />
               </div>
               <button type="submit" class="btn btn-amber" id="resume-draft-btn"${players.length === 0 ? " disabled" : ""}>Load List</button>
             </form>
             <div id="resume-error-box"></div>`
      }
    </div>

    <div class="entry-layout">
      <!-- Left: Team Identity & Privacy + Wikidata Celebrity Search -->
      <div class="card entry-form-card">
        <!-- Honeypot field hidden from assistive tech -->
        <div class="visually-hidden" aria-hidden="true">
          <label for="entry-website">Website</label>
          <input type="text" id="entry-website" name="website" tabindex="-1" autocomplete="off" />
        </div>

        <fieldset class="entry-identity-well">
          <legend class="entry-well-legend">Team Identity &amp; Privacy</legend>

          <div class="control-group entry-field-gap">
            <label for="entry-player-name">Player Name <span class="entry-required-mark" aria-hidden="true">*</span></label>
            <input
              id="entry-player-name"
              name="playerName"
              type="text"
              class="dp-input"
              list="returning-players-list"
              placeholder="e.g. Bill, Aidan, James &amp; Margaret…"
              value="${esc(state.draft.playerName)}"
              maxlength="60"
              required
              autocomplete="name"
              ${loadedFromCloud ? "readonly" : ""}
            />
            ${loadedFromCloud ? `<span class="form-hint">Editing <strong>${esc(state.draft.playerName)}</strong>'s list (use <em>Switch Team / Start New</em> above to switch).</span>` : ""}
            <datalist id="returning-players-list">
              ${suggestions.map((n) => `<option value="${esc(n)}"></option>`).join("")}
            </datalist>
          </div>

          <div class="control-group">
            <label for="entry-optional-password">
              Optional Password <span class="entry-label-optional">(optional — hide list until Jan 4)</span>
            </label>
            <div class="entry-input-row">
              <input
                id="entry-optional-password"
                name="optionalPassword"
                type="password"
                class="dp-input"
                placeholder="${state.draft.isSecret ? "Protected with your password" : "Leave blank to skip password"}"
                value="${esc(state.draft.password || "")}"
                maxlength="80"
                autocomplete="new-password"
                aria-describedby="entry-pw-help"
                ${state.draft.isSecret ? "readonly" : ""}
              />
              <button type="button" class="btn btn-secondary" id="toggle-entry-pw" aria-pressed="false" aria-label="Show optional password">Show</button>
            </div>
            <div id="entry-pw-status" class="entry-pw-status"></div>
            <span id="entry-pw-help" class="form-hint">
              <strong>Optional:</strong> Only needed if you want to keep your list secret from other players until rosters lock on <strong>Jan 4, ${esc(s.season)}</strong>. Leave blank if you don't mind others seeing your picks (and want to come back later without a password). This password will not be needed during the active season; it is only used to hide entries during pre-season roster population.
            </span>
          </div>
        </fieldset>

        <search class="celeb-search-panel" aria-labelledby="celeb-lookup-label">
          <form id="entry-search-form" novalidate>
            <div class="celeb-search-head">
              <label id="celeb-lookup-label" for="celeb-lookup-input">🔍 Search &amp; Add Celebrity</label>
              <span class="celeb-search-badge">Wikidata Verified</span>
            </div>
            <div class="celeb-search-input-row">
              <input
                id="celeb-lookup-input"
                name="q"
                type="search"
                class="dp-input"
                placeholder="Type any name or last name (e.g. Giuliani, Van Dyke, Mel Brooks)…"
                autocomplete="off"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                enterkeyhint="search"
                aria-describedby="celeb-lookup-help"
              />
              <button type="submit" class="btn btn-primary" id="celeb-lookup-btn">Search</button>
            </div>
            <span id="celeb-lookup-help" class="form-hint entry-search-hint">
              Start typing to search Wikidata — verifies birth date, age for ${esc(s.season)}, and flags anyone already deceased.
            </span>
          </form>

          <div id="lookup-status" class="form-hint entry-lookup-status" aria-live="polite"></div>
          <div id="lookup-results" class="lookup-results"></div>
        </search>

        <div class="manual-fallback-bar">
          <span>Not listed on Wikidata after searching above?</span>
          <button type="button" class="manual-fallback-trigger" id="open-manual-entry-btn">
            Add unverified pick manually…
          </button>
        </div>

        ${
          players.length > 0
            ? `<div class="entry-so-far">
                 <div class="entry-so-far-label">${esc(s.season)} ENTRIES SO FAR:</div>
                 <div class="bonus-chip-row" id="entry-so-far-chips">${players
                   .map((p) => {
                     const lockIcon = p.sealed ? "🔒" : "👁️";
                     return p.isComplete === false
                       ? `<span class="stat-pill stat-pill-amber">${lockIcon} ${esc(p.name)} (${esc(p.pickCount || 0)}/${required})</span>`
                       : `<span class="bonus-chip">${lockIcon} ${esc(p.name)} (${esc(p.pickCount || required)}/${required})</span>`;
                   })
                   .join("")}</div>
               </div>`
            : ""
        }
      </div>

      <!-- Right: 20-Slot Roster Builder -->
      <div class="card entry-roster-card">
        <div class="entry-roster-head">
          <h3 class="entry-roster-title">
            Your ${esc(s.season)} Roster (${count} / ${required})
          </h3>
          ${
            count > 0
              ? `<button type="button" class="btn btn-secondary btn-sm" id="clear-draft-btn">Clear</button>`
              : ""
          }
        </div>
        <div class="progress-bar-wrap" role="progressbar" aria-valuenow="${count}" aria-valuemin="0" aria-valuemax="${required}">
          <div class="progress-bar-fill" style="width:${pct}%"></div>
        </div>

        <div id="autosave-status" aria-live="polite" class="entry-autosave-wrap"></div>

        <ol class="draft-slots" id="draft-slots-list">
          ${Array.from({ length: required }, (_, i) => {
            const pk = state.draft.picks[i];
            if (!pk) {
              return `<li class="draft-slot draft-slot-empty"><span>#${i + 1} — Empty slot</span></li>`;
            }
            return `
              <li class="draft-slot">
                <div class="pick-row-left">
                  <span class="pick-num">#${i + 1}</span>
                  <span class="pick-name">${esc(pk.displayName)}</span>
                  <span class="pick-age">${pk.ageAtStart != null ? `Age ${pk.ageAtStart}` : ""}${pk.wikidataId ? " ✓" : ""}</span>
                </div>
                <button type="button" class="btn btn-secondary btn-sm" data-remove-pick="${i}" aria-label="Remove ${esc(pk.displayName)}">✕</button>
              </li>`;
          }).join("")}
        </ol>

        <div class="entry-roster-footer">
          <span class="form-hint">Once you reach ${required} picks, your roster is marked complete — <strong>but it is not locked yet.</strong> You can still come back anytime until <strong>Jan 4, ${esc(s.season)} at 11:59 PM COT</strong> to swap or edit picks.</span>
        </div>
      </div>
    </div>
  `;

  updateCountdownDisplay(s.entryDeadline);
  state.countdownTimer = setInterval(() => updateCountdownDisplay(s.entryDeadline), 1000);
  renderAutoSaveStatusEl();

  // Wire Optional Password show/hide, live privacy status, and auto-save on password entry
  const entryPwInput = container.querySelector("#entry-optional-password");
  const entryPwToggle = container.querySelector("#toggle-entry-pw");
  const entryPwStatus = container.querySelector("#entry-pw-status");

  function refreshPrivacyStatus() {
    const pwVal = (entryPwInput.value || "").trim();
    if (!entryPwInput.readOnly) {
      state.draft.password = entryPwInput.value;
    }
    if (!entryPwStatus) return;
    entryPwStatus.classList.remove("is-secret", "is-pending", "is-error");
    if (state.draft.isSecret) {
      entryPwStatus.classList.add("is-secret");
      entryPwStatus.innerHTML = `<span>🔒 <strong>Hidden on Rosters</strong> — password-protected until Jan 4, ${esc(s.season)}.</span> <button type="button" class="btn btn-secondary btn-sm entry-clear-pw-btn" id="clear-pw-btn">Remove Password</button>`;
      entryPwStatus.querySelector("#clear-pw-btn")?.addEventListener("click", () => {
        triggerAutoSave(s.season, { clearPassword: true });
      });
    } else if (pwVal.length >= 3) {
      entryPwStatus.classList.add("is-pending");
      entryPwStatus.innerHTML = `<span>🔒 Password set — ${count > 0 ? "saving &amp; hiding your list automatically…" : "your list will be hidden automatically as soon as you add your first pick."}</span>`;
    } else if (pwVal.length > 0) {
      entryPwStatus.classList.add("is-error");
      entryPwStatus.innerHTML = `<span>⚠️ Password must be at least 3 characters (or leave blank).</span>`;
    } else {
      entryPwStatus.innerHTML = `<span>👁️ No password set — picks will be visible on Rosters. Enter a password above to automatically hide them until Jan 4.</span>`;
    }
  }

  refreshPrivacyStatus();
  if (!state.draft.isSecret) {
    entryPwInput.addEventListener("input", () => {
      refreshPrivacyStatus();
      saveDraftToStorage(s.season);
      const pwVal = (entryPwInput.value || "").trim();
      if (pwVal.length >= 3 && state.draft.picks.length > 0) {
        scheduleAutoSave(s.season, 700);
      }
    });
    entryPwInput.addEventListener("change", () => {
      refreshPrivacyStatus();
      saveDraftToStorage(s.season);
      const pwVal = (entryPwInput.value || "").trim();
      if (pwVal.length >= 3 && state.draft.picks.length > 0) {
        triggerAutoSave(s.season);
      }
    });
    entryPwInput.addEventListener("blur", () => {
      const pwVal = (entryPwInput.value || "").trim();
      if (pwVal.length >= 3 && state.draft.picks.length > 0 && !state.draft.isSecret) {
        triggerAutoSave(s.season);
      }
    });
  }
  entryPwToggle.addEventListener("click", () => {
    const showing = entryPwInput.type === "text";
    entryPwInput.type = showing ? "password" : "text";
    entryPwToggle.setAttribute("aria-pressed", String(!showing));
    entryPwToggle.textContent = showing ? "Show" : "Hide";
  });

  // Wire Resume Saved List bar or active cloud draft controls
  if (loadedFromCloud) {
    container.querySelector("#unlink-draft-btn")?.addEventListener("click", () => {
      if (state.autoSave.timer) {
        clearTimeout(state.autoSave.timer);
        state.autoSave.timer = null;
      }
      state.draft = { playerName: "", picks: [], loadedFromCloud: false, isComplete: false, isSecret: false, password: "" };
      state.autoSave = { status: "idle", message: "", inFlight: false, queued: false, timer: null };
      state.draftsBySeason.delete(s.season);
      localStorage.removeItem(DRAFT_STORAGE_KEY + s.season);
      renderEntryPortal();
      showToast("Switched out of team. Select any team name or start a new team below.");
    });
  } else {
    const sel = container.querySelector("#resume-player-select");
    const pwWrap = container.querySelector("#resume-pw-wrap");
    const pwResInput = container.querySelector("#resume-pw-input");
    const errOut = container.querySelector("#resume-error-box");
    const btn = container.querySelector("#resume-draft-btn");

    async function doLoadTeam(selectedPlayer, pwVal) {
      if (!selectedPlayer) {
        errOut.innerHTML = `<div class="error-banner">Select your team / player name first.</div>`;
        return;
      }
      errOut.innerHTML = "";
      btn.disabled = true;
      btn.textContent = "Loading…";
      try {
        const loaded = await resumeSavedDraft({
          season: s.season,
          playerName: selectedPlayer,
          password: pwVal,
        });
        showToast(`Loaded ${loaded.playerName}'s list (${loaded.picks.length}/${required} picks)!`);
        renderEntryPortal();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = "Load List";
        if (err.passwordRequired) {
          pwWrap.hidden = false;
          pwResInput.focus();
        }
        errOut.innerHTML = `<div class="error-banner">${esc(err.message)}</div>`;
      }
    }

    sel?.addEventListener("change", () => {
      const opt = sel.selectedOptions[0];
      const selectedPlayer = (sel.value || "").trim();
      const needsPw = opt?.dataset?.secret === "1";
      errOut.innerHTML = "";
      pwWrap.hidden = !needsPw;
      if (needsPw) {
        pwResInput.value = "";
        pwResInput.focus();
      } else if (selectedPlayer) {
        // Public team with no password: bring up their single list immediately
        doLoadTeam(selectedPlayer, "");
      }
    });

    container.querySelector("#resume-draft-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      await doLoadTeam((sel?.value || "").trim(), (pwResInput?.value || "").trim());
    });
  }

  // Wire player name persistence + auto-save once a new team has picks
  const nameInput = container.querySelector("#entry-player-name");
  if (!loadedFromCloud) {
    nameInput.addEventListener("input", (e) => {
      state.draft.playerName = e.target.value;
      saveDraftToStorage(s.season);
      if (state.draft.picks.length > 0 && e.target.value.trim().length >= 2) {
        scheduleAutoSave(s.season, 750);
      }
    });
    nameInput.addEventListener("blur", () => {
      if (state.draft.picks.length > 0 && nameInput.value.trim().length >= 2) {
        triggerAutoSave(s.season);
      }
    });
  }

  // Wire Wikidata search (debounced + submit)
  const lookupInput = container.querySelector("#celeb-lookup-input");
  const lookupStatus = container.querySelector("#lookup-status");
  const lookupResults = container.querySelector("#lookup-results");
  let debounceId = null;

  function openManualEntryModal(prefillName = "") {
    if (state.draft.picks.length >= required) {
      showToast(`Your roster already has ${required} picks!`, true);
      return;
    }
    openDialog({
      title: "Manual Entry (No Wikidata Search)",
      bodyHtml: `
        <div class="manual-warning-callout" role="note">
          <p><strong>⚠️ This does NOT search for celebrities.</strong></p>
          <p>Only use this if you already searched above and the person truly isn't listed on Wikidata. Manual picks skip automatic birth-date and already-deceased verification.</p>
          <button type="button" class="manual-back-link" id="manual-back-to-search">← Go back to Celebrity Search</button>
        </div>
        <form id="manual-entry-form" novalidate>
          <div class="manual-form-grid">
            <div class="control-group" style="min-width:0">
              <label for="manual-celeb-name">Full Name <span aria-hidden="true">*</span></label>
              <input
                id="manual-celeb-name"
                name="manualName"
                type="text"
                class="dp-input"
                placeholder="Exact full name"
                value="${esc(prefillName)}"
                maxlength="100"
                required
                enterkeyhint="next"
                autofocus
              />
            </div>
            <div class="control-group" style="min-width:0">
              <label for="manual-celeb-age">Age in ${esc(s.season)} (opt)</label>
              <input
                id="manual-celeb-age"
                name="manualAge"
                type="text"
                inputmode="numeric"
                pattern="\\d{1,3}"
                class="dp-input"
                placeholder="e.g. 84"
                maxlength="3"
                enterkeyhint="done"
              />
            </div>
          </div>
          <div id="manual-entry-err" aria-live="polite"></div>
        </form>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-dialog-close>Cancel</button>
        <button type="submit" form="manual-entry-form" class="btn btn-amber">Add Unverified Pick</button>
      `,
      onOpen(dlg) {
        const mForm = dlg.querySelector("#manual-entry-form");
        const mNameInput = dlg.querySelector("#manual-celeb-name");
        const mAgeInput = dlg.querySelector("#manual-celeb-age");
        const mErr = dlg.querySelector("#manual-entry-err");

        dlg.querySelector("#manual-back-to-search")?.addEventListener("click", () => {
          dlg.close("back");
          lookupInput?.focus();
          lookupInput?.select();
        });

        mNameInput.addEventListener("input", () => {
          mNameInput.removeAttribute("aria-invalid");
          mErr.innerHTML = "";
        });
        mAgeInput.addEventListener("input", () => {
          mAgeInput.removeAttribute("aria-invalid");
          mErr.innerHTML = "";
        });

        mForm.addEventListener("submit", (ev) => {
          ev.preventDefault();
          const mName = mNameInput.value.trim();
          const mAgeRaw = mAgeInput.value.trim();
          if (mName.length < 2) {
            mNameInput.setAttribute("aria-invalid", "true");
            mErr.innerHTML = `<div class="error-banner" style="margin-bottom:0">Enter the person's full name (at least 2 characters).</div>`;
            mNameInput.focus();
            return;
          }
          if (mAgeRaw && !/^\d{1,3}$/.test(mAgeRaw)) {
            mAgeInput.setAttribute("aria-invalid", "true");
            mErr.innerHTML = `<div class="error-banner" style="margin-bottom:0">Age must be a whole number (or leave blank).</div>`;
            mAgeInput.focus();
            return;
          }
          const ageNum = mAgeRaw ? Number(mAgeRaw) : null;
          dlg.close("added");
          addPickToDraft({
            displayName: mName,
            canonicalName: mName,
            wikidataId: null,
            birthDate: null,
            ageAtStart: Number.isFinite(ageNum) ? ageNum : null,
          });
        });
      },
    });
  }

  async function runLookup() {
    const q = lookupInput.value.trim();
    if (q.length < 2) {
      lookupResults.innerHTML = "";
      lookupStatus.textContent = "";
      return;
    }
    lookupStatus.textContent = `Searching Wikidata for "${q}"…`;
    try {
      const res = await fetch(`/api/lookup?q=${encodeURIComponent(q)}&date=${encodeURIComponent(s.eligibleStart)}`);
      const data = await res.json();
      const results = data.results || [];
      if (results.length === 0) {
        lookupStatus.textContent = "";
        lookupResults.innerHTML = `
          <div class="lookup-empty-card">
            <div>No Wikidata matches found for <strong>"${esc(q)}"</strong>. Try a different spelling or just their last name.</div>
            <button type="button" class="btn btn-secondary btn-sm" id="lookup-empty-manual-btn">
              Add "${esc(q)}" manually (unverified)…
            </button>
          </div>`;
        lookupResults.querySelector("#lookup-empty-manual-btn")?.addEventListener("click", () => {
          openManualEntryModal(q);
        });
        return;
      }
      lookupStatus.textContent = `Found ${results.length} match${results.length === 1 ? "" : "es"}:`;
      lookupResults.innerHTML = results
        .map((r, idx) => {
          const alreadyPicked = state.draft.picks.some(
            (p) => p.canonicalName.toLowerCase() === r.canonicalName.toLowerCase()
          );
          return `
            <div class="lookup-item${r.alreadyDeceased ? " is-dead-warn" : ""}">
              <div class="lookup-meta">
                <div class="lookup-name">
                  ${esc(r.canonicalName)}
                  ${r.age != null ? `<span class="stat-row-sub">· Age ${esc(r.age)}</span>` : ""}
                  ${r.alreadyDeceased ? `<span class="bonus-chip" style="margin-left:0.4rem">💀 ALREADY DECEASED (${esc(r.deathDate)})</span>` : ""}
                </div>
                <div class="lookup-desc">${esc(r.description || "Public figure")}${r.birthDate ? ` · Born ${esc(r.birthDate)}` : ""}</div>
              </div>
              <button
                type="button"
                class="btn ${r.alreadyDeceased ? "btn-secondary" : "btn-amber"} btn-sm"
                data-add-result="${idx}"
                ${r.alreadyDeceased || alreadyPicked || state.draft.picks.length >= required ? "disabled" : ""}
              >
                ${r.alreadyDeceased ? "Ineligible" : alreadyPicked ? "Drafted ✓" : "+ Add"}
              </button>
            </div>`;
        })
        .join("");

      lookupResults.querySelectorAll("[data-add-result]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = results[Number(btn.dataset.addResult)];
          if (!item || item.alreadyDeceased) return;
          addPickToDraft({
            displayName: item.canonicalName,
            canonicalName: item.canonicalName,
            wikidataId: item.wikidataId,
            birthDate: item.birthDate,
            ageAtStart: item.age,
          });
        });
      });
    } catch {
      lookupStatus.textContent = "";
      lookupResults.innerHTML = `
        <div class="lookup-empty-card">
          <div>Wikidata search is temporarily unavailable.</div>
          <button type="button" class="btn btn-secondary btn-sm" id="lookup-err-manual-btn">
            Add "${esc(q)}" manually (unverified)…
          </button>
        </div>`;
      lookupResults.querySelector("#lookup-err-manual-btn")?.addEventListener("click", () => {
        openManualEntryModal(q);
      });
    }
  }

  lookupInput.addEventListener("input", () => {
    clearTimeout(debounceId);
    debounceId = setTimeout(runLookup, 380);
  });

  container.querySelector("#entry-search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    clearTimeout(debounceId);
    runLookup();
  });

  // Rare fallback modal trigger (never an inline text box next to Search)
  container.querySelector("#open-manual-entry-btn")?.addEventListener("click", () => {
    openManualEntryModal(lookupInput?.value?.trim() || "");
  });

  // Remove pick buttons -> auto-save immediately
  container.querySelectorAll("[data-remove-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncDraftInputsFromDom();
      const idx = Number(btn.dataset.removePick);
      const removed = state.draft.picks.splice(idx, 1)[0];
      saveDraftToStorage(s.season);
      renderEntryPortal();
      if (removed) showToast(`Removed ${removed.displayName}`);
      triggerAutoSave(s.season);
    });
  });

  container.querySelector("#clear-draft-btn")?.addEventListener("click", () => {
    syncDraftInputsFromDom();
    openDialog({
      title: "Clear Draft Editor?",
      bodyHtml: `<p>Clear all ${state.draft.picks.length} picks from the editor? Your new list will auto-save as soon as you add a pick.</p>`,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-dialog-close autofocus>Cancel</button>
        <button type="button" class="btn btn-primary" id="confirm-clear-draft">Clear All</button>
      `,
      onOpen(dlg) {
        dlg.querySelector("#confirm-clear-draft").addEventListener("click", () => {
          state.draft.picks = [];
          state.autoSave.status = "idle";
          state.autoSave.message = "";
          saveDraftToStorage(s.season);
          dlg.close("ok");
          renderEntryPortal();
        });
      },
    });
  });
}

function addPickToDraft(pick) {
  syncDraftInputsFromDom();
  const required = state.seasonData?.picksPerPlayer || 20;
  if (state.draft.picks.length >= required) {
    showToast(`Your roster already has ${required} picks!`, true);
    return;
  }
  if (state.draft.picks.some((p) => p.canonicalName.toLowerCase() === pick.canonicalName.toLowerCase())) {
    showToast(`${pick.canonicalName} is already on your roster.`, true);
    return;
  }
  state.draft.picks.push(pick);
  saveDraftToStorage(state.currentYear);
  showToast(`Added ${pick.displayName} (${state.draft.picks.length}/${required})`);
  renderEntryPortal();
  triggerAutoSave(state.currentYear);
}

// ==================== Commissioner Admin View ====================

async function renderAdminView() {
  const container = document.getElementById("view-admin");
  container.innerHTML = `<div class="loading-state">Checking commissioner session…</div>`;

  try {
    const sesRes = await fetch("/api/admin/session", { credentials: "same-origin" });
    const ses = await sesRes.json();
    state.adminAuthed = Boolean(ses.authenticated);
  } catch {
    state.adminAuthed = false;
  }

  if (!state.adminAuthed) {
    container.innerHTML = `
      <div class="card card-crimson" style="max-width:460px;margin:2rem auto">
        <h2 class="section-title" style="font-size:1.45rem;margin-bottom:0.35rem">Commissioner Crypt Access</h2>
        <p class="section-subtitle" style="margin-bottom:1.15rem">Sign in to manage 2027 entries, lock/reveal rosters, confirm or undo deaths, trigger Grim News Feed scans, and export GitHub JSON snapshots.</p>
        <form id="admin-login-form">
          <div class="control-group" style="margin-bottom:1rem">
            <label for="admin-password">Commissioner Password</label>
            <div style="display:flex;gap:0.5rem">
              <input id="admin-password" name="password" type="password" class="dp-input" autocomplete="current-password" required />
              <button type="button" class="btn btn-secondary" id="toggle-pw-btn" aria-pressed="false" aria-label="Show password">Show</button>
            </div>
          </div>
          <div id="admin-login-err"></div>
          <button type="submit" class="btn btn-primary" style="width:100%">Unlock Admin Panel</button>
        </form>
      </div>
    `;

    const pwInput = container.querySelector("#admin-password");
    const toggleBtn = container.querySelector("#toggle-pw-btn");
    toggleBtn.addEventListener("click", () => {
      const showing = pwInput.type === "text";
      pwInput.type = showing ? "password" : "text";
      toggleBtn.setAttribute("aria-pressed", String(!showing));
      toggleBtn.textContent = showing ? "Show" : "Hide";
    });

    container.querySelector("#admin-login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password: pwInput.value }),
      });
      const data = await res.json();
      if (!res.ok) {
        container.querySelector("#admin-login-err").innerHTML = `<div class="error-banner">${esc(data.error || "Login failed")}</div>`;
        return;
      }
      showToast("Commissioner session unlocked.");
      renderAdminView();
    });
    return;
  }

  // Authenticated: allow commissioner to manage any live season (e.g., 2027 and active 2026)
  const allSeasons = state.seasonsIndex?.seasons || [];
  const manageableSeasons = allSeasons.filter((s) => s.liveApi !== false || s.status !== "archived");
  const fallbackYear = state.currentYear || state.seasonsIndex?.defaultSeason || 2027;
  const adminYear =
    state.adminYear && manageableSeasons.some((s) => s.year === state.adminYear)
      ? state.adminYear
      : manageableSeasons.some((s) => s.year === fallbackYear)
        ? fallbackYear
        : state.seasonsIndex?.defaultSeason || 2027;
  state.adminYear = adminYear;

  const res = await fetch(`/api/admin/season/${adminYear}`, { credentials: "same-origin" });
  if (!res.ok) {
    container.innerHTML = `<div class="error-banner">Failed to load admin season data for ${esc(adminYear)}.</div>`;
    return;
  }
  const d = await res.json();
  state.adminData = d;

  const uniqueCelebs = Object.keys(d.celebrities || {}).sort((a, b) => a.localeCompare(b));
  const deathRecords = d.deathRecords || [];
  const dbDeathNames = new Set(deathRecords.map((dr) => dr.canonical_name));
  const baselineDeaths = Object.entries(d.celebrities || {})
    .filter(([name, c]) => c?.deceased && !dbDeathNames.has(name))
    .sort((a, b) => String(b[1].deathDate || "").localeCompare(String(a[1].deathDate || "")));
  const entries = d.players || [];
  const sentinelEvents = d.sentinel || [];
  const sentinelRuns = d.sentinelRuns || [];
  const isStaticRosters = Boolean(d.staticRosters);

  container.innerHTML = `
    <div class="admin-grid">
      <div class="section-header" style="margin-bottom:0">
        <div>
          <h2 class="section-title">Commissioner Console — ${esc(d.season)}</h2>
          <p class="section-subtitle">Manage entries, death confirmations/undos, bonuses, automated Grim News Feed scans, and GitHub archive exports.</p>
        </div>
        <div style="display:flex;gap:0.6rem;flex-wrap:wrap;align-items:center">
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap" role="group" aria-label="Select season to manage">
            ${manageableSeasons
              .map(
                (ms) => `
              <button
                type="button"
                class="btn btn-sm ${ms.year === d.season ? "btn-primary" : "btn-secondary"}"
                data-admin-season="${esc(ms.year)}"
              >
                ${esc(ms.year)}${ms.status === "in_progress" ? " (Active)" : ms.status === "open" ? " (Open)" : ""}
              </button>`
              )
              .join("")}
          </div>
          <a href="/api/admin/export/${esc(d.season)}" class="btn btn-amber" download="${esc(d.season)}.json">⬇ Export ${esc(d.season)}.json</a>
          <button type="button" class="btn btn-secondary" id="admin-logout-btn">Sign Out</button>
        </div>
      </div>

      <!-- 1. Season Lock & Window Settings -->
      ${(() => {
        const previewFinalStandings = d.entriesLocked
          ? computeStandings({ ...d, seasonFinalized: true })
          : [];
        const previewFinalSummary = d.entriesLocked
          ? computeSeasonSummary({ ...d, seasonFinalized: true }, previewFinalStandings)
          : null;
        const previewLine =
          previewFinalSummary && previewFinalStandings.length > 0
            ? `<p class="form-hint" style="margin:0.4rem 0 0;color:#fde68a">
                 ${isSeasonFinalized(d) ? "🏆 Finalized tally:" : "🏆 Projected season-close tally:"}
                 <strong>Quantity, not Quality (+30)</strong> → ${
                   previewFinalSummary.quantityNotQuality.leaders.length > 0
                     ? `${esc(previewFinalSummary.quantityNotQuality.leaders.join(" & "))} (${previewFinalSummary.quantityNotQuality.maxDeaths} deaths)`
                     : "none yet"
                 } ·
                 <strong>${previewFinalSummary.champions.length > 1 ? "Co-Champions" : "Winner"}</strong>: ${
                   previewFinalSummary.champions.length > 0
                     ? `${esc(previewFinalSummary.champions.map((c) => c.name).join(" & "))} (${previewFinalSummary.champions[0].score} PTS)`
                     : "TBD"
                 }
               </p>`
            : "";

        return `
      <div class="card card-crimson">
        <div class="admin-toolbar">
          <div>
            <h3 style="margin:0;font-family:var(--font-display);color:var(--amber-bright)">Season Lock &amp; Finalization (${esc(d.season)})</h3>
            <p class="form-hint" style="margin:0.25rem 0 0">
              Current state: <strong>${
                d.status === "archived"
                  ? `🏆 FINALIZED &amp; ARCHIVED (${entries.length} rosters · End-of-season bonuses tallied &amp; winner declared)`
                  : isSeasonFinalized(d)
                    ? `🏆 SEASON ENDED (${entries.length} rosters · End-of-season bonuses tallied automatically; click Finalize &amp; Archive to freeze)`
                    : isStaticRosters
                      ? `🟢 ACTIVE THROUGH DEC 31 (${entries.length} locked rosters, live deaths &amp; Grim News Feed)`
                      : d.entriesLocked
                        ? "🔒 LOCKED (Rosters Public, Scoring Live through Dec 31)"
                        : "✍️ OPEN (Accepting Entries, Password-Protected Picks Sealed)"
              }</strong>
            </p>
            ${previewLine}
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap">
            ${
              !isStaticRosters && d.status !== "archived"
                ? `<button type="button" class="btn ${d.entriesLocked ? "btn-secondary" : "btn-primary"}" id="toggle-lock-btn">
                     ${d.entriesLocked ? "Re-Open Entries & Seal Secret Picks" : `🔒 Lock Season & Reveal All ${esc(d.season)} Rosters`}
                   </button>`
                : ""
            }
            ${
              isStaticRosters || d.entriesLocked
                ? `<button type="button" class="btn ${d.status === "archived" ? "btn-secondary" : "btn-amber"}" id="toggle-archive-btn">
                     ${d.status === "archived" ? `Re-Activate ${esc(d.season)} Season` : `🏆 Finalize, Tally Bonuses & Archive ${esc(d.season)}`}
                   </button>`
                : ""
            }
          </div>
        </div>
      </div>`;
      })()}

      <!-- 2. Confirm Death & Award Bonuses -->
      <div class="card">
        <h3 style="margin:0 0 0.75rem;font-family:var(--font-display);color:var(--amber-bright)">Confirm Death &amp; Bonuses (${esc(d.season)})</h3>
        <form id="admin-death-form">
          <div class="admin-form-grid">
            <div class="control-group">
              <label for="death-celeb">Celebrity Name</label>
              <input id="death-celeb" type="text" class="dp-input" list="admin-celebs-list" placeholder="Select or type celebrity" required />
              <datalist id="admin-celebs-list">
                ${uniqueCelebs.map((c) => `<option value="${esc(c)}"></option>`).join("")}
              </datalist>
            </div>
            <div class="control-group">
              <label for="death-date">Date of Death</label>
              <input id="death-date" type="date" class="dp-input" value="${new Date().toISOString().slice(0, 10)}" required />
            </div>
            <div class="control-group">
              <label for="death-age">Age at Death</label>
              <input id="death-age" type="text" inputmode="numeric" pattern="\\d{1,3}" class="dp-input" placeholder="e.g. 84" required />
            </div>
          </div>
          <div class="checkbox-row">
            <label class="checkbox-item"><input type="checkbox" id="bonus-crime" /> Crime Involved (+10)</label>
            <label class="checkbox-item"><input type="checkbox" id="bonus-suicide" /> Suicide (+20)</label>
            <label class="checkbox-item"><input type="checkbox" id="bonus-birthday" /> Birthday Death (+50)</label>
          </div>
          <button type="submit" class="btn btn-primary">💀 Confirm ${esc(d.season)} Death &amp; Update Standings</button>
        </form>

        ${
          deathRecords.length > 0
            ? `<div style="margin-top:1.25rem">
                 <div class="stat-row-sub" style="margin-bottom:0.5rem">LIVE RECORDED DEATHS (AUTO-WIKIDATA &amp; MANUAL):</div>
                 <ul class="stat-list">
                   ${deathRecords
                     .map(
                       (dr) => `
                     <li class="lookup-item${dr.active ? " is-dead-warn" : ""}">
                       <div>
                         <strong>${esc(dr.canonical_name)}</strong>
                         <span class="stat-row-sub">· ${esc(dr.death_date)} · Age ${esc(dr.age_at_death)} · Source: ${esc(dr.source)} ${dr.active ? "" : "(UNDONE)"}</span>
                       </div>
                       ${
                         dr.active
                           ? `<button type="button" class="btn btn-secondary btn-sm" data-undo-death="${esc(dr.id)}">↩ Undo Death</button>`
                           : `<span class="stat-row-sub">Suppressed</span>`
                       }
                     </li>`
                     )
                     .join("")}
                 </ul>
               </div>`
            : ""
        }

        ${
          baselineDeaths.length > 0
            ? `<div style="margin-top:1.25rem">
                 <div class="stat-row-sub" style="margin-bottom:0.5rem">EARLIER ${esc(d.season)} CONFIRMED DEATHS (${baselineDeaths.length}):</div>
                 <ul class="stat-list">
                   ${baselineDeaths
                     .map(
                       ([name, rec]) => `
                     <li class="lookup-item is-dead-warn">
                       <div>
                         <strong>${esc(name)}</strong>
                         <span class="stat-row-sub">· ${esc(rec.deathDate || "2026")} · Age ${esc(rec.ageAtDeath ?? rec.age ?? "—")}${rec.crimeBonus ? " · +10 Crime" : ""}${rec.suicideBonus ? " · +20 Suicide" : ""}${rec.birthdayBonus ? " · +50 Bday" : ""}</span>
                       </div>
                       <button type="button" class="btn btn-secondary btn-sm" data-edit-death="${esc(name)}">Edit / Bonuses</button>
                     </li>`
                     )
                     .join("")}
                 </ul>
               </div>`
            : ""
        }
      </div>

      <!-- 3. Submitted Entries (Unsealed for Commissioner) -->
      <div class="card">
        <h3 style="margin:0 0 0.75rem;font-family:var(--font-display);color:var(--amber-bright)">${isStaticRosters ? `Locked ${esc(d.season)} Rosters` : `Submitted ${esc(d.season)} Entries`} (${entries.length})</h3>
        ${
          entries.length === 0
            ? `<p class="form-hint">No entries submitted yet for ${esc(d.season)}.</p>`
            : `<ul class="stat-list">
                ${entries
                  .map(
                    (en) => `
                  <li class="lookup-item">
                    <div>
                      <strong>${esc(en.name)}</strong>
                      <span class="stat-row-sub">· ${(en.picks || []).length}/20 picks · ${en.static ? "🔒 Locked Season Roster" : `${en.isComplete === false ? "Partial List" : "Complete"} · ${en.isSecret ? "🔒 Secret" : "👁️ Public"}`}</span>
                    </div>
                    <div style="display:flex;gap:0.45rem">
                      <button type="button" class="btn btn-secondary btn-sm" data-view-entry="${esc(en.id)}">Inspect Picks</button>
                      ${
                        en.static
                          ? ""
                          : `<button type="button" class="btn btn-secondary btn-sm" data-del-entry="${esc(en.id)}" data-del-name="${esc(en.name)}">Delete</button>`
                      }
                    </div>
                  </li>`
                  )
                  .join("")}
              </ul>`
        }
      </div>

      <!-- 4. Automated Grim News Feed Monitor & Manual Alerts -->
      <div class="card">
        <div class="admin-toolbar" style="margin-bottom:1rem">
          <div>
            <h3 style="margin:0;font-family:var(--font-display);color:var(--amber-bright)">Automated Grim News Feed (${esc(d.season)})</h3>
            <p class="form-hint" style="margin:0.2rem 0 0">Runs every 6 hours automatically on Cloudflare Cron (Wikidata auto-death + Google News RSS + Workers AI).</p>
          </div>
          <button type="button" class="btn btn-amber" id="run-sentinel-btn">⚡ Run ${esc(d.season)} Grim News Feed Scan Now</button>
        </div>

        <form id="admin-alert-form" style="display:grid;grid-template-columns:200px 1fr auto;gap:0.6rem;align-items:end;margin-bottom:1rem">
          <div class="control-group" style="min-width:0">
            <label for="alert-celeb">Celebrity (opt)</label>
            <input id="alert-celeb" type="text" class="dp-input" list="admin-celebs-list" placeholder="e.g. Joe Biden" />
          </div>
          <div class="control-group" style="min-width:0">
            <label for="alert-msg">Post Manual ${esc(d.season)} Grim News Feed Alert</label>
            <input id="alert-msg" type="text" class="dp-input" placeholder="Hospitalization or health update…" required />
          </div>
          <button type="submit" class="btn btn-secondary">Post Alert</button>
        </form>

        ${
          sentinelRuns.length > 0
            ? `<div style="margin-bottom:1rem">
                 <div class="stat-row-sub" style="margin-bottom:0.4rem">RECENT AUTOMATED SCANS (${esc(d.season)}):</div>
                 <ul class="stat-list">
                   ${sentinelRuns
                     .map(
                       (r) => `<li class="stat-row"><span class="stat-row-sub">${esc(new Date(r.started_at).toLocaleString())}</span><span>${esc(r.summary)}</span></li>`
                     )
                     .join("")}
                 </ul>
               </div>`
            : ""
        }

        ${
          sentinelEvents.length > 0
            ? `<div class="stat-row-sub" style="margin-bottom:0.4rem">ACTIVE GRIM NEWS FEED ITEMS (${esc(d.season)}):</div>
               <ul class="stat-list">
                 ${sentinelEvents
                   .slice(0, 12)
                   .map(
                     (ev) => `
                   <li class="lookup-item">
                     <div style="font-size:0.86rem">${esc(ev.message)}</div>
                     ${
                       ev.fromDb !== false && ev.id
                         ? `<button type="button" class="btn btn-secondary btn-sm" data-dismiss-sentinel="${esc(ev.id)}">Dismiss</button>`
                         : `<span class="stat-row-sub">Historical</span>`
                     }
                   </li>`
                   )
                   .join("")}
               </ul>`
            : ""
        }
      </div>
    </div>
  `;

  // Wire admin season switcher
  container.querySelectorAll("[data-admin-season]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.adminYear = Number(btn.dataset.adminSeason);
      renderAdminView();
    });
  });

  // Wire admin actions
  container.querySelector("#admin-logout-btn").addEventListener("click", async () => {
    await fetch("/api/admin/logout", { method: "POST", credentials: "same-origin" });
    state.adminAuthed = false;
    showToast("Signed out of Commissioner Console.");
    renderAdminView();
  });

  const lockBtn = container.querySelector("#toggle-lock-btn");
  if (lockBtn) {
    lockBtn.addEventListener("click", async () => {
      const nextLocked = !d.entriesLocked;
      const r = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ season: d.season, entriesLocked: nextLocked }),
      });
      if (r.ok) {
        showToast(nextLocked ? `${d.season} season locked & rosters revealed!` : `${d.season} entries re-opened.`);
        await loadSeasonsIndex();
        await loadSeason(d.season);
        renderSeasonHeader();
        renderAdminView();
      }
    });
  }

  const archiveBtn = container.querySelector("#toggle-archive-btn");
  if (archiveBtn) {
    archiveBtn.addEventListener("click", async () => {
      const nextStatus = d.status === "archived" ? (isStaticRosters ? "in_progress" : "active") : "archived";
      const r = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ season: d.season, entriesLocked: true, status: nextStatus }),
      });
      if (r.ok) {
        showToast(
          nextStatus === "archived"
            ? `${d.season} finalized — end-of-season bonuses tallied & winner declared!`
            : `${d.season} season re-activated.`
        );
        await loadSeasonsIndex();
        await loadSeason(d.season);
        renderSeasonHeader();
        renderAdminView();
      }
    });
  }

  // Auto-fill age when selecting a drafted celebrity in the death form
  const celebInput = container.querySelector("#death-celeb");
  const dateInput = container.querySelector("#death-date");
  const ageInput = container.querySelector("#death-age");
  function tryAutofillAge() {
    const rec = d.celebrities?.[celebInput.value.trim()];
    if (rec?.birthDate && dateInput.value) {
      const calc = calculateAgeOnDate(rec.birthDate, dateInput.value);
      if (calc != null) ageInput.value = String(calc);
    } else if (rec?.age != null && !ageInput.value) {
      ageInput.value = String(rec.age);
    }
  }
  celebInput.addEventListener("change", tryAutofillAge);
  dateInput.addEventListener("change", tryAutofillAge);

  container.querySelectorAll("[data-edit-death]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.dataset.editDeath;
      const rec = d.celebrities?.[name];
      if (!rec) return;
      celebInput.value = name;
      if (rec.deathDate) dateInput.value = rec.deathDate;
      if (rec.ageAtDeath != null || rec.age != null) ageInput.value = String(rec.ageAtDeath ?? rec.age);
      container.querySelector("#bonus-crime").checked = Boolean(rec.crimeBonus);
      container.querySelector("#bonus-suicide").checked = Boolean(rec.suicideBonus);
      container.querySelector("#bonus-birthday").checked = Boolean(rec.birthdayBonus);
      celebInput.scrollIntoView({ behavior: "smooth", block: "center" });
      showToast(`Loaded ${name} into the death form — adjust bonuses and click Confirm to save.`);
    });
  });

  container.querySelector("#admin-death-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await fetch("/api/admin/deaths", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        season: d.season,
        canonicalName: celebInput.value.trim(),
        birthDate: d.celebrities?.[celebInput.value.trim()]?.birthDate ?? null,
        deathDate: dateInput.value,
        ageAtDeath: Number(ageInput.value),
        crimeBonus: container.querySelector("#bonus-crime").checked,
        suicideBonus: container.querySelector("#bonus-suicide").checked,
        birthdayBonus: container.querySelector("#bonus-birthday").checked,
      }),
    });
    const out = await res.json();
    if (!res.ok) {
      showToast(out.error || "Failed to record death", true);
      return;
    }
    showToast(`Confirmed ${d.season} death for ${out.canonicalName} (Age ${out.ageAtDeath}).`);
    await loadSeason(d.season);
    renderAdminView();
  });

  container.querySelectorAll("[data-undo-death]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const r = await fetch(`/api/admin/deaths/${btn.dataset.undoDeath}/undo`, {
        method: "POST",
        credentials: "same-origin",
      });
      if (r.ok) {
        showToast("Death record undone & suppressed from auto-re-adding.");
        await loadSeason(d.season);
        renderAdminView();
      }
    });
  });

  container.querySelectorAll("[data-view-entry]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const en = entries.find((x) => x.id === btn.dataset.viewEntry);
      if (!en) return;
      openDialog({
        title: `${en.name} — ${d.season} Picks`,
        bodyHtml: `<ol class="roster-list">${(en.picks || [])
          .map(
            (pk) => `
          <li class="pick-row">
            <div class="pick-row-left"><span class="pick-num">#${pk.pickNumber}</span><span class="pick-name">${esc(pk.displayName)}</span></div>
            <span class="pick-age">${pk.ageAtStart != null ? `Age ${pk.ageAtStart}` : ""}${pk.wikidataId ? ` · ${esc(pk.wikidataId)}` : ""}</span>
          </li>`
          )
          .join("")}</ol>`,
      });
    });
  });

  container.querySelectorAll("[data-del-entry]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openDialog({
        title: `Delete ${btn.dataset.delName}'s Entry?`,
        bodyHtml: `<p>Permanently delete <strong>${esc(btn.dataset.delName)}</strong>'s ${esc(d.season)} roster submission?</p>`,
        footerHtml: `
          <button type="button" class="btn btn-secondary" data-dialog-close autofocus>Cancel</button>
          <button type="button" class="btn btn-primary" id="confirm-del-entry">Delete Entry</button>
        `,
        onOpen(dlg) {
          dlg.querySelector("#confirm-del-entry").addEventListener("click", async () => {
            const r = await fetch(`/api/admin/entries/${btn.dataset.delEntry}`, {
              method: "DELETE",
              credentials: "same-origin",
            });
            dlg.close("ok");
            if (r.ok) {
              showToast(`Deleted entry for ${btn.dataset.delName}.`);
              await loadSeason(d.season);
              renderAdminView();
            }
          });
        },
      });
    });
  });

  container.querySelector("#run-sentinel-btn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = "Scanning Wikidata & News…";
    try {
      const r = await fetch("/api/admin/sentinel/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ season: d.season }),
      });
      const out = await r.json();
      showToast(out.summary || "Grim News Feed scan finished.");
      await loadSeason(d.season);
      renderAdminView();
    } catch {
      showToast("Grim News Feed scan failed.", true);
      btn.disabled = false;
      btn.textContent = "⚡ Run Grim News Feed Scan Now";
    }
  });

  container.querySelector("#admin-alert-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const celeb = container.querySelector("#alert-celeb").value.trim();
    const msg = container.querySelector("#alert-msg").value.trim();
    const r = await fetch("/api/admin/sentinel/alert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ season: d.season, celebrity: celeb, message: msg }),
    });
    if (r.ok) {
      showToast("Grim News Feed alert posted.");
      await loadSeason(d.season);
      renderAdminView();
    }
  });

  container.querySelectorAll("[data-dismiss-sentinel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const r = await fetch(`/api/admin/sentinel/${btn.dataset.dismissSentinel}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (r.ok) {
        showToast("Grim News Feed alert dismissed.");
        renderAdminView();
      }
    });
  });
}

// ==================== Master Render & Boot ====================

function renderCurrentView() {
  if (state.isAdminRoute) {
    renderAdminView();
    return;
  }
  switch (state.activeTab) {
    case "entry":
      renderEntryPortal();
      break;
    case "leaderboard":
      renderLeaderboard();
      break;
    case "rosters":
      renderRosters();
      break;
    case "sentinel":
      renderSentinel();
      break;
    case "analytics":
      renderAnalytics();
      break;
    case "rules":
      renderRules();
      break;
    case "alltime":
      renderAllTime();
      break;
    default:
      renderLeaderboard();
  }
}

function renderAll() {
  renderSeasonHeader();
  renderMarquee();
  if (state.isAdminRoute) {
    openAdminView();
  } else {
    selectTab(state.activeTab);
  }
}

async function init() {
  setupMarqueeControls();
  setupDialogLightDismissFallback();

  // Wire tab buttons & arrow-key navigation
  const tabList = document.getElementById("main-tablist");
  tabList.addEventListener("click", async (e) => {
    const btn = e.target.closest('[role="tab"]');
    if (!btn || btn.hidden) return;
    if (btn.dataset.tab === "entry") {
      const targetYear = Number(btn.dataset.targetSeason || state.seasonsIndex?.defaultSeason || 2027);
      if (targetYear && targetYear !== state.currentYear) {
        state.isAdminRoute = false;
        await loadSeason(targetYear);
        state.activeTab =
          state.seasonData && !state.seasonData.entriesLocked && state.seasonData.status === "open"
            ? "entry"
            : "leaderboard";
        renderAll();
        syncUrl();
        return;
      }
    }
    selectTab(btn.dataset.tab);
  });
  tabList.addEventListener("keydown", (e) => {
    const visibleTabs = Array.from(tabList.querySelectorAll('[role="tab"]:not([hidden])'));
    const idx = visibleTabs.indexOf(document.activeElement);
    if (idx === -1) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      visibleTabs[(idx + 1) % visibleTabs.length].focus();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      visibleTabs[(idx - 1 + visibleTabs.length) % visibleTabs.length].focus();
    }
  });

  document.getElementById("admin-nav-btn").addEventListener("click", () => {
    if (state.isAdminRoute) {
      selectTab(state.seasonData?.status === "open" && !state.seasonData?.entriesLocked ? "entry" : "leaderboard");
    } else {
      openAdminView();
    }
  });

  document.getElementById("brand-home").addEventListener("click", async (e) => {
    e.preventDefault();
    const defYear = state.seasonsIndex?.defaultSeason || 2027;
    state.isAdminRoute = false;
    await loadSeason(defYear);
    state.activeTab = state.seasonData.status === "open" && !state.seasonData.entriesLocked ? "entry" : "leaderboard";
    renderAll();
    syncUrl();
  });

  document.getElementById("return-active-btn").addEventListener("click", async () => {
    const defYear = state.seasonsIndex?.defaultSeason || 2027;
    state.isAdminRoute = false;
    await loadSeason(defYear);
    state.activeTab = state.seasonData.status === "open" && !state.seasonData.entriesLocked ? "entry" : "leaderboard";
    renderAll();
    syncUrl();
  });

  try {
    const idx = await loadSeasonsIndex();
    const url = new URL(window.location.href);
    const paramSeason = Number(url.searchParams.get("season"));
    const paramTab = url.searchParams.get("tab");
    const validYears = new Set(idx.seasons.map((s) => s.year));
    const initialYear = validYears.has(paramSeason) ? paramSeason : idx.defaultSeason;

    await loadSeason(initialYear);

    if (url.pathname === "/admin" || paramTab === "admin") {
      state.isAdminRoute = true;
    } else if (paramTab && ["entry", "leaderboard", "rosters", "sentinel", "analytics", "rules", "alltime"].includes(paramTab)) {
      if (paramTab === "entry" && (state.seasonData.entriesLocked || state.seasonData.status !== "open")) {
        state.activeTab = "leaderboard";
      } else {
        state.activeTab = paramTab;
      }
    } else {
      // On open pre-season (2027 Entry Portal), land directly on Entry Portal!
      state.activeTab = state.seasonData.status === "open" && !state.seasonData.entriesLocked ? "entry" : "leaderboard";
    }

    renderAll();
  } catch (err) {
    document.getElementById("view-leaderboard").innerHTML =
      `<div class="error-banner">Failed to initialize Death Pool: ${esc(err.message)}</div>`;
  }
}

init();
