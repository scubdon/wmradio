/* Walmart Radio dashboard — vanilla JS over pre-built JSON. No dependencies. */
"use strict";

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const fmtInt = n => n.toLocaleString("en-US");
const pct = f => `${Math.round(f * 100)}%`;
const DAY_MS = 86400000;

// ---------- state ----------
let META, SONGS;            // meta.json, songs.json
let N;                      // play count
let T;                      // Float64Array epoch ms, ascending
let SID;                    // Uint32Array song id per play
let LHOUR, LDOW, LDAY;      // per-play local hour, local dow (Mon=0), local day key
let LSLOT;                  // per-play local half-hour slot (0–47)
let ARTISTS = new Map();    // artist -> {ids:[], total, rank}
let ARTIST_RANK = [];       // artist names, most-played first
let rangeDays = 30;         // top-section scope
let topLimit = 15;
let turnoverBack = 30;      // how far back the turnover panel compares against

// Per-song derived stats, filled once at boot (see computeSongStats). Anything
// that only needs a single pass over the log is computed here rather than
// precomputed in build.py — it keeps the payload flat as the log grows.
let S_FIRST, S_LAST;        // Float64Array: first / last play, epoch ms
let S_N7, S_N30, S_N90;     // Int32Array: plays in the trailing 7 / 30 / 90 days
let S_NWIN, S_NPREV;        // Int32Array: plays in this and the previous rotation window
let S_NREG;                 // Int32Array: plays in the regular window a takeover interrupted, or null
let TAKEOVERS = [];         // holiday playlist spans, ascending: {a, b, ...build.py's fields}, ms
let IS_HOLIDAY;             // Set of song ids that are holiday music
let PREV_SAME;              // Int32Array: index of the previous play of the same song, or -1
let S_RANK;                 // Int32Array: all-time chart position, ties sharing a place

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const shortDateFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dtFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: "short", year: "2-digit" });
const monthPickFmt = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const DOW_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// A day key is the epoch-day number of a *local* calendar date. Reading one
// back with local getters slips a day wherever the UTC offset is negative
// (a Jan 14 key renders as Jan 13 in New York), so day keys are always read
// in UTC — both for formatting and for day-of-week arithmetic.
const dateFromKey = k => new Date(k * DAY_MS);
const keyDateFmt = new Intl.DateTimeFormat(undefined,
  { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const keyDayFmt = new Intl.DateTimeFormat(undefined,
  { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const keyMonthFmt = new Intl.DateTimeFormat(undefined,
  { month: "short", year: "2-digit", timeZone: "UTC" });
const keyShortFmt = new Intl.DateTimeFormat(undefined,
  { month: "short", day: "numeric", timeZone: "UTC" });
const keyDowFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", timeZone: "UTC" });

// ---------- shareable state ----------
// Every filter on the page lives in the query string, so "look at the weird
// playlist we get on overnight shift" is a link rather than a set of
// instructions. The hash is left to the song/artist router, which owns it.
//
// Writes are replaceState, not pushState: these are dials, not pages, and a
// history entry per chip click would bury the Back button. Song and artist
// pages still push history, because those *are* pages.
const URLSTATE = {
  range: { get: () => rangeDays, set: v => { rangeDays = +v; }, def: 30 },
  shift: {
    get: () => `${wrapState.from}-${wrapState.to}`,
    set: v => {
      const [f, t] = v.split("-").map(Number);
      if (f >= 0 && f < 48 && t >= 0 && t < 48) { wrapState.from = f; wrapState.to = t; }
    },
    def: "18-34",
  },
  days: {
    get: () => [...wrapState.days].sort().join(""),
    set: v => { wrapState.days = new Set([...v].map(Number).filter(d => d >= 0 && d < 7)); },
    def: "01234",
  },
  // One param covers both shapes of the wrapped range: a day count, or the two
  // inclusive "YYYY-MM" bounds of a custom range. Links made before custom
  // ranges existed still read as day counts, so none of them break.
  over: {
    get: () => wrapState.range === "custom"
      ? `${wrapState.mFrom}:${wrapState.mTo}` : wrapState.range,
    set: v => {
      if (!v.includes(":")) { wrapState.range = +v; return; }
      const [a, b] = v.split(":");
      if (MONTH_RE.test(a) && MONTH_RE.test(b)) {
        wrapState.range = "custom"; wrapState.mFrom = a; wrapState.mTo = b;
      }
    },
    def: 365,
  },
  back: { get: () => turnoverBack, set: v => { turnoverBack = +v; }, def: 30 },
  // The day view defaults to the last logged day, so only a date the reader
  // actually navigated to is worth putting in the URL.
  date: {
    get: () => {
      const p = $("#dayPick");
      return p && p.value !== p.max ? p.value : "";
    },
    set: v => { pendingDate = v; },
    def: "",
  },
  // The chart's band and page. renderChart clamps the page to what the band
  // actually has, so a stale link to page 40 of a band that shrank lands on
  // its last page rather than on nothing.
  plays: {
    get: () => chartBand,
    set: v => { if (CHART_BANDS.some(b => b[0] === v)) chartBand = v; },
    def: "all",
  },
  page: { get: () => chartPage, set: v => { chartPage = Math.max(1, +v || 1); }, def: 1 },
  q: { get: () => browseQ, set: v => { browseQ = v.toLowerCase(); }, def: "" },
  status: { get: () => browseStatus, set: v => { browseStatus = v; }, def: "all" },
  sort: {
    get: () => `${browseMode === "artists" ? "a" : "s"}:${browseSort}:${browseDesc ? "d" : "a"}`,
    set: v => {
      const [mode, key, dir] = v.split(":");
      browseMode = mode === "a" ? "artists" : "songs";
      if (key) browseSort = key;
      browseDesc = dir !== "a";
    },
    def: "s:n:d",
  },
};
let pendingDate = null;      // a ?date= seen at boot, applied once the day view exists
let restoring = false;       // suppresses URL writes while applying an incoming URL

function readURL() {
  const p = new URLSearchParams(location.search);
  restoring = true;
  for (const [key, slot] of Object.entries(URLSTATE)) {
    const v = p.get(key);
    if (v != null && v !== "") { try { slot.set(v); } catch { /* ignore junk */ } }
  }
  restoring = false;
}
function writeURL() {
  if (restoring) return;
  const p = new URLSearchParams();
  for (const [key, slot] of Object.entries(URLSTATE)) {
    const v = slot.get();
    if (v != null && v !== "" && String(v) !== String(slot.def)) p.set(key, v);
  }
  const qs = p.toString();
  history.replaceState(null, "", (qs ? "?" + qs : location.pathname) + location.hash);
}

// ---------- boot ----------
(async function boot() {
  const [meta, songs, plays] = await Promise.all(
    ["data/meta.json", "data/songs.json", "data/plays.json"].map(u => fetch(u).then(r => r.json()))
  );
  META = meta; SONGS = songs;
  N = plays.dt.length;
  T = new Float64Array(N);
  SID = new Uint32Array(plays.s);
  let m = plays.t0;
  for (let i = 0; i < N; i++) { m += plays.dt[i]; T[i] = m * 60000; }

  LHOUR = new Uint8Array(N); LDOW = new Uint8Array(N); LDAY = new Int32Array(N);
  LSLOT = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const d = new Date(T[i]);
    LHOUR[i] = d.getHours();
    LSLOT[i] = d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0);
    LDOW[i] = (d.getDay() + 6) % 7; // Mon=0
    LDAY[i] = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate())).getTime() / DAY_MS);
  }
  SONGS.forEach(([artist, , , total], id) => {
    let a = ARTISTS.get(artist);
    if (!a) ARTISTS.set(artist, a = { ids: [], total: 0 });
    a.ids.push(id);
    a.total += total;
  });
  ARTIST_RANK = [...ARTISTS.entries()].sort((a, b) => b[1].total - a[1].total).map(e => e[0]);
  ARTIST_RANK.forEach((name, i) => { ARTISTS.get(name).rank = i + 1; });

  TAKEOVERS = META.holiday.seasons.filter(s => s.takeover).map(s =>
    ({ ...s.takeover, year: s.year, a: s.takeover.from_min * 60000, b: s.takeover.to_min * 60000 }));
  IS_HOLIDAY = new Set(META.holiday.songs);
  computeSongStats();
  readURL();          // before anything renders, so the page comes up shared-state

  renderStatLine();
  renderFindings();
  renderRecent();
  initRangeFilters();
  renderTopSection();
  renderDaily();
  initWrapped();
  initDayView();
  renderRotation();
  renderRecurrence();
  initTurnover();
  renderSilence();
  renderRecords();
  initBrowse();
  renderDataSection();
  initChart();
  renderFooter();
  writeURL();
  document.addEventListener("click", onGlobalClick);
  window.addEventListener("hashchange", route);
  route();
})();

// ---------- helpers ----------
function firstIdxAtOrAfter(ms) {
  let lo = 0, hi = N;
  while (lo < hi) { const mid = (lo + hi) >> 1; (T[mid] < ms) ? lo = mid + 1 : hi = mid; }
  return lo;
}
function rangeStartIdx(days) {
  return days ? firstIdxAtOrAfter(T[N - 1] - days * DAY_MS) : 0;
}
function coverNode(art, label, cls) {
  if (art) {
    const img = el("img", "cover" + (cls ? " " + cls : ""));
    img.src = "artwork/" + art;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => {
      img.replaceWith(el("div", "cover ph" + (cls ? " " + cls : ""), (label || "?").slice(0, 1).toUpperCase()));
    }, { once: true });
    return img;
  }
  return el("div", "cover ph" + (cls ? " " + cls : ""), (label || "?").slice(0, 1).toUpperCase());
}
// ---------- YouTube ----------
// songs.json carries a video id per song, resolved offline by
// scripts/fetch_youtube.py and correctable by hand in youtube/links.tsv. Songs
// that matched nothing fall back to a search URL: still one click from the
// right video, and it can't rot the way a stored id can.
function ytHref(sid) {
  const [artist, song, , , vid] = SONGS[sid];
  return vid
    ? `https://www.youtube.com/watch?v=${vid}`
    : `https://www.youtube.com/results?search_query=${encodeURIComponent(artist + " " + song)}`;
}
function ytAnchor(cls) {
  const a = el("a", cls);
  a.target = "_blank";
  // Without noopener the opened tab gets a handle back to this one.
  a.rel = "noopener noreferrer";
  return a;
}
function playGlyph() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M8 5.5v13l11-6.5z");
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}
// The button under the title: the page's one outbound action.
function ytButton(sid) {
  const [artist, song, , , vid] = SONGS[sid];
  const a = ytAnchor("ytbtn" + (vid ? "" : " guess"));
  a.href = ytHref(sid);
  a.append(playGlyph(), el("span", null, vid ? "Play on YouTube" : "Find it on YouTube"));
  a.title = vid
    ? `Opens “${song}” by ${artist} on YouTube in a new tab`
    : `No video was matched to this title — opens a YouTube search in a new tab`;
  return a;
}
// The cover art doubles as the play control, but only when there is a real
// video behind it. Making a search look like a play button would promise
// something the link can't keep.
function coverPlay(sid, art, label, cls) {
  const cover = coverNode(art, label, cls);
  if (!SONGS[sid][4]) return cover;
  const wrap = ytAnchor("coverplay");
  wrap.href = ytHref(sid);
  wrap.setAttribute("aria-label", `Play “${SONGS[sid][1]}” on YouTube`);
  const badge = el("span", "playbadge");
  badge.append(playGlyph());
  wrap.append(cover, badge);
  return wrap;
}

// ---------- rotation windows ----------
// Around Christmas the station swaps in a different playlist. These mirror the
// functions of the same names in build.py, so a pool computed here and one
// computed there always mean the same thing: "in rotation" is judged on the
// holiday playlist while it runs, and on regular days, stepping over the
// holidays, the rest of the year. Windows include both ends.
const takeoverAt = ms => TAKEOVERS.find(t => ms >= t.a && ms <= t.b);
function regularStart(end, days) {
  let start = end - days * DAY_MS;
  for (let i = TAKEOVERS.length - 1; i >= 0; i--) {
    const { a, b } = TAKEOVERS[i];
    if (a >= end) continue;
    if (b <= start) break;
    start -= b - a;
  }
  return start;
}
const scaledMin = days =>
  Math.max(1, Math.floor(META.rotation.base_min_plays * days / META.rotation.base_days + 0.5));
function rotationWindow(end) {
  const days = META.rotation.base_days, t = takeoverAt(end);
  if (!t) return { from: regularStart(end, days), to: end, holiday: false, days };
  const from = Math.max(t.a, end - days * DAY_MS);
  return { from, to: end, holiday: true, days: Math.max(1, (end - from) / DAY_MS) };
}
// The window before a given one: last year's holiday playlist, or the 28
// regular days before these.
function windowBefore(w) {
  if (!w.holiday) return { from: regularStart(w.from, w.days), to: w.from - 60000,
                           holiday: false, days: w.days };
  const i = TAKEOVERS.indexOf(takeoverAt(w.to));
  return i > 0 ? rotationWindow(TAKEOVERS[i - 1].b) : null;
}
function countsIn(w) {
  const counts = new Int32Array(SONGS.length);
  if (!w) return counts;
  for (let i = firstIdxAtOrAfter(w.from); i < N && T[i] <= w.to; i++)
    if (w.holiday || !takeoverAt(T[i])) counts[SID[i]]++;
  return counts;
}
const dayName = iso => new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" })
  .format(new Date(iso + "T12:00:00"));
// Hours to the nearest whole one, for the repeat floor.
const floorHours = m => `${Math.round(m / 60)} hours`;

// ---------- per-song stats ----------
// Windows are measured back from the last logged play, not from wall-clock
// now, so a stale build reports "this week" against the week it actually has.
function computeSongStats() {
  const M = SONGS.length;
  S_FIRST = new Float64Array(M);
  S_LAST = new Float64Array(M);
  S_N7 = new Int32Array(M); S_N30 = new Int32Array(M); S_N90 = new Int32Array(M);
  PREV_SAME = new Int32Array(N).fill(-1);

  // Position in the all-time chart. songs.json arrives ordered by total plays
  // desc, so the index is already the ordinal — but the tail is a block of
  // songs on one play apiece, and numbering those in whatever order the
  // artist/title tie-break landed reads as precision the data hasn't got.
  // Equal play counts share a place, and the next distinct count resumes at
  // its own index, so the last place is lower than the number of songs by the
  // size of the tie sitting on it.
  S_RANK = new Int32Array(M);
  for (let i = 0; i < M; i++)
    S_RANK[i] = (i > 0 && SONGS[i][3] === SONGS[i - 1][3]) ? S_RANK[i - 1] : i + 1;

  const end = T[N - 1];
  const win = rotationWindow(end);
  S_NWIN = countsIn(win);
  S_NPREV = countsIn(windowBefore(win));
  S_NREG = win.holiday ? countsIn(rotationWindow(takeoverAt(end).a - 60000)) : null;
  const c7 = end - 7 * DAY_MS, c30 = end - 30 * DAY_MS, c90 = end - 90 * DAY_MS;
  const lastIdx = new Int32Array(M).fill(-1);

  for (let i = 0; i < N; i++) {
    const s = SID[i], t = T[i];
    if (lastIdx[s] < 0) S_FIRST[s] = t; else PREV_SAME[i] = lastIdx[s];
    lastIdx[s] = i;
    S_LAST[s] = t;
    if (t >= c90) S_N90[s]++;
    if (t >= c30) S_N30[s]++;
    if (t >= c7) S_N7[s]++;
  }
}

// The same thresholds build.py uses for the rotation pool, so a song's badge
// can never disagree with the tier it appears under.
const STATUSES = [
  ["in", "In rotation", "at least 3 plays in the last four weeks"],
  ["paused", "Paused for the holidays", "in the regular rotation, which stops while the holiday playlist runs"],
  ["fading", "Just dropped", "was in rotation last month, isn't now"],
  ["seasonal", "Seasonal", "holiday music, not in rotation at the moment"],
  ["recurrent", "Recurrent", "still turns up, but below rotation pace"],
  ["dormant", "Dormant", "nothing in 90 days"],
];
function statusOf(sid) {
  const rot = META.rotation;
  if (S_NWIN[sid] >= rot.min_plays) return "in";
  if (IS_HOLIDAY.has(sid)) return "seasonal";
  if (rot.holiday) {
    if (S_NREG[sid] >= rot.base_min_plays) return "paused";
  } else if (S_NPREV[sid] >= rot.base_min_plays) return "fading";
  return S_N90[sid] > 0 ? "recurrent" : "dormant";
}
function statusNote(k) {
  if (k === "in" && META.rotation.holiday) return "on the holiday playlist that's running now";
  if (k === "in" && META.rotation.skips_holiday)
    return "at least 3 plays in the last four weeks of regular programming";
  return STATUSES.find(s => s[0] === k)[2];
}
const statusLabel = k => STATUSES.find(s => s[0] === k)[1];

// ---------- headline stats + findings ----------
function renderStatLine() {
  const since = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
    .format(new Date(META.first_day + "T12:00:00"));
  $("#statLine").textContent =
    `${fmtInt(META.total_plays)} plays · ${fmtInt(META.n_songs)} songs · ` +
    `${fmtInt(META.n_artists)} artists · tracking since ${since}`;
  $("#updatedLine").textContent =
    `${META.first_day} → ${META.last_day} · rebuilt ${dateFmt.format(new Date(META.generated_at))}`;
}

// The point of the strip: give someone a reason to keep scrolling to the
// reverse-engineering section, which is the part of this that doesn't exist
// anywhere else. Each item is a link to the analysis it came from.
function renderFindings() {
  const rot = META.rotation, dn = rot.daynight;
  const locked = (dn.n_night + dn.n_day) / Math.max(1, dn.n_tested);
  const lastMonth = META.trends[META.trends.length - 2] || META.trends[META.trends.length - 1];
  const items = [
    [fmtInt(rot.pool_size), rot.holiday ? "songs on the holiday playlist running right now"
      : "songs in rotation right now", "#rotationSection"],
    rot.holiday
      ? [fmtInt(rot.n_paused), "regular songs on pause since " +
         dayName(TAKEOVERS[TAKEOVERS.length - 1].from), "#seasonNote"]
      : [`+${rot.n_entered} / −${rot.n_left}`,
         `swapped in and out in ${rot.window_days} days` +
         (rot.skips_holiday ? ", holidays aside" : ""), "#enteredList"],
    [pct(locked), "of " + (rot.holiday ? "regular " : "") +
      "songs lean clearly towards day or night", "#dnSub"],
    [pct(lastMonth[3]), "of airtime came from 50 songs last month" +
      (lastMonth[5] > 0.5 ? ", when the holiday playlist was on" : ""), "#tierRows"],
  ];
  const rec = META.recurrence;
  if (rec && rec.p1)
    items.splice(2, 0, [`${Math.round(rec.p1 / 60)} hours`,
      rot.holiday && META.holiday.regular_floor
        ? "is the shortest the station will wait before repeating a holiday song, against " +
          `${floorHours(META.holiday.regular_floor)} on the regular playlist`
        : "is the shortest the station will wait before playing a song again, its one hard rule",
      "#recurWrap"]);
  const sil = META.silence;
  if (sil && sil.shows) {
    const m = sil.shows.match;
    items.push([pct(m.show_hours_off / m.show_hours_total),
      "of the station's live-show hours carry no music in the log, and the grid lines up " +
      "with its published schedule", "#silenceWrap"]);
  }
  const wrap = $("#findings");
  const cols = findingCols(items.length);
  wrap.style.setProperty("--fcols", cols);
  wrap.style.setProperty("--flast", cols - (items.length % cols || cols) + 1);
  wrap.replaceChildren();
  for (const [value, label, href] of items) {
    const a = el("a", "finding");
    a.href = href;
    a.append(el("span", "fv", value), el("span", "fl", label));
    wrap.append(a);
  }
}

// The item count moves as findings come and go, so pick a column count that
// divides it evenly where one exists; otherwise the last card widens to cover
// the leftover cells rather than leaving holes in the row.
function findingCols(n) {
  if (n <= 5) return n;
  for (const c of [5, 4, 3]) if (n % c === 0) return c;
  return 4;
}

// ---------- recently played ----------
// A plain recently-played list is the one thing this dataset makes ordinary.
// The repeat count is what a listener actually wonders — "didn't I just hear
// this?" — and it's the cheapest way in to the rest of the analysis.
function renderRecent() {
  const strip = $("#recentStrip");
  for (let i = N - 1; i >= Math.max(0, N - 100); i--) {
    const sid = SID[i];
    const [artist, song, art] = SONGS[sid];
    const b = el("button", "play-tile");
    b.dataset.sid = sid;
    b.append(coverNode(art, song));
    b.append(el("div", "t1", song), el("div", "t2", artist), el("div", "t3", agoLabel(T[i])));

    const n7 = S_N7[sid];
    b.append(el("div", "t4", n7 > 1 ? `${n7}× this week` : "once this week"));
    const prev = PREV_SAME[i];
    b.title = prev >= 0
      ? `${song} by ${artist}\nPreviously played ${fmtDur(T[i] - T[prev])} earlier · ` +
        `${n7} time${n7 === 1 ? "" : "s"} in the last 7 days`
      : `${song} by ${artist}\nFirst time in the log`;
    strip.append(b);
  }
}
function agoLabel(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 60) return `${mins}m ago`;
  if (mins < 36 * 60) return `${Math.round(mins / 60)}h ago`;
  return dateFmt.format(new Date(ms));
}

// ---------- top lists + heatmap (scoped by range chips) ----------
// Marks the chip matching the current value and clears the rest. Called on
// every click and once at boot, so a restored URL lights up the right chip.
function syncChips(root, attr, value) {
  for (const c of root.querySelectorAll(".chip"))
    c.setAttribute("aria-pressed", String(c.dataset[attr] === String(value)));
}
function initRangeFilters() {
  syncChips($("#rangeFilters"), "days", rangeDays);
  $("#rangeFilters").addEventListener("click", e => {
    const btn = e.target.closest(".chip"); if (!btn) return;
    rangeDays = +btn.dataset.days;
    syncChips($("#rangeFilters"), "days", rangeDays);
    topLimit = 15;
    renderTopSection();
    writeURL();
  });
  for (const btn of [$("#moreSongs"), $("#moreArtists")])
    btn.addEventListener("click", () => { topLimit += 50; renderTopSection(); });
}
function renderTopSection() {
  const start = rangeStartIdx(rangeDays);
  const counts = new Map();
  for (let i = start; i < N; i++) counts.set(SID[i], (counts.get(SID[i]) || 0) + 1);

  const songRows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  renderRankList($("#topSongs"), songRows.slice(0, topLimit).map(([sid, n]) => ({
    sid, n, t1: SONGS[sid][1], t2: SONGS[sid][0], art: SONGS[sid][2],
  })));

  const byArtist = new Map();
  for (const [sid, n] of counts.entries()) {
    const a = SONGS[sid][0];
    const rec = byArtist.get(a) || { n: 0, best: sid, bestN: 0 };
    rec.n += n;
    if (n > rec.bestN) { rec.best = sid; rec.bestN = n; }
    byArtist.set(a, rec);
  }
  const artistRows = [...byArtist.entries()].sort((a, b) => b[1].n - a[1].n);
  renderRankList($("#topArtists"), artistRows.slice(0, topLimit).map(([name, rec]) => {
    const k = ARTISTS.get(name).ids.length;
    return { artist: name, n: rec.n, t1: name, t2: `${fmtInt(k)} song${k > 1 ? "s" : ""}`,
             art: SONGS[rec.best][2] };
  }));

  toggleMore($("#moreSongs"), songRows.length);
  toggleMore($("#moreArtists"), artistRows.length);
}
function toggleMore(btn, total) {
  btn.hidden = topLimit >= total;
  btn.textContent = `Show ${Math.min(50, total - topLimit)} more`;
}
function renderRankList(root, rows, opts) {
  const o = opts || {};
  root.replaceChildren();
  const max = o.max != null ? o.max : (rows.length ? Math.max(...rows.map(r => r.n)) : 1);
  rows.forEach((r, i) => {
    const b = el("button", "rankrow");
    if (r.artist) b.dataset.artist = r.artist; else b.dataset.sid = r.sid;
    const meta = el("div", "meta");
    meta.append(el("div", "t1", r.t1));
    if (r.t2 !== "") meta.append(el("div", "t2", r.t2));
    const bar = el("div", "bar");
    bar.style.width = `${Math.max(2, (r.n / max) * 100)}%`;
    const rk = r.rank != null ? fmtInt(r.rank)
             : String(o.startRank ? o.startRank + i : i + 1);
    // The unit rides in its own span so a narrow screen can drop it and give
    // the width back to the title, which is the part worth reading.
    const nEl = el("span", "n", r.nLabel != null ? r.nLabel : fmtInt(r.n));
    if (r.nUnit) nEl.append(el("span", "nunit", r.nUnit));
    b.append(el("span", "rk", rk), coverNode(r.art, r.t1), meta, nEl, bar);
    root.append(b);
  });
}

const hourLabel = h => h === 0 ? "12a" : h < 12 ? `${h}a` : h === 12 ? "12p" : `${h - 12}p`;
const andList = xs => xs.length < 2 ? xs.join("")
  : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

// ---------- daily chart ----------
function renderDaily() {
  const byDay = new Map();
  for (let i = 0; i < N; i++) byDay.set(LDAY[i], (byDay.get(LDAY[i]) || 0) + 1);
  const d0 = LDAY[0], d1 = LDAY[N - 1];
  const days = [], vals = [];
  for (let d = d0; d <= d1; d++) { days.push(d); vals.push(byDay.get(d) || 0); }

  const W = 900, H = 240, left = 42, right = 10, top = 12, bottom = 26;
  const iw = W - left - right, ih = H - top - bottom;
  const maxV = Math.ceil(Math.max(...vals) / 100) * 100;
  const x = i => left + (i / (days.length - 1)) * iw;
  const y = v => top + ih - (v / maxV) * ih;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": "Plays per day over the full history" });

  // gap bands first (under everything)
  for (const [ga, gb] of META.gaps) {
    const gi = dayKeyOf(ga) - d0, gj = dayKeyOf(gb) - d0 + 1;
    if (gj < 0 || gi > days.length) continue;
    svg.append(svgEl("rect", { x: x(Math.max(0, gi)), y: top,
      width: Math.max(2, x(Math.min(days.length - 1, gj)) - x(Math.max(0, gi))),
      height: ih, fill: "var(--gap-band)" }));
  }
  for (let v = 0; v <= maxV; v += 100) {
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y(v), y2: y(v), class: v === 0 ? "axis-line" : "grid-line" }));
    if (v > 0) svg.append(svgText(left - 6, y(v) + 4, String(v), "end"));
  }
  let lastMonth = -1;
  days.forEach((d, i) => {
    const dt = dateFromKey(d);
    if (dt.getUTCDate() <= 3 && dt.getUTCMonth() !== lastMonth && dt.getUTCMonth() % 3 === 0) {
      lastMonth = dt.getUTCMonth();
      svg.append(svgText(x(i), H - 8, keyMonthFmt.format(dt), "middle"));
    }
  });

  let areaPath = `M ${x(0)} ${y(0)}`, linePath = "";
  vals.forEach((v, i) => {
    areaPath += ` L ${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
    linePath += `${i ? " L" : "M"} ${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
  });
  areaPath += ` L ${x(days.length - 1)} ${y(0)} Z`;
  svg.append(svgEl("path", { d: areaPath, fill: "var(--series-1-wash)" }));
  svg.append(svgEl("path", { d: linePath, fill: "none", stroke: "var(--series-1)",
    "stroke-width": 1.6, "stroke-linejoin": "round", "stroke-linecap": "round" }));

  const cross = svgEl("line", { y1: top, y2: top + ih, stroke: "var(--baseline)", "stroke-width": 1, visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, fill: "var(--series-1)", stroke: "var(--surface-1)", "stroke-width": 2, visibility: "hidden" });
  svg.append(cross, dot);
  $("#dailyWrap").replaceChildren(svg);

  svg.addEventListener("pointermove", ev => {
    const r = svg.getBoundingClientRect();
    const px = (ev.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(days.length - 1, Math.round((px - left) / iw * (days.length - 1))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i));
    cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(vals[i]));
    dot.setAttribute("visibility", "visible");
    showTip(ev, `${fmtInt(vals[i])} plays`, keyDateFmt.format(dateFromKey(days[i])));
  });
  svg.addEventListener("pointerleave", () => {
    cross.setAttribute("visibility", "hidden");
    dot.setAttribute("visibility", "hidden");
    hideTip();
  });

  // monthly table twin
  const byMonth = new Map();
  days.forEach((d, i) => {
    const dt = dateFromKey(d);
    const k = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    byMonth.set(k, (byMonth.get(k) || 0) + vals[i]);
  });
  const tbl = el("table", "tbl");
  const hr = el("tr"); hr.append(el("th", null, "Month"), el("th", null, "Plays")); tbl.append(hr);
  for (const [k, v] of byMonth) {
    const tr = el("tr"); tr.append(el("td", null, k), el("td", null, fmtInt(v))); tbl.append(tr);
  }
  $("#dailyTable").replaceChildren(tbl);
}
function dayKeyOf(iso) {
  const [yy, mm, dd] = iso.split("-").map(Number);
  return Math.round(new Date(yy, mm - 1, dd).getTime() / DAY_MS);
}

// ---------- personal wrapped ----------
// from/to are half-hour slots (0–47). A "to" earlier than "from" wraps past
// midnight; the post-midnight tail is attributed to the day the shift started.
// `range` is a trailing day count (0 = all time) or the string "custom", in
// which case mFrom/mTo are the inclusive "YYYY-MM" bounds of the window.
const wrapState = { days: new Set([0, 1, 2, 3, 4]), from: 18, to: 34, range: 365,
                    mFrom: null, mTo: null };
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthKeyOf = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
// Month bounds are read in local time, like LSLOT and LDOW, so "March" means
// the reader's March rather than a UTC one shifted by their offset.
const monthStartMs = k => { const [y, m] = k.split("-").map(Number); return new Date(y, m - 1, 1).getTime(); };
const monthAfterMs = k => { const [y, m] = k.split("-").map(Number); return new Date(y, m, 1).getTime(); };
const monthLabel = k => monthPickFmt.format(new Date(monthStartMs(k)));
// Every month the log actually covers, so the pickers can't offer an empty one.
function loggedMonths() {
  const last = monthKeyOf(T[N - 1]);
  const d = new Date(T[0]);
  const cur = new Date(d.getFullYear(), d.getMonth(), 1);
  const out = [];
  for (;;) {
    const k = monthKeyOf(cur.getTime());
    out.push(k);
    if (k === last || out.length > 1200) break;
    cur.setMonth(cur.getMonth() + 1);
  }
  return out;
}
// The one place the range control becomes a window: a half-open [start, end)
// pair of indexes into the play arrays, plus the wall-clock bounds the show
// hours need. Bounds picked backwards are read in the order that makes sense
// rather than silently yielding nothing.
function wrapWindow() {
  if (wrapState.range !== "custom")
    return { start: rangeStartIdx(wrapState.range), end: N,
             fromMs: wrapState.range ? T[N - 1] - wrapState.range * DAY_MS : -Infinity,
             toMs: Infinity };
  let a = wrapState.mFrom, b = wrapState.mTo;
  if (a > b) [a, b] = [b, a];
  const fromMs = monthStartMs(a), toMs = monthAfterMs(b);
  return { start: firstIdxAtOrAfter(fromMs), end: firstIdxAtOrAfter(toMs), fromMs, toMs };
}
// The one definition of "your hours", shared by the song counts and the show
// hours so the two can never disagree about what the shift covers. An overnight
// range (to < from) attributes its post-midnight tail to the day the shift
// started, which is what the day chips mean.
function inShift(slot, dow) {
  const { days, from, to } = wrapState;
  if (to > from) return days.has(dow) && slot >= from && slot < to;
  if (to < from) return (slot >= from && days.has(dow)) ||
                        (slot < to && days.has((dow + 6) % 7));
  return days.has(dow);   // from == to → the whole day
}
const slotLabel = s => {
  const h = s >> 1, m = s & 1 ? "30" : "00";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m}${h < 12 ? "a" : "p"}`;
};
function initWrapped() {
  const btns = $("#dayBtns");
  DOW_LABELS.forEach((d, i) => {
    const b = el("button", "daybtn", d.slice(0, 2));
    b.setAttribute("aria-pressed", wrapState.days.has(i));
    b.addEventListener("click", () => {
      wrapState.days.has(i) ? wrapState.days.delete(i) : wrapState.days.add(i);
      b.setAttribute("aria-pressed", wrapState.days.has(i));
      renderWrapped();
      writeURL();
    });
    btns.append(b);
  });
  const from = $("#hourFrom"), to = $("#hourTo");
  for (let s = 0; s < 48; s++) {
    from.append(new Option(slotLabel(s), s, s === wrapState.from, s === wrapState.from));
    to.append(new Option(slotLabel(s), s, s === wrapState.to, s === wrapState.to));
  }
  from.addEventListener("change", () => { wrapState.from = +from.value; renderWrapped(); writeURL(); });
  to.addEventListener("change", () => { wrapState.to = +to.value; renderWrapped(); writeURL(); });

  // Custom range: one option per month the log covers, so the pickers can only
  // ever name a window that has something in it. The end defaults to the month
  // the log is in now and the start to a year before that, which is the "last
  // year" preset the reader was most likely looking at when they switched.
  const months = loggedMonths();
  const mFrom = $("#wrapMonthFrom"), mTo = $("#wrapMonthTo");
  const clamp = k => (k && months.includes(k)) ? k : null;
  wrapState.mTo = clamp(wrapState.mTo) || months[months.length - 1];
  wrapState.mFrom = clamp(wrapState.mFrom) ||
    months[Math.max(0, months.indexOf(wrapState.mTo) - 11)];
  for (const k of months) {
    mFrom.append(new Option(monthLabel(k), k, k === wrapState.mFrom, k === wrapState.mFrom));
    mTo.append(new Option(monthLabel(k), k, k === wrapState.mTo, k === wrapState.mTo));
  }
  const syncRangeUI = () => {
    $("#wrapMonths").hidden = wrapState.range !== "custom";
    $("#wrapRange").value = String(wrapState.range);
  };
  mFrom.addEventListener("change", () => { wrapState.mFrom = mFrom.value; renderWrapped(); writeURL(); });
  mTo.addEventListener("change", () => { wrapState.mTo = mTo.value; renderWrapped(); writeURL(); });
  $("#wrapRange").addEventListener("change", e => {
    wrapState.range = e.target.value === "custom" ? "custom" : +e.target.value;
    syncRangeUI(); renderWrapped(); writeURL();
  });

  initShareLink();
  syncRangeUI();
  renderWrapped();
}

// writeURL() omits any dial sitting at its default, so the address bar for a
// default shift is a bare URL that doesn't even name this section — fine as
// state, useless as a link somebody sends. The share button builds its own:
// all three dials stated outright, plus the anchor, and nothing from the other
// sections' dials, which have no bearing on a shift.
function shiftLink() {
  const p = new URLSearchParams();
  for (const k of ["shift", "days", "over"]) p.set(k, String(URLSTATE[k].get()));
  return location.origin + location.pathname + "?" + p + "#wrappedSection";
}
function initShareLink() {
  const btn = $("#wrapShare");
  const label = btn.textContent;
  let revert = null;
  btn.addEventListener("click", async () => {
    const url = shiftLink();
    let ok = true;
    try {
      // Racing a timer, because a document that has lost focus or visibility
      // leaves writeText() pending rather than rejecting — and a promise that
      // never settles is a button that never answers.
      await Promise.race([
        navigator.clipboard.writeText(url),
        new Promise((_, rej) => setTimeout(rej, 1200, new Error("clipboard stalled"))),
      ]);
    } catch {
      // No clipboard: an insecure origin, a browser that withholds it, or the
      // stall above. The old hidden-textarea trick still works in all three.
      const ta = el("textarea");
      ta.value = url;
      ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
      document.body.append(ta);
      ta.select();
      try { ok = document.execCommand("copy"); } catch { ok = false; }
      ta.remove();
    }
    // A button that says "copied" when it didn't is worse than one that admits
    // it, so the reader gets the URL to copy by hand instead.
    btn.textContent = ok ? "Link copied" : "Press Ctrl/Cmd-C";
    btn.classList.toggle("copied", ok);
    clearTimeout(revert);
    revert = setTimeout(() => { btn.textContent = label; btn.classList.remove("copied"); }, 2200);
  });
}
function renderWrapped() {
  const win = wrapWindow();
  const { start, end } = win;
  const included = i => inShift(LSLOT[i], LDOW[i]);
  const counts = new Map();
  let total = 0;
  for (let i = start; i < end; i++) {
    if (!included(i)) continue;
    counts.set(SID[i], (counts.get(SID[i]) || 0) + 1);
    total++;
  }
  const hrs = Math.round(total * 3.6 / 60); // ~3.6 min per logged song
  const sum = $("#wrapSummary");
  sum.replaceChildren();
  const mk = (v, c) => { const d = el("div"); d.append(el("div", "big", v), el("div", "cap", c)); return d; };
  sum.append(mk(fmtInt(total), "songs played at you"),
             mk(fmtInt(counts.size), "distinct songs"),
             mk(`~${fmtInt(hrs)}h`, "of Walmart Radio"));

  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  renderRankList($("#wrapSongs"), top.slice(0, 10).map(([sid, n]) => ({
    sid, n, t1: SONGS[sid][1], t2: SONGS[sid][0], art: SONGS[sid][2] })));
  const byArtist = new Map();
  for (const [sid, n] of counts.entries()) {
    const a = SONGS[sid][0];
    const rec = byArtist.get(a) || { n: 0, best: sid, bestN: 0 };
    rec.n += n; if (n > rec.bestN) { rec.best = sid; rec.bestN = n; }
    byArtist.set(a, rec);
  }
  const artistTop = [...byArtist.entries()].sort((a, b) => b[1].n - a[1].n);
  renderRankList($("#wrapArtists"), artistTop.slice(0, 10)
    .map(([name, rec]) => ({ artist: name, n: rec.n, t1: name, t2: "", art: SONGS[rec.best][2] })));

  if (total) {
    const [topArtist, topRec] = artistTop[0];
    const k = ARTISTS.get(topArtist).ids.filter(id => counts.has(id)).length;
    $("#wrapLede").textContent =
      `You would have heard “${SONGS[top[0][0]][1]}” about ${fmtInt(top[0][1])} times, and ` +
      `${topArtist} ${fmtInt(topRec.n)} times across ${k} of their songs.`;
  } else {
    $("#wrapLede").textContent = "No plays logged in those hours. Try widening the range.";
  }

  renderWrapShows(win);
  renderWrapSkew(counts, total, win);
  renderWrapVersus(counts, total, win);
}

// Counts alone don't land — "you heard Flowers 212 times" is a number, but
// "your hours get it 2.7× more than everyone else's" is a fact about your
// shift. Same for the inverse: the hit the whole country knows that your shift
// somehow never met.
function renderWrapVersus(counts, total, { start, end }) {
  const root = $("#wrapVersus");
  root.replaceChildren();
  if (!total) return;

  const rest = new Map();
  let restTotal = 0;
  for (let i = start; i < end; i++) {
    const sid = SID[i];
    if (inShift(LSLOT[i], LDOW[i])) continue;
    rest.set(sid, (rest.get(sid) || 0) + 1);
    restTotal++;
  }
  if (!restTotal) return;

  const card = (kind, eyebrow, sid, big, note) => {
    const c = el("button", "card vs " + kind);
    c.dataset.sid = sid;
    c.append(el("div", "vseyebrow", eyebrow));
    const row = el("div", "vsrow");
    row.append(coverNode(SONGS[sid][2], SONGS[sid][1]));
    const t = el("div");
    t.append(el("div", "vstitle", SONGS[sid][1]), el("div", "vsartist", SONGS[sid][0]));
    row.append(t);
    c.append(row, el("div", "vsbig", big), el("div", "vsnote", note));
    return c;
  };

  // Theme song: biggest over-representation on your hours, with enough plays
  // behind it that the ratio isn't noise.
  let theme = null;
  for (const [sid, n] of counts) {
    if (n < 8) continue;
    const theirs = (rest.get(sid) || 0) / restTotal;
    if (theirs <= 0) continue;
    const ratio = (n / total) / theirs;
    if (!theme || ratio > theme.ratio) theme = { sid, n, ratio };
  }
  if (theme)
    root.append(card("up", "Your shift's theme song", theme.sid,
      `${theme.ratio.toFixed(1)}× more often`,
      `${fmtInt(theme.n)} plays on your hours. The rest of the week hears it a fraction ` +
      `as much, so this one is yours.`));

  // The one you escaped: heavily played overall, hardly ever on your hours.
  // Ranked on how many plays you missed, so it is a song worth having missed.
  let escaped = null;
  for (const [sid, n] of rest) {
    if (n < 30) continue;
    const mine = counts.get(sid) || 0;
    const expected = (n / restTotal) * total;
    if (mine >= expected * 0.35) continue;
    const missed = expected - mine;
    if (!escaped || missed > escaped.missed) escaped = { sid, mine, n, missed };
  }
  if (escaped)
    root.append(card("down", "The song you somehow escaped", escaped.sid,
      escaped.mine ? `only ${fmtInt(escaped.mine)} on your hours` : "never once on your hours",
      `${fmtInt(escaped.n)} plays during everyone else's. On your hours you would have ` +
      `expected about ${fmtInt(Math.round(escaped.mine + escaped.missed))}.`));

  // And the single interpretable answer to "is my Walmart different?" — how
  // much of the station's own top 100 your hours actually share.
  const topOf = (map, k) => new Set([...map.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, k).map(e => e[0]));
  const k = 100;
  const mineTop = topOf(counts, k), restTop = topOf(rest, k);
  if (mineTop.size >= 20) {
    let shared = 0;
    for (const sid of mineTop) if (restTop.has(sid)) shared++;
    const share = shared / mineTop.size;
    const d = el("div", "card vs neutral");
    d.append(el("div", "vseyebrow", "How different is your Walmart?"),
             el("div", "vsbig", pct(share)),
             el("div", "vsnote",
               `of your ${fmtInt(mineTop.size)} most-played songs are also in the top ` +
               `${fmtInt(restTop.size)} for the rest of the week. ` +
               (share > 0.8
                 ? "Mostly the same station, then. Your hours are not unusual ones."
                 : share > 0.6
                   ? "A clear majority overlaps, but a real slice of your shift is its own thing."
                   : "Less than two thirds. Your hours really are a different station.")));
    root.append(d);
  }
}

// The shows are the one part of a shift nobody has a play count for — the log
// holds no music inside their hours. Same selection as everything else in this
// section, measured in quarter-hours because a listener's slot boundaries are
// half-hours and every real timezone offset divides into 15.
let SHOW_OCC = null;
function showOccurrences() {
  if (SHOW_OCC) return SHOW_OCC;
  const sh = META.silence && META.silence.shows;
  if (!sh || !sh.dt.length) return (SHOW_OCC = []);
  const out = [];
  let t = sh.t0;
  for (let i = 0; i < sh.dt.length; i++) {
    t += sh.dt[i];
    out.push([t * 60000, sh.mins[i], sh.s[i]]);
  }
  return (SHOW_OCC = out);
}
function renderWrapShows({ fromMs, toMs }) {
  const block = $("#wrapShowsBlock");
  const occ = showOccurrences();
  if (!occ.length) { block.hidden = true; return; }
  block.hidden = false;

  const names = META.silence.shows.names;
  const mins = new Array(names.length).fill(0);
  const hit = ms => {
    const d = new Date(ms);
    return inShift(d.getHours() * 2 + (d.getMinutes() >= 30 ? 1 : 0), (d.getDay() + 6) % 7);
  };
  for (const [start, len, show] of occ) {
    if (start + len * 60000 <= fromMs || start >= toMs) continue;
    // Sample the middle of each quarter-hour: the shift boundaries are
    // half-hours and every real UTC offset is a multiple of 15 minutes, so no
    // quarter is ever split and the total is exact rather than approximate.
    // A show straddling either edge counts only the quarters inside the window.
    for (let q = 0; q < len; q += 15) {
      const at = start + q * 60000 + 450000;
      if (at >= fromMs && at < toMs && hit(at)) mins[show] += 15;
    }
  }

  const totalH = mins.reduce((a, b) => a + b, 0) / 60;
  $("#wrapShowsSub").textContent = totalH
    ? `About ${fmtInt(Math.round(totalH))} hours of live radio inside those hours. No music ` +
      `is logged during the shows, so none of it shows up in the counts above. Ended ` +
      `${META.silence.changeover}.`
    : `None. The live shows ran until ${META.silence.changeover}, outside the window ` +
      `you have picked, or outside the hours you work.`;

  const root = $("#wrapShows");
  root.replaceChildren();
  // A show your shift never once caught is as much a fact about the shift as
  // one it sat through 400 hours of, so all three always appear.
  names.forEach((name, i) => {
    const card = el("div", "showcard");
    card.style.borderLeftColor = SHOW_COLORS[i];
    card.append(el("div", "sname", name),
                el("div", "shrs", `${fmtInt(Math.round(mins[i] / 60))} hours`),
                el("div", "syrs", mins[i] ? "sat through" : "never caught it"));
    root.append(card);
  });
}

// Because dayparting is real, a given shift doesn't just hear less of the
// station — it hears a different station. This is the comparison that shows it:
// each song's share of your hours against its share of everyone else's.
function renderWrapSkew(counts, total, { start, end }) {
  const root = $("#wrapSkew");
  const rest = new Map();
  let restTotal = 0;
  for (let i = start; i < end; i++) { rest.set(SID[i], (rest.get(SID[i]) || 0) + 1); restTotal++; }

  const rows = [];
  for (const [sid, n] of counts) {
    if (n < 8) continue;   // below this, the ratio is noise dressed up as a finding
    const mine = n / total;
    const theirs = (rest.get(sid) - n) / Math.max(1, restTotal - total);
    if (theirs <= 0) continue;
    rows.push({ sid, n, ratio: mine / theirs });
  }
  rows.sort((a, b) => b.ratio - a.ratio);

  $("#wrapSkewSub").textContent = rows.length
    ? `How much more often your hours got each song than the rest of the week did. ` +
      `Anything near 1× is just the station. The top of this list is your shift.`
    : `Not enough plays in those hours to compare against the rest of the week.`;

  renderRankList(root, rows.slice(0, 8).map(r => ({
    sid: r.sid, n: r.ratio, t1: SONGS[r.sid][1],
    t2: `${SONGS[r.sid][0]} · ${fmtInt(r.n)} plays on your hours`,
    art: SONGS[r.sid][2], nLabel: `${r.ratio.toFixed(1)}×` })));
  if (!rows.length) root.replaceChildren();
}

// ---------- one day view ----------
// A silence this long is never one track running over; on this stream it is
// either the logger dropping out or a stretch of non-music programming. Either
// way it's the kind of thing you only see by reading a day in order.
const DAY_QUIET_MIN = 45 * 60000;
// "Didn't that just play?" — the threshold below which a repeat is surprising.
const QUICK_RETURN_MS = 4 * 3600000;

// Reading a day in order is where the programme grid becomes obvious, so name
// the blocks in place rather than leaving the reader with an unexplained hole.
const ctParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", hourCycle: "h23" });
function scheduledBreak(from, to) {
  const s = META.silence;
  if (!s || !s.blocks.length) return null;
  const at = ms => {
    const p = ctParts.formatToParts(new Date(ms));
    const g = t => p.find(x => x.type === t).value;
    return { day: `${g("year")}-${g("month")}-${g("day")}`, hour: +g("hour") };
  };
  // The gap opens with the last song logged before the break and closes with
  // the first one after, both a few minutes outside it, so the hours that are
  // actually empty are the ones half an hour inside each end.
  const a = at(from + 1800000), b = at(to - 1800000);
  if (s.changeover && a.day >= s.changeover) return null;
  const dow = (new Date(a.day + "T12:00:00").getDay() + 6) % 7;
  const hit = s.blocks.filter(x =>
    x.to > a.hour && x.from <= b.hour &&
    !(x.days === "weekdays" && dow > 4) && !(x.days === "weekends" && dow < 5));
  if (!hit.length) return null;
  // Adjacent blocks are listed separately when they differ by weekday (the
  // 6a hour runs every day, the 7a hour only Mon–Fri); on a day both apply,
  // what the listener met was one two-hour break. Non-adjacent ones mean the
  // silence swallowed a block and kept going, which is not a break.
  hit.sort((x, y) => x.from - y.from);
  if (hit.some((x, i) => i && x.from !== hit[i - 1].to)) return null;
  const lo = hit[0].from, hi = hit[hit.length - 1].to;
  // And it has to be about the right length. An outage that happens to start
  // inside a scheduled hour is still an outage.
  if (to - from > (hi - lo + 0.3) * 3600000) return null;
  const slot = `${hourLabel(lo)}–${hourLabel(hi % 24)} Central`;
  const show = (s.shows.per_show || []).find(x => x.slots.some(([f, t, days]) =>
    lo < t && hi > f && (days === "every day" || (days === "weekdays") === (dow < 5))));
  return show ? `${show.name}, ${slot}` : `the scheduled ${slot} break`;
}

function initDayView() {
  const pick = $("#dayPick");
  pick.min = isoLocal(new Date(T[0]));
  pick.max = isoLocal(new Date(T[N - 1]));
  // A ?date= from a shared link wins, as long as it is a day the log covers.
  pick.value = pendingDate && pendingDate >= pick.min && pendingDate <= pick.max
    ? pendingDate : pick.max;
  pick.addEventListener("change", () => { renderDayView(); writeURL(); });

  const step = n => {
    const iso = isoFromKey(dayKeyOf(pick.value) + n);
    if (iso < pick.min || iso > pick.max) return;
    pick.value = iso;
    renderDayView();
    writeURL();
  };
  $("#dayPrev").addEventListener("click", () => step(-1));
  $("#dayNext").addEventListener("click", () => step(1));
  $("#dayRandom").addEventListener("click", () => {
    // Pick from days that actually have plays, so "random" never lands in an
    // outage and looks broken.
    pick.value = isoFromKey(LDAY[Math.floor(Math.random() * N)]);
    renderDayView();
    writeURL();
  });
  renderDayView();
}
const isoLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// A day key is the epoch-day of a *local* calendar date, so it has to be read
// back with UTC getters — the same trap the daily chart hit. Doing this with
// local getters slips a day at negative offsets, which made Prev skip two days
// and Next do nothing at all.
const isoFromKey = k => {
  const d = dateFromKey(k);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-` +
         `${String(d.getUTCDate()).padStart(2, "0")}`;
};

function renderDayView() {
  const pick = $("#dayPick");
  const key = dayKeyOf(pick.value);
  const list = $("#dayList");
  list.replaceChildren();
  $("#dayPrev").disabled = isoFromKey(key - 1) < pick.min;
  $("#dayNext").disabled = isoFromKey(key + 1) > pick.max;

  const idx = [];
  for (let i = firstIdxAtOrAfter(key * DAY_MS - 14 * 3600000); i < N; i++) {
    if (LDAY[i] > key) break;
    if (LDAY[i] === key) idx.push(i);
  }
  if (!idx.length) {
    $("#daySummary").replaceChildren();
    list.append(el("p", "sub", "No plays recorded on this date. Likely a logger gap."));
    return;
  }

  const seen = new Map(), artistSeen = new Map();
  let repeats = 0, quiet = 0, quickest = null, debuts = 0, returns = 0;
  // Long enough that the song had genuinely gone away, rather than merely not
  // fitting into the last few days.
  const COMEBACK_DAYS = 60;

  idx.forEach((i, pos) => {
    const sid = SID[i], [artist, song, art] = SONGS[sid];

    if (pos) {
      const prev = T[idx[pos - 1]], gap = T[i] - prev;
      if (gap >= DAY_QUIET_MIN) {
        quiet++;
        const sched = scheduledBreak(prev, T[i]);
        list.append(el("div", "daygap", `${fmtDur(gap)} with nothing logged`
          + (sched ? ` (${sched})` : "")));
      }
    }

    const row = el("button", "dayrow");
    row.dataset.sid = sid;
    const meta = el("div", "meta");
    meta.append(el("span", null, song + " "), el("span", "a", "· " + artist));

    const prevPlay = seen.get(sid);
    if (prevPlay != null) {
      repeats++;
      const back = T[i] - prevPlay;
      if (quickest == null || back < quickest) quickest = back;
      const tag = el("span", "flag" + (back < QUICK_RETURN_MS ? " hot" : ""),
                     `again after ${fmtDur(back)}`);
      meta.append(tag);
    } else if (S_FIRST[sid] === T[i]) {
      // The first time this song ever appears in the log. Reading a day in
      // order is the only place you meet one of these as it happens.
      debuts++;
      meta.append(el("span", "flag new", "★ first time ever"));
    } else if (PREV_SAME[i] >= 0 && T[i] - T[PREV_SAME[i]] >= COMEBACK_DAYS * DAY_MS
               && !overlapsOutage(T[PREV_SAME[i]], T[i])) {
      // A genuine comeback, not us having missed the intervening plays.
      returns++;
      meta.append(el("span", "flag back",
        `↩ back after ${Math.round((T[i] - T[PREV_SAME[i]]) / DAY_MS)} days away`));
    } else if (artistSeen.has(artist)) {
      meta.append(el("span", "flag dim", `${artistSeen.get(artist) + 1}${nth(artistSeen.get(artist) + 1)} from ${artist}`));
    }
    seen.set(sid, T[i]);
    artistSeen.set(artist, (artistSeen.get(artist) || 0) + 1);

    row.append(el("time", null, timeFmt.format(new Date(T[i]))), coverNode(art, song), meta);
    list.append(row);
  });

  const bits = [
    `${fmtInt(idx.length)} plays`,
    `${fmtInt(seen.size)} distinct songs`,
    repeats ? `${fmtInt(repeats)} repeats` : "no repeats",
  ];
  if (quickest != null) bits.push(`quickest return ${fmtDur(quickest)}`);
  if (debuts) bits.push(`${fmtInt(debuts)} heard for the first time`);
  if (returns) bits.push(`${fmtInt(returns)} back from months away`);
  if (quiet) bits.push(`${quiet} silent stretch${quiet === 1 ? "" : "es"}`);
  $("#daySummary").replaceChildren(el("p", "sub", bits.join(" · ")));
}
const nth = n => n % 10 === 1 && n % 100 !== 11 ? "st"
              : n % 10 === 2 && n % 100 !== 12 ? "nd"
              : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th";

// ---------- rotation ----------
// Says which playlist the section is describing, for as long as the answer
// isn't simply "the last four weeks".
function renderSeasonNote() {
  const rot = META.rotation, t = TAKEOVERS[TAKEOVERS.length - 1];
  const note = $("#seasonNote");
  note.hidden = !(rot.holiday || rot.skips_holiday);
  if (note.hidden) return;
  const last = TAKEOVERS.filter(x => x.returned != null).pop();
  note.textContent = rot.holiday
    ? `This is the holiday playlist. On ${dayName(t.from)} holiday music replaced almost ` +
      `everything else, so the figures below describe what has played since then. The regular ` +
      `rotation, ${fmtInt(rot.regular_pool)} songs when it stopped, is on pause rather than retired.` +
      (last ? ` After Christmas ${last.year}, ${pct(last.returned)} of it came back.` : "")
    : `Holiday music ran from ${dayName(t.from)} to ${dayName(t.to)}. The figures below step ` +
      `over it and use the last ${rot.base_days} days of regular programming, so songs that were ` +
      `only on pause don't count as new.`;
}
function renderRotation() {
  const rot = META.rotation, dn = rot.daynight;

  $("#rotPlayCount").textContent = fmtInt(META.total_plays);
  $("#rotationSub").textContent =
    `The stream has played ${fmtInt(rot.window_plays)} songs ${rot.period}, drawn ` +
    `from ${fmtInt(rot.distinct_songs)} distinct titles. How often each one came round:`;
  renderSeasonNote();

  const rows = $("#tierRows");
  rows.replaceChildren();
  const maxPlays = Math.max(...rot.tiers.map(t => t.plays));
  for (const tier of rot.tiers) {
    if (!tier.songs) continue;
    const row = el("details", "tier");
    const sum = el("summary");
    sum.append(el("span", "tname", tier.label),
               el("span", "tblurb", tier.blurb),
               el("span", "tsongs", `${fmtInt(tier.songs)} songs`),
               el("span", "tshare", `${pct(tier.plays / rot.window_plays)} of airtime`));
    const bar = el("div", "tbar");
    bar.style.width = `${(tier.plays / maxPlays) * 100}%`;
    sum.append(bar);
    row.append(sum);
    const list = el("div", "ranklist");
    renderRankList(list, tier.top.map(([sid, n]) => ({
      sid, n, t1: SONGS[sid][1], t2: SONGS[sid][0], art: SONGS[sid][2],
      nLabel: `${n}×` })));
    row.append(list);
    rows.append(row);
  }
  $("#rotationNote").textContent =
    `Nothing here is announced. It is inferred from play counts. A song crossing from ` +
    `“Occasional” to “Regular” is the station adding it to rotation, and the reverse is it being retired` +
    (rot.holiday ? `, except at Christmas, when the whole playlist is swapped at once.` : `.`);

  methodology($("#methRotation"), [
    ["What counts as “in rotation”",
     `A song is in the rotation pool if it was played at least ${rot.base_min_plays} times in the ` +
     `trailing ${rot.base_days} days. That's it. No smoothing, no decay, no manual list. ` +
     `${rot.base_days} days is long enough that a genuinely light-rotation track still ` +
     `clears the bar, and short enough to react when the station changes its mind.`],
    ["What happens at Christmas",
     `When at least ${pct(0.6)} of 40 plays in a row are holiday music, the holiday playlist has ` +
     `taken over. Holiday songs aren't picked by title: they are the ones with nine plays in ten ` +
     `between mid-November and New Year's Eve. While it runs, everything here is measured from the ` +
     `takeover, with the thresholds scaled to however many days that is. Once it ends, the window ` +
     `steps over it. ${seasonHistory()}`],
    ["Where the tier boundaries come from",
     `Tiers are cuts on the same play count, chosen so each one describes a listening ` +
     `experience rather than a statistic: ${rot.tiers.map(t => `${t.label} is ${t.blurb}`).join(", ")}. ` +
     `A track sitting on a boundary will flip between tiers between refreshes.`],
    ["What “just added” and “dropped” mean",
     `The same ${rot.base_min_plays}-play test is applied to the previous ${rot.base_days}-day ` +
     `window, or during the holidays to last year's holiday playlist, ` +
     `and the two pools are compared. Applying it symmetrically matters: a one-sided ` +
     `test would count every song whose count merely wobbled across the threshold. ` +
     `“Just added” is not the same as new. A catalogue track returning after a year away ` +
     `enters the pool exactly like a current single does.`],
    ["What this can't tell you",
     `Nothing here uses show names, the published schedule, or any Walmart-supplied ` +
     `metadata, because none of it can be verified against the log. These are observed ` +
     `play frequencies, and “rotation” is the most economical explanation for them, ` +
     `not a document anyone published.`],
  ]);

  // just added
  $("#changesRow").hidden = !rot.has_previous;
  if (rot.holiday) {
    $("#enteredTitle").textContent = "New to the holiday playlist";
    $("#droppedTitle").textContent = "Not back this year";
  }
  $("#enteredSub").textContent = rot.holiday
    ? `${fmtInt(rot.n_entered)} songs weren't in last year's holiday rotation. The newcomers ` +
      `getting the most airtime:`
    : `${fmtInt(rot.n_entered)} songs have crossed into the pool since the previous window. ` +
      `The newcomers getting the most airtime:`;
  renderRankList($("#enteredList"), rot.entered.slice(0, 12).map(([sid, n]) => ({
    sid, n, t1: SONGS[sid][1], t2: SONGS[sid][0], art: SONGS[sid][2], nLabel: `${n}×` })));

  renderDropped();

  // day / night
  $("#dnSub").textContent =
    `${pct(dn.baseline)} of all plays land between 11pm and 6am Central. If one playlist ran ` +
    `around the clock, almost every song would sit near that mark. Instead, of the ` +
    `${fmtInt(dn.n_tested)} songs played at least ${dn.min_plays} times in the last ` +
    `${dn.window_days} days${dn.skips_holiday ? " of regular programming" : ""}, ${fmtInt(dn.n_night)} skew significantly to the night and ` +
    `${fmtInt(dn.n_day)} to the day. Chance alone would produce about ${dn.expected} of each. ` +
    `The overnight pool leans dance, remix and indie. The daytime pool leans country and 80s pop.`;
  const share = r => ({ sid: r[0], n: r[2], t1: SONGS[r[0]][1],
                        t2: `${SONGS[r[0]][0]} · ${r[1]} plays`,
                        art: SONGS[r[0]][2], nLabel: pct(r[2]) });
  renderRankList($("#nightList"), dn.night_top.slice(0, 10).map(share), { max: 1 });
  renderRankList($("#dayList2"), dn.day_top.slice(0, 10).map(r =>
    ({ ...share(r), n: 1 - r[2], nLabel: pct(1 - r[2]) })), { max: 1 });
  $("#dnFoot").textContent =
    `Percentages are each song's share of plays falling in its column's hours.` +
    (dn.never_night
      ? ` ${fmtInt(dn.never_night)} song${dn.never_night === 1 ? "" : "s"} with 20 or more plays ` +
        `never came up overnight at all, which is hard to put down to chance.` : "") +
    (rot.holiday ? ` This is the regular playlist as it stood before the holidays.` : "");

  methodology($("#methDayNight"), [
    ["Why Central time",
     `Night is 11pm–6am on the station's own clock, not yours. Walmart Radio is programmed ` +
     `out of Bentonville and the schedule it used to publish was in Central, so a daypart ` +
     `boundary drawn in your timezone would smear across the real one. This is the only ` +
     `analysis on the page that doesn't use your local time.`],
    ["The test",
     `Each song played at least ${dn.min_plays} times in the trailing ${dn.window_days} days ` +
     `gets the share of its plays that landed at night, compared against the station-wide ` +
     `share of ${pct(dn.baseline)} with a normal-approximation z-test. Songs past ±2 are ` +
     `counted as skewed, which by construction misfires on about 2.3% of songs in each ` +
     `direction. That is where the ${dn.expected}-per-side figure comes from.`],
    ["Why this is evidence of separate pools",
     `Not the individual songs, but the spread. If one playlist ran around the clock, the ` +
     `z-scores would have a standard deviation near 1. It is ${dn.z_sd}. Something is ` +
     `partitioning the catalogue by time of day.`],
  ]);
}

// ---------- how long before you hear it again ----------
// The question a play count can't answer: is there a rotation clock, or is the
// station shuffling? The histogram answers it visually — the empty bins on the
// left are a rule, and everything to the right of them is a shrug.
function renderRecurrence() {
  const r = META.recurrence;
  if (!r || !r.n_gaps) return;
  $("#recurCard").hidden = false;

  const hrs = m => m < 1440 ? `${(m / 60).toFixed(1)} hours` : `${(m / 1440).toFixed(1)} days`;
  const shortH = m => m < 1440 ? `${Math.round(m / 60)}h` : `${(m / 1440).toFixed(1)}d`;

  $("#recurSub").textContent =
    `Every gap between one play of a song and its next, ${META.rotation.period}. ` +
    `That is ${fmtInt(r.n_gaps)} of them across ${fmtInt(r.n_songs)} songs. The station's one hard rule ` +
    `is on the left of this chart: almost nothing comes back inside ${shortH(r.p1)}. ` +
    `Half of all repeats wait ${hrs(r.p50)} or more.` +
    (META.rotation.holiday && META.holiday.regular_floor
      ? ` That's the holiday playlist. The regular one waits at least ` +
        `${floorHours(META.holiday.regular_floor)}.` : "");

  // Bar chart over the published bins. Widths are equal rather than
  // proportional to the bin: the bins get wider as the tail thins out, and a
  // true histogram would flatten the very structure this is about.
  const W = 900, H = 258, left = 46, right = 12, top = 22, bottom = 46;
  const iw = W - left - right, ih = H - top - bottom;
  const bins = r.hist;
  const maxV = Math.max(...bins.map(b => b[2]));
  const bw = iw / bins.length;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": "How long the station waits before repeating a song" });

  for (let i = 0; i <= 4; i++) {
    const v = Math.round(maxV / 4 * i), y = top + ih - (v / maxV) * ih;
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y, y2: y,
      class: i === 0 ? "axis-line" : "grid-line" }));
    svg.append(svgText(left - 6, y + 4, fmtInt(v), "end"));
  }

  bins.forEach(([lo, hi, n], i) => {
    const x = left + i * bw;
    if (n) {
      const bh = Math.max(1.5, (n / maxV) * ih);
      const rect = svgEl("rect", { x: x + bw * 0.12, y: top + ih - bh,
        width: bw * 0.76, height: bh, rx: 2,
        // The bins below the floor are the finding, so they get their own
        // colour on the rare occasion anything lands in one.
        fill: hi != null && hi <= r.p1 / 60 ? "var(--series-2)" : "var(--series-1)" });
      rect.dataset.tip = JSON.stringify({
        v: `${fmtInt(n)} repeat${n === 1 ? "" : "s"} (${pct(n / r.n_gaps)})`,
        l: hi == null ? `waited more than ${lo} hours` : `waited ${lo}–${hi} hours` });
      svg.append(rect);
    } else {
      // An empty bin has to be visible, or the wall reads as the chart simply
      // starting further right.
      svg.append(svgEl("rect", { x: x + bw * 0.12, y: top + ih - 3,
        width: bw * 0.76, height: 3, rx: 1.5, fill: "var(--grid)" }));
    }
    if (i % 2 === 0)
      svg.append(svgText(x + bw / 2, H - 28, hi == null ? `${lo}h+` : `${lo}h`, "middle"));
  });

  // The floor, drawn where it actually falls between the bins.
  const floorX = (() => {
    const h = r.p1 / 60;
    const i = bins.findIndex(([lo, hi]) => hi != null && h >= lo && h < hi);
    if (i < 0) return null;
    const [lo, hi] = bins[i];
    return left + (i + (h - lo) / (hi - lo)) * bw;
  })();
  if (floorX != null) {
    svg.append(svgEl("line", { x1: floorX, x2: floorX, y1: top, y2: top + ih,
      stroke: "var(--baseline)", "stroke-width": 1.2, "stroke-dasharray": "4 3" }));
    svg.append(svgText(floorX + 5, top - 8, `${shortH(r.p1)}: nothing repeats sooner`, "start"));
  }
  svg.append(svgText(left, H - 8, "time until the same song plays again", "start"));
  $("#recurWrap").replaceChildren(svg);
  attachCellTips(svg);

  // The conclusion is read off the comparison rather than asserted, so the day
  // the station starts working to a clock, this paragraph changes by itself.
  const clocked = r.cv_steadier / Math.max(1, r.cv_n);
  $("#recurFoot").textContent = r.cv_obs == null ? "" :
    `Is there a clock above that floor? Give each song the same number of plays and drop them ` +
    `at random through the window, allowing only the same minimum gap. The made-up schedule's ` +
    `unevenness comes out at ${r.cv_null.toFixed(2)} and the real one's at ${r.cv_obs.toFixed(2)}, ` +
    `where a coin-flip process scores 1.0. ` +
    (clocked > 0.62
      ? `${pct(clocked)} of songs are steadier than their own random twin, which is more than ` +
        `chance would give, so something is spacing them out beyond the minimum gap.`
      : `${pct(clocked)} of songs come out steadier than their own random twin, and chance ` +
        `alone would give about half. So this is a shuffle with a cooling-off period, not a ` +
        `rotation clock. The station picks what to play next, not when to play it again.`);

  const bandRoot = $("#recurBands");
  bandRoot.replaceChildren();
  const maxBand = Math.max(...r.bands.map(b => b.songs));
  for (const b of r.bands) {
    if (!b.songs) continue;
    const card = el("div", "bandcard");
    card.append(el("div", "bname", b.label),
                el("div", "brange", b.to_h == null ? `over ${b.from_h}h apart`
                  : b.from_h === 0 ? `under ${b.to_h}h apart`
                  : `${b.from_h}–${b.to_h}h apart`),
                el("div", "bsongs", `${fmtInt(b.songs)} songs`),
                el("div", "bblurb", b.blurb));
    const bar = el("div", "bbar");
    bar.style.width = `${(b.songs / maxBand) * 100}%`;
    card.append(bar);
    bandRoot.append(card);
  }

  const list = el("div", "ranklist");
  renderRankList(list, r.fastest.map(([sid, med, q1, q3, n]) => ({
    sid, n: 1 / med, t1: SONGS[sid][1],
    t2: `${SONGS[sid][0]} · ${n} plays · usually ${shortH(q1)}–${shortH(q3)} apart`,
    art: SONGS[sid][2], nLabel: `every ${shortH(med)}` })), { max: 1 / r.fastest[0][1] });
  $("#recurFastest").replaceChildren(list);

  methodology($("#methRecur"), [
    ["What is being measured",
     `For every song played at least ${r.min_plays} times ${META.rotation.period}, ` +
     `the gap between each play and the next. Not an average wait, but the whole distribution, ` +
     `because an average hides the thing worth seeing. A song played twice a day for a week ` +
     `and then dropped has the same average as one played steadily all month.`],
    ["The floor, and why it is the interesting part",
     `${META.rotation.holiday ? "" : `${pct(1 - r.under_day / r.n_gaps)} of repeats wait longer than a full day. `}` +
     `The chart doesn't tail off towards zero, it stops at about ${shortH(r.p1)}. A minimum ` +
     `separation is the one piece of the station's scheduling logic this data pins down directly. ` +
     floorHistory()],
    ["The test for a rotation clock",
     `Each song is compared against itself: same play count, same window, but with the plays ` +
     `dropped at random subject to the same minimum gap. The comparison is the coefficient of ` +
     `variation of the gaps, where 0 is clockwork and 1 is memoryless. Real songs score ` +
     `${r.cv_obs} and their random twins ${r.cv_null}, over ${fmtInt(r.cv_n)} songs with at least ` +
     `${r.cv_min_plays} plays. The floor is granted to the random version at its loosest ` +
     `reading, so any genuine regularity has the best chance of showing.`],
    ["What this can't tell you",
     `Nothing about *why* a song is picked. The pool is clearly weighted, and this says ` +
     `nothing about the weights. And an hour with no music is still an hour: during the years ` +
     `the live-show grid was running, roughly five hours a day carried none, which stretches ` +
     `some gaps for reasons that have nothing to do with the song.`],
  ]);
}

// The holiday seasons in words, from the log rather than from memory.
function seasonHistory() {
  return META.holiday.seasons.map(s => {
    const t = s.takeover;
    if (!t) return `In ${s.year} holiday music was only mixed in, at ${pct(s.share)} of plays ` +
                   `up to Christmas Day.`;
    return t.ongoing
      ? `In ${s.year} it took over on ${dayName(t.from)} and is still running.`
      : `In ${s.year} it ran from ${dayName(t.from)} to ${dayName(t.to)}.`;
  }).join(" ");
}
function floorHistory() {
  const t = TAKEOVERS.filter(x => x.floor).pop(), reg = META.holiday.regular_floor;
  if (!t || !reg) return "";
  return `It relaxes when the holiday playlist takes over: ${fmtInt(t.songs)} holiday songs have ` +
    `to fill the whole day, so in ${t.year} the minimum fell to about ${floorHours(t.floor)}, ` +
    `against ${floorHours(reg)} on the regular playlist.`;
}

// ---------- how much the playlist changed ----------
// "Just added" and "dropped" are this window against the last one. This is the
// same test against a window further back, which is the question a reader
// actually has: how much of what I hear now is what I heard then?
function initTurnover() {
  syncChips($("#turnoverFilters"), "back", turnoverBack);
  $("#turnoverFilters").addEventListener("click", e => {
    const btn = e.target.closest(".chip"); if (!btn) return;
    turnoverBack = +btn.dataset.back;
    syncChips($("#turnoverFilters"), "back", turnoverBack);
    renderTurnover();
    writeURL();
  });
  renderTurnover();
}
// The pool as it stood at `end`, by the same rule build.py uses.
function poolAt(end) {
  const w = rotationWindow(end), min = scaledMin(w.days), pool = new Set();
  countsIn(w).forEach((n, sid) => { if (n >= min) pool.add(sid); });
  return pool;
}
function renderTurnover() {
  const end = T[N - 1];
  let back = end - turnoverBack * DAY_MS;
  // Back on the regular playlist, a date that lands inside the holiday weeks
  // would compare it with the Christmas list and report the whole catalogue as
  // new. Count back in regular days instead, stepping over the holidays the
  // same way the rest of this section does.
  const stepped = !takeoverAt(end) && !!takeoverAt(back);
  if (stepped) back = regularStart(end, turnoverBack);
  const now = poolAt(end), then = poolAt(back);
  const holNow = !!takeoverAt(end), holThen = !!takeoverAt(back);
  let stayed = 0;
  for (const sid of now) if (then.has(sid)) stayed++;
  const entered = now.size - stayed, left = then.size - stayed;
  const overlap = stayed / Math.max(1, new Set([...now, ...then]).size);

  const label = stepped ? shortDateFmt.format(new Date(back))
    : turnoverBack === 365 ? "a year ago" : `${turnoverBack} days ago`;
  $("#turnoverSub").textContent =
    (stepped
      ? `The rotation pool as it stands against the pool on ${label}, ${turnoverBack} days ` +
        `back once the holiday music is stepped over`
      : `The rotation pool as it stands against the pool ${label}`) +
    `, using the same test at both dates: ` +
    `${META.rotation.base_min_plays} plays in ${META.rotation.base_days} days` +
    (holNow || holThen ? `, or the equivalent rate on a holiday playlist` : "") +
    `. How often does Walmart actually change its playlist?`;

  const root = $("#turnoverStats");
  root.replaceChildren();
  const total = Math.max(1, entered + left + stayed);
  for (const [cls, sign, v, l] of [
    ["in", "+", entered, `entered rotation since ${label}`],
    ["out", "−", left, `left rotation since ${label}`],
    ["same", "", stayed, "were in the pool then and still are"],
  ]) {
    const d = el("div", "tocell " + cls);
    d.append(el("div", "tov", sign + fmtInt(v)), el("div", "tol", l));
    const bar = el("div", "tobar");
    bar.style.width = `${(v / total) * 100}%`;
    d.append(bar);
    root.append(d);
  }

  // Whether the pool *grew* or merely churned is the whole reading of these
  // numbers, and it changes with the window — over a month the pool is flat
  // and this is pure swapping; over a year it is visibly bigger. Say whichever
  // is true rather than asserting the short-window answer at every setting.
  const growth = (now.size - then.size) / Math.max(1, then.size);
  $("#turnoverFoot").textContent =
    `${pct(overlap)} of the two pools is shared. The pool itself went from ` +
    `${fmtInt(then.size)} songs to ${fmtInt(now.size)}, ` +
    (holNow !== holThen
      ? `but one of them is the holiday playlist and the other is the regular one, so this is ` +
        `the Christmas switch rather than the station changing its mind.`
      : Math.abs(growth) < 0.05
      ? `essentially flat, so this is the station swapping tracks, not stocking up.`
      : growth > 0
        ? `which is ${pct(growth)} bigger, so it is both widening the pool and cycling through it.`
        : `which is ${pct(-growth)} smaller, so it is tightening the pool as well as cycling it.`);
}

// ---------- the live shows and their daily grid ----------
// Three live shows held fixed Central-time slots, seven days a week, until the
// grid was dropped. The slots below are the station's own published schedule;
// the grid charts how much music the log holds in each hour against them. No
// music is logged inside the show hours, so the chart reads as the schedule.
function renderSilence() {
  const s = META.silence;
  if (!s || !s.before) return;
  $("#silenceCard").hidden = false;

  const b = s.before, a = s.after, sh = s.shows, m = sh.match;
  // Grouped by which days they apply to, because "6a–7a, 7a–8a weekdays" is a
  // list of rows, not a description of a schedule.
  const byDays = new Map();
  for (const x of s.blocks) {
    const label = x.to - x.from === 1
      ? hourLabel(x.from) : `${hourLabel(x.from)}–${hourLabel(x.to % 24)}`;
    byDays.set(x.days, (byDays.get(x.days) || []).concat(label));
  }
  const blockText = [...byDays].map(([days, hrs]) =>
    `the ${andList(hrs)} hour${hrs.length > 1 ? "s" : ""} ` +
    `${days === "every day" ? days : "on " + days}`).join(", plus ");
  $("#silenceSub").textContent =
    `For ${fmtInt(b.days)} days the station ran three live shows on a fixed daily grid, ` +
    `${andList(sh.names)}, taking about ${b.silent_hours_per_day} hours out of every 24: ` +
    `${blockText}, on Central time. The slots come from the station's own published ` +
    `schedule, down to the morning show running two hours on weekdays and one at ` +
    `weekends. The grid below shows them against the music log.`;

  const cw = 30, ch = 22, left = 34, top = 18, gap = 40;
  const rows = a ? 8 : 7;
  const W = left + 24 * cw + 6;
  const H = top + 7 * ch + (a ? gap + ch : 0) + 8;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": "Hours of the day with nothing logged, by weekday, on Central time" });
  for (let h = 0; h < 24; h += 3)
    svg.append(svgText(left + h * cw + cw / 2, 12, hourLabel(h), "middle"));

  // Silence is drawn as ink over an empty base, so "loud" reads as blank and
  // the schedule reads as the marks — inverted against every other chart here,
  // which is the point. Each block is inked in its show's colour, so the match
  // is legible in the chart and not only in the sentence above it.
  const cell = (x, y, share, fill, tip) => {
    svg.append(svgEl("rect", { x: x + 1, y: y + 1, width: cw - 2, height: ch - 2,
      rx: 3, fill: "var(--cal-empty)" }));
    const r = svgEl("rect", { x: x + 1, y: y + 1, width: cw - 2, height: ch - 2,
      rx: 3, fill, opacity: share.toFixed(3) });
    r.dataset.tip = JSON.stringify(tip);
    svg.append(r);
  };

  // (weekday, hour) -> show index, from the published slots.
  const showAt = new Map();
  sh.per_show.forEach((x, i) => {
    for (const [from, to, days] of x.slots)
      for (let h = from; h < to; h++)
        for (let d = 0; d < 7; d++)
          if (days === "every day" || (days === "weekdays") === (d < 5)) showAt.set(d * 24 + h, i);
  });

  for (let d = 0; d < 7; d++) {
    const y = top + d * ch;
    svg.append(svgText(left - 6, y + ch / 2 + 4, DOW_LABELS[d], "end"));
    for (let h = 0; h < 24; h++) {
      const share = b.grid[d][h] || 0, plays = b.plays[d][h];
      const si = showAt.get(d * 24 + h);
      cell(left + h * cw, y, share, si == null ? "var(--muted)" : SHOW_COLORS[si], {
        v: si == null ? `${pct(share)} with no music` : sh.names[si],
        l: `${DOW_LABELS[d]} ${hourLabel(h)}–${hourLabel((h + 1) % 24)} Central · ` +
           `no music logged on ${pct(share)} of ${fmtInt(b.days)} days · ` +
           `${plays} plays an hour on average` });
    }
  }

  if (a) {
    const y = top + 7 * ch + gap;
    svg.append(svgText(left - 6, y + ch / 2 + 4, "Now", "end"));
    svg.append(svgText(left, y - 10, `Since ${a.from}: every day, all seven`, "start"));
    for (let h = 0; h < 24; h++) {
      let sil = 0, plays = 0;
      for (let d = 0; d < 7; d++) { sil += a.grid[d][h] || 0; plays += a.plays[d][h] || 0; }
      cell(left + h * cw, y, sil / 7, "var(--muted)", {
        v: `${pct(sil / 7)} with no music`,
        l: `${hourLabel(h)}–${hourLabel((h + 1) % 24)} Central · ${(plays / 7).toFixed(1)} plays ` +
           `an hour on average, over ${fmtInt(a.days)} days since ${a.from}` });
    }
  }

  $("#silenceWrap").replaceChildren(svg);
  attachCellTips(svg);

  const scale = $("#silenceScale");
  scale.replaceChildren();
  sh.names.forEach((name, i) => {
    const item = el("span", "lgi");
    const dot = el("i");
    dot.style.background = SHOW_COLORS[i];
    item.append(dot, document.createTextNode(name));
    scale.append(item);
  });
  scale.append(el("span", "lgi", "Paler = music logged on more of the days"));

  const list = $("#showList");
  list.replaceChildren();
  sh.per_show.forEach((x, i) => {
    const card = el("div", "showcard");
    card.style.borderLeftColor = SHOW_COLORS[i];
    const slots = x.slots.map(([from, to, days]) =>
      `${hourLabel(from)}–${hourLabel(to % 24)}${days === "every day" ? "" : " " + days}`);
    card.append(el("div", "sname", x.name),
                el("div", "sslot", slots.join(" · ") + " Central"),
                el("div", "shrs", `${fmtInt(x.hours)} hours`),
                el("div", "syrs", x.by_year.map(([y, n]) => `${y}: ${fmtInt(n)}h`).join(" · ")));
    list.append(card);
  });

  $("#silenceFoot").textContent = a
    ? `The grid stopped on ${s.changeover}. Since then the stream has run songs through ` +
      `all 24 hours, seven days a week, at ${fmtInt(a.plays_per_day)} plays a day against ` +
      `${fmtInt(b.plays_per_day)} before. Whether the shows ended or simply stopped being ` +
      `carried on this stream, the log cannot say. The station stopped publishing the ` +
      `schedule too.`
    : `The grid is still in force.`;

  methodology($("#methSilence"), [
    ["Where the slots come from",
     `The station's own published programming page, not from this log. It gives three live ` +
     `shows on fixed Central-time slots, including the detail that the morning show runs ` +
     `two hours on weekdays and one at weekends. The grid draws those slots in each show's ` +
     `colour.`],
    ["How the log lines up with them",
     `The music log holds no songs inside the show hours and is busy outside them: ` +
     `${fmtInt(m.show_hours_off)} of ${fmtInt(m.show_hours_total)} published show hours ` +
     `carry no music, against ${fmtInt(m.other_hours_off)} of ` +
     `${fmtInt(m.other_hours_total)} other hours. The alignment holds on the hour, across ` +
     `every daylight-saving change in the log, and keeps the weekday/weekend split.`],
    ["Not to be confused with logger downtime",
     `The ${fmtInt(META.coverage.n_outages)} real outages look nothing like this grid: they ` +
     `fall at no particular time of day, and most of them last more than a day. The two are ` +
     `counted separately throughout the site.`],
    ["Which hours and days count",
     `An hour counts as carrying no music if it logged at most two track changes, not zero, ` +
     `because a song starting just before the top of the hour still lands one row inside it. ` +
     `The split is not a close call: inside a show slot an hour logs nought to three changes ` +
     `or it logs twelve and up, with nothing in between. Days the logger missed any part of ` +
     `are dropped, along with the first and last day of the log. That leaves ` +
     `${fmtInt(b.days)} clean days before the change and ${a ? fmtInt(a.days) : 0} after.`],
    ["What it still can't tell you",
     `Nothing about what was said or played during the shows, and nothing about the music ` +
     `blocks the same schedule lists, including the 8–10a Sensory Hours, which report track ` +
     `changes exactly like any other hour and so leave no trace here at all. If stores lower ` +
     `or mute their own speakers, one shared stream looks identical either way, and this log ` +
     `cannot see it.`],
  ]);
}
const SHOW_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)"];

// Reusable ⓘ body: a list of question → answer pairs, so a claim on the page
// is always one click from the rule that produced it.
function methodology(root, pairs) {
  root.replaceChildren();
  for (const [q, a] of pairs) {
    root.append(el("h4", "methq", q), el("p", "metha", a));
  }
}

// ---------- dropped from rotation ----------
// The inverse of "just added", and the more revealing half: you can watch a
// track being retired, and see how hard it was working right before it was.
function renderDropped() {
  const rot = META.rotation;
  $("#droppedSub").textContent =
    rot.holiday
      ? `${fmtInt(rot.n_left)} songs from last year's holiday rotation haven't made this year's. ` +
        `Ranked by how hard they were being played then:`
      : `${fmtInt(rot.n_left)} songs fell below ${rot.min_plays} plays this window after clearing ` +
        `it last window. Ranked by how hard they were being played on the way out:`;

  const tbl = el("table", "tbl");
  const hr = el("tr");
  for (const [h, cls, title] of [
    ["Song", null, null],
    ["Was", "num", rot.holiday ? "Plays per day last Christmas" : "Plays per day in the previous window"],
    ["Now", "num", "Plays in the current window"],
    ["Last", "num", "Most recent play"],
    ["Age", "num", "Days between its first and last play in the log"],
  ]) {
    const th = el("th", cls, h);
    if (title) th.title = title;
    hr.append(th);
  }
  tbl.append(hr);

  for (const [sid, nPrev, perDay, nNow, last, days] of rot.dropped.slice(0, 12)) {
    const tr = el("tr", "clickrow");
    tr.dataset.sid = sid;
    const t = el("td");
    t.append(el("div", "dt1", SONGS[sid][1]), el("div", "dt2", SONGS[sid][0]));
    tr.append(t,
      el("td", "num", `${perDay}/day`),
      el("td", "num", nNow ? `${nNow}×` : "—"),
      el("td", "num", (rot.holiday ? dateFmt : shortDateFmt).format(new Date(last + "T12:00:00"))),
      el("td", "num", `${fmtInt(days)}d`));
    tbl.append(tr);
  }
  $("#droppedList").replaceChildren(tbl);
}

// ---------- every song, ranked ----------
// The top-of-the-charts lists answer "what's big"; this answers "where does
// this one sit", and — the question that prompted it — "which songs have only
// ever played once". Sorting the explorer by plays ascending got you there
// already, but only if it occurred to you to sort ascending.
const CHART_PAGE = 100;
// Upper bound of each band, ascending. The last one is open-ended.
const CHART_BANDS = [
  ["all", "All songs", null, null, "songs"],
  ["1", "Played once", 1, 1, "songs played exactly once"],
  ["2", "2–4 plays", 2, 4, "songs on 2 to 4 plays"],
  ["5", "5–19 plays", 5, 19, "songs on 5 to 19 plays"],
  ["20", "20–99 plays", 20, 99, "songs on 20 to 99 plays"],
  ["100", "100 or more", 100, Infinity, "songs on 100 plays or more"],
];
let chartBand = "all", chartPage = 1;

const chartBandOf = key => CHART_BANDS.find(b => b[0] === key) || CHART_BANDS[0];
function chartRows(key) {
  const [, , lo, hi] = chartBandOf(key || chartBand);
  const out = [];
  for (let sid = 0; sid < SONGS.length; sid++) {
    const n = SONGS[sid][3];
    if (lo == null || (n >= lo && n <= hi)) out.push(sid);
  }
  return out;
}

function initChart() {
  const once = chartRows("1").length;
  let under5 = 0;
  for (const [, , , n] of SONGS) if (n < 5) under5++;
  $("#chartTotal").textContent = `${fmtInt(SONGS.length)} songs`;
  $("#chartTailNote").textContent = once
    ? `The foot of it is the part that's hard to get at any other way: ` +
      `${fmtInt(once)} song${once === 1 ? " has" : "s have"} played exactly once, ` +
      `and ${fmtInt(under5)} fewer than five times.`
    : `Every song in the log has played at least twice.`;

  // Ties are the whole reason this reads as a chart rather than a list: the
  // songs on one play are not that many different positions, they are one.
  const tieRank = once ? S_RANK[SONGS.length - 1] : 0;
  $("#chartTieNote").textContent =
    "Songs on the same number of plays share a place" +
    (once > 1
      ? `, so the ${fmtInt(once)} played once are all #${fmtInt(tieRank)} — not ` +
        `#${fmtInt(tieRank)} through #${fmtInt(SONGS.length)}.`
      : ".") +
    " Click any row for the song's own page.";

  const bands = $("#chartBands");
  bands.append(el("span", "flabel", "Plays"));
  for (const [key, label] of CHART_BANDS) {
    const k = chartRows(key).length;
    if (!k) continue;              // no songs in the band, no chip
    const b = el("button", "chip", label);
    b.dataset.band = key;
    b.title = `${fmtInt(k)} song${k === 1 ? "" : "s"}`;
    bands.append(b);
  }
  if (!bands.querySelector(`[data-band="${chartBand}"]`)) chartBand = "all";
  syncChips(bands, "band", chartBand);

  bands.addEventListener("click", e => {
    const btn = e.target.closest(".chip"); if (!btn) return;
    chartBand = btn.dataset.band;
    chartPage = 1;
    syncChips(bands, "band", chartBand);
    renderChart();
    writeURL();
  });
  $("#chartPage").addEventListener("change", e => {
    chartPage = +e.target.value;
    renderChart();
    writeURL();
    scrollChartIntoView();
  });
  for (const [btn, step] of [[$("#chartPrev"), -1], [$("#chartNext"), 1]])
    btn.addEventListener("click", () => {
      chartPage += step;
      renderChart();
      writeURL();
      scrollChartIntoView();
    });
  renderChart();
}
// Paging swaps a hundred rows out from under the reader; without this the
// viewport stays where it was and the new page starts somewhere above.
function scrollChartIntoView() {
  $("#chartSection").scrollIntoView({ block: "start", behavior: "smooth" });
}

function renderChart() {
  const rows = chartRows();
  const pages = Math.max(1, Math.ceil(rows.length / CHART_PAGE));
  chartPage = Math.min(pages, Math.max(1, chartPage));
  const from = (chartPage - 1) * CHART_PAGE;
  const slice = rows.slice(from, from + CHART_PAGE);

  // Bars are scaled against the most-played song in the whole log, not against
  // the top of the current page, so page 30 doesn't draw its 4-play songs as
  // full-width hits.
  renderRankList($("#chartList"), slice.map(sid => ({
    sid, n: SONGS[sid][3], rank: S_RANK[sid],
    t1: SONGS[sid][1], t2: SONGS[sid][0], art: SONGS[sid][2],
    nLabel: fmtInt(SONGS[sid][3]),
    nUnit: SONGS[sid][3] === 1 ? " play" : " plays",
  })), { max: SONGS.length ? SONGS[0][3] : 1 });

  const sel = $("#chartPage");
  sel.replaceChildren();
  for (let p = 1; p <= pages; p++) {
    const a = (p - 1) * CHART_PAGE + 1, b = Math.min(rows.length, p * CHART_PAGE);
    const o = el("option", null, `${p} of ${pages} · ${fmtInt(a)}–${fmtInt(b)}`);
    o.value = String(p);
    sel.append(o);
  }
  sel.value = String(chartPage);
  $("#chartPrev").disabled = chartPage === 1;
  $("#chartNext").disabled = chartPage === pages;

  const noun = CHART_BANDS.find(b => b[0] === chartBand)[4];
  $("#chartInfo").textContent = rows.length
    ? `Showing ${fmtInt(from + 1)}–${fmtInt(from + slice.length)} of ${fmtInt(rows.length)} ${noun}`
    : "Nothing in that band.";
  // One page needs no controls, but the count is still worth saying.
  for (const n of [$("#chartPrev"), $("#chartNext"), $("#chartPage"), $("#chartPager .pagepick")])
    n.hidden = pages === 1;
}

// ---------- records & oddities ----------
function renderRecords() {
  const wrap = $("#recordsList");
  wrap.replaceChildren();
  for (const r of META.records) {
    const card = el(r.sid != null || r.artist ? "button" : "div", "card record");
    if (r.sid != null) card.dataset.sid = r.sid;
    else if (r.artist) card.dataset.artist = r.artist;
    card.append(el("div", "rlabel", r.title),
                el("div", "rvalue", r.value),
                el("div", "rsub", r.sub));
    wrap.append(card);
  }
}

// ---------- dataset explorer ----------
// Deliberately not a BI tool: search, a status filter, and a sort on every
// column. That's enough to answer "which songs haven't played since 2024" or
// "what's still active but barely" without leaving the page.
let browseMode = "songs", browseLimit = 50, browseQ = "";
let browseStatus = "all", browseSort = "n", browseDesc = true;

const SONG_COLS = [
  ["t1", "Song", "text"],
  ["t2", "Artist", "text"],
  ["first", "First heard", "date"],
  ["last", "Last heard", "date"],
  ["n", "Plays", "num"],
  ["n30", "Last 30d", "num"],
  ["status", "Status", "status"],
];
const ARTIST_COLS = [
  ["t1", "Artist", "text"],
  ["k", "Songs", "num"],
  ["first", "First heard", "date"],
  ["last", "Last heard", "date"],
  ["n", "Plays", "num"],
  ["n30", "Last 30d", "num"],
  ["inrot", "In rotation", "num"],
];

function initBrowse() {
  $("#browseCount").textContent = `${fmtInt(META.n_songs)} songs by ${fmtInt(META.n_artists)} artists`;

  const sf = $("#statusFilters");
  // "Paused" only exists while the holiday playlist runs and "Just dropped"
  // only while it doesn't; a chip that can't match anything isn't offered.
  const present = new Set(SONGS.map((_, sid) => statusOf(sid)));
  if (!present.has(browseStatus)) browseStatus = "all";
  for (const [key, label] of [["all", "All"],
       ...STATUSES.filter(s => present.has(s[0])).map(s => [s[0], s[1]])]) {
    const b = el("button", "chip", label);
    b.dataset.status = key;
    if (key !== "all") b.title = statusNote(key);
    sf.append(b);
  }
  syncChips(sf, "status", browseStatus);
  sf.hidden = browseMode === "artists";
  $("#browseQ").value = browseQ;
  syncChips($("#browseSection .filters"), "mode", browseMode);

  sf.addEventListener("click", e => {
    const btn = e.target.closest(".chip"); if (!btn) return;
    browseStatus = btn.dataset.status;
    syncChips(sf, "status", browseStatus);
    browseLimit = 50;
    renderBrowse();
    writeURL();
  });

  $("#browseQ").addEventListener("input", e => {
    browseQ = e.target.value.trim().toLowerCase();
    browseLimit = 50;
    renderBrowse();
    writeURL();
  });
  $("#browseSection .filters").addEventListener("click", e => {
    const btn = e.target.closest("[data-mode]"); if (!btn) return;
    browseMode = btn.dataset.mode;
    syncChips(btn.parentElement, "mode", browseMode);
    browseLimit = 50;
    browseSort = "n"; browseDesc = true;
    sf.hidden = browseMode === "artists";
    renderBrowse();
    writeURL();
  });
  $("#browseMore").addEventListener("click", () => { browseLimit += 200; renderBrowse(); });
  renderBrowse();
}

function browseRows() {
  if (browseMode === "songs") {
    let rows = SONGS.map(([artist, song, art, n], sid) => ({
      sid, art, n, t1: song, t2: artist,
      first: S_FIRST[sid], last: S_LAST[sid], n30: S_N30[sid], status: statusOf(sid),
    }));
    if (browseStatus !== "all") rows = rows.filter(r => r.status === browseStatus);
    if (browseQ) rows = rows.filter(r =>
      r.t1.toLowerCase().includes(browseQ) || r.t2.toLowerCase().includes(browseQ));
    return rows;
  }
  let rows = ARTIST_RANK.map(name => {
    const a = ARTISTS.get(name);
    const best = a.ids.reduce((p, c) => SONGS[c][3] > SONGS[p][3] ? c : p, a.ids[0]);
    return {
      artist: name, t1: name, art: SONGS[best][2], n: a.total, k: a.ids.length,
      first: Math.min(...a.ids.map(i => S_FIRST[i])),
      last: Math.max(...a.ids.map(i => S_LAST[i])),
      n30: a.ids.reduce((s, i) => s + S_N30[i], 0),
      inrot: a.ids.filter(i => statusOf(i) === "in").length,
    };
  });
  if (browseQ) rows = rows.filter(r => r.t1.toLowerCase().includes(browseQ));
  return rows;
}

function renderBrowse() {
  const cols = browseMode === "songs" ? SONG_COLS : ARTIST_COLS;
  const rows = browseRows();
  const dir = browseDesc ? -1 : 1;
  rows.sort((a, b) => {
    const x = a[browseSort], y = b[browseSort];
    if (typeof x === "string") return dir * (x < y ? 1 : x > y ? -1 : 0);
    return dir * ((x || 0) - (y || 0));
  });

  const tbl = el("table", "tbl exp");
  const hr = el("tr");
  for (const [key, label, kind] of cols) {
    const th = el("th", kind === "num" ? "num sortable" : "sortable", label);
    th.dataset.sort = key;
    if (browseSort === key) {
      th.classList.add("sorted");
      th.append(el("span", "arrow", browseDesc ? " ↓" : " ↑"));
    }
    hr.append(th);
  }
  tbl.append(hr);

  for (const r of rows.slice(0, browseLimit)) {
    const tr = el("tr", "clickrow");
    if (r.sid != null) tr.dataset.sid = r.sid; else tr.dataset.artist = r.artist;
    for (const [key, , kind] of cols) {
      if (key === "t1") {
        const td = el("td", "namecell");
        td.append(coverNode(r.art, r.t1, "sm"), el("span", null, r.t1));
        tr.append(td);
      } else if (kind === "date") {
        tr.append(el("td", null, keyDateFmt.format(new Date(r[key]))));
      } else if (kind === "status") {
        const td = el("td");
        td.append(el("span", "badge s-" + r[key], statusLabel(r[key])));
        tr.append(td);
      } else {
        tr.append(el("td", kind === "num" ? "num" : null,
                     typeof r[key] === "number" ? fmtInt(r[key]) : r[key]));
      }
    }
    tbl.append(tr);
  }

  const root = $("#browseTable");
  root.replaceChildren(tbl);
  if (!rows.length) root.append(el("p", "sub", "Nothing matches that."));
  tbl.addEventListener("click", e => {
    const th = e.target.closest("[data-sort]"); if (!th) return;
    if (browseSort === th.dataset.sort) browseDesc = !browseDesc;
    else { browseSort = th.dataset.sort; browseDesc = th.dataset.sort !== "t1" && th.dataset.sort !== "t2"; }
    browseLimit = Math.max(50, browseLimit);
    renderBrowse();
    writeURL();
  });

  const btn = $("#browseMore");
  btn.hidden = browseLimit >= rows.length;
  btn.textContent = `Show ${Math.min(200, Math.max(0, rows.length - browseLimit))} more of ${fmtInt(rows.length)}`;
}

// ---------- use the data ----------
function renderDataSection() {
  const c = META.coverage;
  const mb = b => `${(b / 1048576).toFixed(1)} MB`;

  const dl = $("#downloads");
  dl.replaceChildren();
  for (const [file, label, note, bytes] of [
    ["data/plays.csv", "plays.csv", "Plain text, one header row.", c.csv_bytes],
    ["data/plays.parquet", "plays.parquet", "zstd-compressed, typed timestamps.", c.parquet_bytes],
  ]) {
    const a = el("a", "dlrow");
    a.href = file;
    a.setAttribute("download", "");
    a.append(el("span", "dlname", label),
             el("span", "dlmeta", `${mb(bytes)} · ${fmtInt(c.rows)} rows`),
             el("span", "dlnote", note));
    dl.append(a);
  }

  const stats = $("#coverageStats");
  stats.replaceChildren();
  for (const [v, l] of [
    [pct(c.uptime), "of hours logged something"],
    [fmtInt(c.span_days), "days of span"],
    [fmtInt(c.n_outages), "logger outages"],
    [`${fmtInt(c.outage_hours)}h`, "lost to outages"],
    [fmtInt(c.blank_days), "days with nothing at all"],
    [dateFmt.format(new Date(META.generated_at)), "last refreshed"],
  ]) {
    const d = el("div");
    d.append(el("div", "v", v), el("div", "l", l));
    stats.append(d);
  }

  // The honest version of the coverage number. Most of the missing time lines up
  // with the live-show grid rather than the logger failing, and saying otherwise
  // would misdescribe the dataset.
  const sil = META.silence;
  methodology($("#coverageNote"), [
    ["How coverage is measured",
     `The share of clock hours between the first and last play in which the logger recorded ` +
     `anything, whether a song or one of the markers the early metadata source emitted for a ` +
     `live show or an advert. ${fmtInt(c.covered_hours)} of ${fmtInt(c.span_hours)} hours qualify. ` +
     `Songs on their own reach ${pct(c.song_uptime)}. The ${fmtInt(c.n_events)} show and advert markers ` +
     `account for a further ${fmtInt(c.event_hours)} hours that would otherwise read as unobserved.`],
    ["Where the rest of the time went",
     `Two different things, counted separately rather than bundled into one downtime figure. ` +
     `${fmtInt(c.n_outages)} outages totalling ${fmtInt(c.outage_hours)} hours, the longest ` +
     `${fmtInt(c.longest_outage_hours)} hours, are the logger failing, with nothing at all ` +
     `recorded. The other ${fmtInt(c.n_quiet)} stretches, about ${fmtInt(c.quiet_hours)} hours, ` +
     `are the stream up but not reporting a song. There are thin days too, when the logger was up ` +
     `but caught under a quarter of the usual plays: ` +
     `${andList(META.thin.map(([a, b]) => a === b ? a : `${a} to ${b}`))}.`],
    ["Why the shows only show up for the first two years",
     `The early metadata source named the live shows, which is how ${fmtInt(c.n_shows)} show ` +
     `blocks and ${fmtInt(c.n_promos)} adverts are in the dataset` +
     (sil && sil.changeover ? `, and how the grid below was confirmed` : "") + `. ` +
     `On 2025-07-24 the source changed to one that reports only artist and title, so from that ` +
     `date the shows leave no trace whatever. Their hours after it are genuinely unobserved, ` +
     `not empty, which is a limit of the logger rather than a fact about the station.`],
    ["What that means for the file",
     `Play counts are lower bounds. A hole in a song's history is usually the station's ` +
     `schedule and occasionally ours, so check anything that compares two periods against ` +
     `the outage list below` +
     (sil && sil.changeover
       ? `, and bear in mind the grid lifted on ${sil.changeover}, so hours that carried no ` +
         `music for the first two years are full of it now`
       : "") + `.`],
  ]);

  const tbl = el("table", "tbl");
  const hr = el("tr");
  hr.append(el("th", null, "From"), el("th", null, "To"), el("th", "num", "Hours"));
  tbl.append(hr);
  const stamp = m => {
    const d = new Date(m * 60000);
    return `${dateFmt.format(d)}, ${timeFmt.format(d)}`;
  };
  for (const [a, b] of META.outages) {
    const tr = el("tr");
    tr.append(el("td", null, stamp(a)), el("td", null, stamp(b)),
              el("td", "num", fmtInt(Math.round((b - a) / 60))));
    tbl.append(tr);
  }
  $("#outageTable").replaceChildren(tbl);
}

// ---------- footer ----------
function renderFooter() {
  const g = META.gaps.map(([a, b]) => a === b ? a : `${a} → ${b}`);
  const s = META.silence;
  $("#footGaps").textContent =
    `Data completeness: ${g.length} recording gaps (logger downtime): ${g.join(" · ")}. ` +
    (s && s.changeover
      ? `Shorter stretches with no music are not logger downtime. Until ${s.changeover} the ` +
        `station ran a fixed daily grid of live shows. `
      : "") +
    `Holiday music can replace the regular playlist before Christmas. ${seasonHistory()}`;
}

// ---------- routing ----------
function onGlobalClick(e) {
  const a = e.target.closest("[data-artist]");
  if (a) { location.hash = "artist/" + encodeURIComponent(a.dataset.artist); return; }
  const s = e.target.closest("[data-sid]");
  if (s) location.hash = "song/" + s.dataset.sid;
}
function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  const detail = $("#detail");
  if (h.startsWith("song/")) showDetail(songPage(+h.slice(5)));
  else if (h.startsWith("artist/")) showDetail(artistPage(h.slice(7)));
  else {
    detail.hidden = true; detail.replaceChildren();
    $("#home").hidden = false;
  }
}
function showDetail(node) {
  const detail = $("#detail");
  $("#home").hidden = true;
  detail.replaceChildren(node);
  detail.hidden = false;
  window.scrollTo(0, 0);
}
function backLink() {
  const a = el("a", "backlink", "← All the charts");
  a.href = "#";
  return a;
}

// ---------- scans ----------
let OUTAGES = null;
function overlapsOutage(a, b) {
  if (!OUTAGES) OUTAGES = META.gaps.map(([s, e]) =>
    [dayKeyOf(s) * DAY_MS, (dayKeyOf(e) + 1) * DAY_MS]);
  return OUTAGES.some(([s, e]) => a < e && b > s);
}
function scanPlays(match) {
  const times = [], byHour = new Array(24).fill(0), byDow = new Array(7).fill(0);
  for (let i = 0; i < N; i++) {
    if (!match(SID[i])) continue;
    times.push(i);
    byHour[LHOUR[i]]++;
    byDow[LDOW[i]]++;
  }
  return { times, byHour, byDow };
}
function statRow(pairs) {
  const row = el("div", "statrow");
  for (const [v, l] of pairs) {
    if (v == null) continue;
    const d = el("div");
    d.append(el("div", "v", v), el("div", "l", l));
    row.append(d);
  }
  return row;
}

// ---------- song page ----------
function songPage(sid) {
  if (!SONGS[sid]) return el("p", "sub", "Unknown song.");
  const [artist, song, art, total] = SONGS[sid];
  const page = el("div", "page");
  page.append(backLink());

  const head = el("div", "pagehead");
  head.append(coverPlay(sid, art, song, "xl"));
  const ht = el("div");
  ht.append(el("p", "eyebrow", "Song"), el("h1", null, song));
  const link = el("button", "artistlink", artist);
  link.dataset.artist = artist;
  ht.append(link);
  const st = statusOf(sid);
  const badge = el("p", "badgeline");
  badge.append(el("span", "badge s-" + st, statusLabel(st)),
               el("span", "badgenote", statusNote(st)));
  ht.append(badge);
  ht.append(ytButton(sid));
  head.append(ht);
  page.append(head);

  const sc = scanPlays(s => s === sid);
  const first = T[sc.times[0]], last = T[sc.times[sc.times.length - 1]];
  const spanDays = Math.max(1, (last - first) / DAY_MS);
  // Stretches that straddle logger downtime aren't the station resting the
  // song, they're us not listening — so they don't count as silence.
  const gaps = [], clean = [];
  for (let i = 1; i < sc.times.length; i++) {
    const a = T[sc.times[i - 1]], b = T[sc.times[i]];
    gaps.push(b - a);
    if (!overlapsOutage(a, b)) clean.push(b - a);
  }
  const longest = clean.length ? Math.max(...clean) : 0;
  const sorted = gaps.slice().sort((a, b) => a - b);
  const q = f => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
  const median = sorted.length ? sorted[sorted.length >> 1] : 0;
  const shortest = sorted.length ? sorted[0] : 0;
  const peakHour = sc.byHour.indexOf(Math.max(...sc.byHour));

  page.append(statRow([
    [fmtInt(total), "total plays"],
    [`#${fmtInt(S_RANK[sid])}`, "all-time rank"],
    [(total / spanDays * 7).toFixed(1), "plays per week"],
    [dateFmt.format(new Date(first)), "first heard"],
    [dateFmt.format(new Date(last)), "last heard"],
    [median ? fmtDur(median) : null, "typical wait between plays"],
    // The middle half of the waits. A median on its own reads as a schedule;
    // the spread is what says whether there is one.
    [sorted.length >= 8 ? `${fmtDur(q(0.25))} – ${fmtDur(q(0.75))}` : null,
     "the middle half of its waits"],
    [shortest ? fmtDur(shortest) : null, "shortest wait ever"],
    [longest ? fmtDur(longest) : null, "longest silence"],
    [`${hourLabel(peakHour)}–${hourLabel((peakHour + 1) % 24)}`, "favourite hour"],
  ]));
  page.append(windowRow(sid));
  if (sorted.length >= 12) page.append(gapCard(sorted));

  page.append(scatterCard(sc.times, "Every play, one dot",
    "Date across, time of day down. Vertical bands are days it was hammered. A " +
    "dot sitting high or low the whole way across means it only ever gets " +
    "scheduled at that time."));

  page.append(weeklyCard(sc.times, "Plays per week",
    "Every week since logging began. Tall clusters are spells in heavy rotation, " +
    "and stretches on the baseline are the song sitting out."));
  page.append(twoUp(
    chartCard("By hour of day", barChart(sc.byHour, i => hourLabel(i), 3), "Your local time."),
    chartCard("By day of week", barChart(sc.byDow, i => DOW_LABELS[i], 1), null)));

  page.append(recentPlaysCard(sc.times, `Last plays of “${song}”`));

  const sibs = ARTISTS.get(artist).ids.filter(i => i !== sid)
    .sort((a, b) => SONGS[b][3] - SONGS[a][3]);
  if (sibs.length) {
    const card = el("div", "card");
    card.append(el("h3", "cardtitle", `More from ${artist}`));
    const list = el("div", "ranklist");
    renderRankList(list, sibs.slice(0, 10).map(id => ({
      sid: id, n: SONGS[id][3], t1: SONGS[id][1], t2: "", art: SONGS[id][2] })));
    card.append(list);
    page.append(card);
  }
  document.title = `${song} by ${artist} · Recently played at Walmart`;
  return page;
}

// ---------- artist page ----------
function artistPage(name) {
  const a = ARTISTS.get(name);
  if (!a) return el("p", "sub", "Unknown artist.");
  const page = el("div", "page");
  page.append(backLink());

  const ids = a.ids.slice().sort((x, y) => SONGS[y][3] - SONGS[x][3]);
  const head = el("div", "pagehead");
  head.append(coverNode(SONGS[ids[0]][2], name, "xl"));
  const ht = el("div");
  ht.append(el("p", "eyebrow", "Artist"), el("h1", null, name));
  ht.append(el("p", "sub", `${fmtInt(a.total)} plays across ${fmtInt(ids.length)} ` +
    `song${ids.length > 1 ? "s" : ""}`));
  head.append(ht);
  page.append(head);

  const idSet = new Set(ids);
  const sc = scanPlays(s => idSet.has(s));
  const first = T[sc.times[0]], last = T[sc.times[sc.times.length - 1]];
  const spanDays = Math.max(1, (last - first) / DAY_MS);
  const peakHour = sc.byHour.indexOf(Math.max(...sc.byHour));

  page.append(statRow([
    [fmtInt(a.total), "total plays"],
    [`#${a.rank}`, "artist rank"],
    [fmtInt(ids.length), "songs in the log"],
    [`${(a.total / META.total_plays * 100).toFixed(2)}%`, "of all airtime"],
    [(a.total / spanDays * 7).toFixed(1), "plays per week"],
    [dateFmt.format(new Date(first)), "first heard"],
    [dateFmt.format(new Date(last)), "last heard"],
    [`${hourLabel(peakHour)}–${hourLabel((peakHour + 1) % 24)}`, "favourite hour"],
  ]));

  const card = el("div", "card");
  card.append(el("h3", "cardtitle", "Every song, most played first"));
  const list = el("div", "ranklist");
  renderRankList(list, ids.map(id => ({
    sid: id, n: SONGS[id][3], t1: SONGS[id][1],
    t2: `${pct(SONGS[id][3] / a.total)} of their airtime`, art: SONGS[id][2] })));
  card.append(list);
  page.append(card);

  page.append(scatterCard(sc.times, "Every play, one dot",
    `Date across, time of day down, with every ${name} play in the log.`));
  page.append(weeklyCard(sc.times, "Plays per week",
    `Every week since logging began, counting all ${fmtInt(ids.length)} ` +
    `song${ids.length > 1 ? "s" : ""}.`));
  page.append(twoUp(
    chartCard("By hour of day", barChart(sc.byHour, i => hourLabel(i), 3), "Your local time."),
    chartCard("By day of week", barChart(sc.byDow, i => DOW_LABELS[i], 1), null)));

  page.append(recentPlaysCard(sc.times, `Last plays from ${name}`));
  document.title = `${name} · Recently played at Walmart`;
  return page;
}

function twoUp(a, b) {
  const row = el("div", "cols2");
  row.append(a, b);
  return row;
}
// Recent-window counts. A total play count says how big a song has been; these
// say whether it is anything now.
function windowRow(sid) {
  const rot = META.rotation, st = statusOf(sid);
  const card = el("div", "card windows");
  card.append(el("h3", "cardtitle", "Lately"));
  const row = el("div", "statrow flat");
  for (const [v, l] of [
    [fmtInt(S_N7[sid]), "last 7 days"],
    [fmtInt(S_N30[sid]), "last 30 days"],
    [fmtInt(S_N90[sid]), "last 90 days"],
    ...(rot.holiday
      ? [[fmtInt(S_NWIN[sid]), "on this year's holiday playlist"],
         IS_HOLIDAY.has(sid)
           ? [fmtInt(S_NPREV[sid]), "on last year's"]
           : [fmtInt(S_NREG[sid]), `in the ${rot.base_days} days before it`]]
      : [[fmtInt(S_NWIN[sid]), `this ${rot.base_days}-day window`],
         [fmtInt(S_NPREV[sid]), "the window before"]]),
  ]) {
    const d = el("div");
    d.append(el("div", "v", v), el("div", "l", l));
    row.append(d);
  }
  card.append(row);
  const delta = S_NWIN[sid] - S_NPREV[sid];
  card.append(el("p", "sub",
    st === "paused" ? `On pause since ${dayName(TAKEOVERS[TAKEOVERS.length - 1].from)}, when the ` +
                      `holiday playlist took over.`
    : st === "seasonal" ? "Holiday music, so it normally only plays around Christmas."
    : rot.holiday ? "The holiday playlist is running, so only holiday music is in rotation."
    : delta === 0
    ? "Holding steady against the previous window."
    : `${delta > 0 ? "Up" : "Down"} ${fmtInt(Math.abs(delta))} plays against the previous window.`));
  return card;
}

// Every individual play as a dot: date across, time of day down. This is the
// one chart that shows rotation spells and dayparting at the same time — a
// song entering rotation appears as a wall of dots, and one that only ever
// plays overnight sits in a band at the bottom.
function scatterCard(times, title, note) {
  const W = 900, H = 240, left = 34, right = 10, top = 10, bottom = 24;
  const iw = W - left - right, ih = H - top - bottom;
  const d0 = LDAY[0], d1 = LDAY[N - 1];
  const span = Math.max(1, d1 - d0);
  const x = k => left + ((k - d0) / span) * iw;
  const y = mins => top + (mins / 1440) * ih;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg pickable", role: "img",
    "aria-label": `${title}: one dot per play, date across and time of day down` });

  for (const [ga, gb] of META.gaps) {
    const xa = x(dayKeyOf(ga)), xb = x(dayKeyOf(gb) + 1);
    svg.append(svgEl("rect", { x: xa, y: top, width: Math.max(1.5, xb - xa), height: ih,
      fill: "var(--gap-band)" }));
  }
  for (let h = 0; h <= 24; h += 6) {
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y(h * 60), y2: y(h * 60),
      class: h === 0 || h === 24 ? "axis-line" : "grid-line" }));
    if (h < 24) svg.append(svgText(left - 6, y(h * 60) + 10, hourLabel(h), "end"));
  }
  let lastMonth = -1;
  for (let k = d0; k <= d1; k++) {
    const dt = dateFromKey(k);
    if (dt.getUTCDate() <= 3 && dt.getUTCMonth() !== lastMonth && dt.getUTCMonth() % 3 === 0) {
      lastMonth = dt.getUTCMonth();
      svg.append(svgText(x(k), H - 7, keyMonthFmt.format(dt), "middle"));
    }
  }
  // Hover and selection bands go in before the dots so the dots stay on top and
  // a selected stretch reads as a tint behind them rather than a wash over them.
  const sel = svgEl("rect", { y: top, height: ih, fill: "var(--series-1)", opacity: 0.16,
    stroke: "var(--series-1)", "stroke-width": 1, "stroke-opacity": 0.5, visibility: "hidden" });
  const band = svgEl("rect", { y: top, height: ih, fill: "var(--series-1)", opacity: 0.12,
    visibility: "hidden" });
  svg.append(sel, band);

  // Low opacity so overlapping dots build up: a dense spell reads darker
  // without needing a separate density chart.
  for (const i of times) {
    const d = new Date(T[i]);
    svg.append(svgEl("circle", { cx: x(LDAY[i]).toFixed(1),
      cy: y(d.getHours() * 60 + d.getMinutes()).toFixed(1),
      r: 1.7, fill: "var(--series-1)", opacity: 0.55 }));
  }

  // The dots say when a song plays; on their own they can't say how many times
  // it played on the 4th, which the day grid this chart replaced could answer by
  // hovering a square. So the date axis is queryable: hover a day for its count
  // and the clock times behind it, drag across a stretch for that stretch's
  // total. The readout under the chart survives the pointer leaving, because
  // "how many between these two dates" is a number you want to keep looking at.
  const byDay = new Map(), playsByDay = new Map();
  for (const i of times) {
    byDay.set(LDAY[i], (byDay.get(LDAY[i]) || 0) + 1);
    const a = playsByDay.get(LDAY[i]);
    if (a) a.push(i); else playsByDay.set(LDAY[i], [i]);
  }
  const dw = iw / (span + 1);                 // one day's width, in viewBox units
  const dayAt = ev => {
    const r = svg.getBoundingClientRect();
    const px = (ev.clientX - r.left) / r.width * W;
    return Math.max(d0, Math.min(d1, d0 + Math.round((px - left) / iw * span)));
  };
  const place = (rect, a, b) => {
    const xa = x(a) - dw / 2, xb = x(b) + dw / 2;
    rect.setAttribute("x", xa.toFixed(1));
    rect.setAttribute("width", Math.max(2, xb - xa).toFixed(1));
    rect.setAttribute("visibility", "visible");
  };
  const plays = n => `${fmtInt(n)} play${n === 1 ? "" : "s"}`;
  const countIn = (a, b) => {
    let n = 0;
    for (let k = a; k <= b; k++) n += byDay.get(k) || 0;
    return n;
  };
  const clockTimes = k => (playsByDay.get(k) || []).map(i => timeFmt.format(new Date(T[i])));
  const dayTip = (ev, k) => {
    const list = clockTimes(k);
    const shown = list.length > 8 ? list.slice(0, 8).concat([`+${list.length - 8} more`]) : list;
    showTip(ev, plays(byDay.get(k) || 0), keyDayFmt.format(dateFromKey(k)),
      shown.length ? [shown.join(" · ")] : null);
  };
  const rangeTip = (ev, a, b) => showTip(ev, plays(countIn(a, b)),
    `${keyDateFmt.format(dateFromKey(a))} – ${keyDateFmt.format(dateFromKey(b))}`,
    [`${b - a + 1} days`]);

  // The readout is a form, not a caption. Fifteen months of log across 900
  // units is barely a pixel a day, so a drag can land on "Jul 3 – Jul 7" when
  // the question was about the 4th to the 6th — the two date fields are how
  // you say exactly which days you meant. Dragging fills them in; editing
  // either one moves the selection.
  const bar = el("div", "rangebar");
  bar.hidden = true;
  const nOut = el("span", "rb-n");
  const spanOut = el("span", "rb-w");
  const daysRow = el("span", "rb-days");
  const dateIn = () => {
    const n = el("input", "rb-date");
    n.type = "date";
    n.min = isoFromKey(d0);
    n.max = isoFromKey(d1);
    return n;
  };
  const fromIn = dateIn(), toIn = dateIn();
  const clearBtn = el("button", "rb-x", "clear");
  bar.append(nOut, el("span", "rb-w", "from"), fromIn, el("span", "rb-w", "to"), toIn,
             spanOut, clearBtn, daysRow);
  clearBtn.addEventListener("click", () => {
    sel.setAttribute("visibility", "hidden");
    bar.hidden = true;
  });
  for (const input of [fromIn, toIn])
    input.addEventListener("change", () => {
      if (!fromIn.value || !toIn.value) return;
      let a = dayKeyOf(fromIn.value), b = dayKeyOf(toIn.value);
      if (b < a) [a, b] = [b, a];
      a = Math.max(d0, Math.min(d1, a));
      b = Math.max(d0, Math.min(d1, b));
      place(sel, a, b);
      readout(a, b);
    });

  function readout(a, b) {
    nOut.textContent = plays(countIn(a, b));
    fromIn.value = isoFromKey(a);
    toIn.value = isoFromKey(b);
    spanOut.textContent = a === b ? `· ${keyDowFmt.format(dateFromKey(a))}`
                                  : `· ${b - a + 1} days`;
    daysRow.replaceChildren();
    if (a === b) {
      // One day: the clock times are the whole answer, up to the point where
      // the chips stop being a readable line and start being a wall.
      const list = clockTimes(a);
      for (const t of list.slice(0, 20)) daysRow.append(el("span", "rb-d hit", t));
      if (list.length > 20) daysRow.append(el("span", "rb-d", `+${list.length - 20} more`));
    } else if (b - a + 1 <= 21) {
      // Short ranges get the day-by-day split, because a three-day total is
      // usually asked as a way of getting at the individual days.
      for (let k = a; k <= b; k++) {
        const c = byDay.get(k) || 0;
        daysRow.append(el("span", c ? "rb-d hit" : "rb-d",
          `${keyShortFmt.format(dateFromKey(k))} ${c}`));
      }
    }
    bar.hidden = false;
  }

  let anchor = null, dragging = false;
  svg.addEventListener("pointerdown", ev => {
    // Touch keeps its default behaviour so the page still scrolls under a
    // finger; a tap selects a single day on pointerup instead.
    if (ev.pointerType === "touch") return;
    ev.preventDefault();
    anchor = dayAt(ev);
    dragging = true;
    svg.setPointerCapture(ev.pointerId);
    band.setAttribute("visibility", "hidden");
    place(sel, anchor, anchor);
  });
  svg.addEventListener("pointermove", ev => {
    const k = dayAt(ev);
    if (dragging) {
      const a = Math.min(anchor, k), b = Math.max(anchor, k);
      place(sel, a, b);
      rangeTip(ev, a, b);
    } else {
      place(band, k, k);
      dayTip(ev, k);
    }
  });
  svg.addEventListener("pointerup", ev => {
    const k = dayAt(ev);
    if (ev.pointerType === "touch") { place(sel, k, k); readout(k, k); return; }
    if (!dragging) return;
    dragging = false;
    const a = Math.min(anchor, k), b = Math.max(anchor, k);
    place(sel, a, b);
    readout(a, b);
  });
  svg.addEventListener("pointercancel", () => { dragging = false; });
  svg.addEventListener("pointerleave", () => {
    band.setAttribute("visibility", "hidden");
    hideTip();
  });

  // ownTips: this chart drives the tooltip itself, and attachCellTips would
  // hide it on every move over a dot that carries no data-tip of its own.
  const card = chartCard(title, svg, note, true);
  card.append(el("p", "hintline",
    "Hover a day for that day's plays, or drag across the chart to total a stretch of days — " +
    "then fine-tune the dates to the exact ones you meant."));
  card.append(bar);
  return card;
}
// This song's own version of the station-wide recurrence chart: how long it
// waits before coming back. The station's floor shows up here as an empty left
// edge, and a song with a genuinely erratic rotation shows up as a long tail.
function gapCard(sorted) {
  const r = META.recurrence;
  const bins = (r && r.hist.map(b => b[0])) || [0, 4, 8, 12, 16, 20, 24, 30, 36, 48, 72, 120, 168];
  const edges = bins.concat([Infinity]);
  const counts = edges.slice(0, -1).map((lo, i) =>
    sorted.filter(g => g >= lo * 3600000 && g < edges[i + 1] * 3600000).length);

  const W = 460, H = 160, left = 30, right = 8, top = 10, bottom = 34;
  const iw = W - left - right, ih = H - top - bottom;
  const maxV = Math.max(1, ...counts);
  const bw = iw / counts.length;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": "How long this song waits before playing again" });
  for (const v of [0, maxV]) {
    const y = top + ih - (v / maxV) * ih;
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y, y2: y,
      class: v === 0 ? "axis-line" : "grid-line" }));
    svg.append(svgText(left - 5, y + 4, fmtInt(v), "end"));
  }
  counts.forEach((n, i) => {
    if (n) {
      const bh = Math.max(1.5, (n / maxV) * ih);
      const rect = svgEl("rect", { x: left + i * bw + bw * 0.12, y: top + ih - bh,
        width: Math.max(1.5, bw * 0.76), height: bh, rx: 1.5, fill: "var(--series-1)" });
      rect.dataset.tip = JSON.stringify({
        v: `${fmtInt(n)} time${n === 1 ? "" : "s"}`,
        l: edges[i + 1] === Infinity ? `waited more than ${bins[i]} hours`
                                     : `waited ${bins[i]}–${edges[i + 1]} hours` });
      svg.append(rect);
    }
    if (i % 3 === 0)
      svg.append(svgText(left + i * bw + bw / 2, H - 16,
        edges[i + 1] === Infinity ? `${bins[i]}h+` : `${bins[i]}h`, "middle"));
  });
  svg.append(svgText(left, H - 4, "time until it played again", "start"));
  return chartCard("How long before it came back", svg,
    `Every gap between one play and the next, all ${fmtInt(sorted.length)} of them. ` +
    `The empty bins on the left are the station's rule against repeating a song too soon.`);
}
function recentPlaysCard(times, title) {
  const card = el("div", "card");
  card.append(el("h3", "cardtitle", title));
  const list = el("div", "playlog");
  for (const i of times.slice(-40).reverse()) {
    const row = el("div", "logrow");
    row.append(el("time", null, dtFmt.format(new Date(T[i]))));
    const [ar, sg] = SONGS[SID[i]];
    row.append(el("span", "lt", sg), el("span", "la", ar));
    list.append(row);
  }
  card.append(list);
  return card;
}
// Plays per week across the whole log: one column per Monday-start week, height
// is the play count.
//
// This replaced a GitHub-contribution-style day grid. The grid looked good but
// it was encoding almost nothing: no song in the log has ever managed more than
// two plays in a single day, so three shades of blue were carrying a variable
// that is effectively "played" / "played twice". Weekly totals run 0–10 for a
// top song, which is a real range worth encoding — and encoding it as bar
// height puts the number on an axis, so the totals can be read without hovering
// every square. Rotation spells and dormant runs still read at a glance; a
// dormant week is now a visible zero on the baseline rather than a pale square.
//
// The x-axis geometry matches scatterCard() deliberately, so the two charts
// stack with aligned time axes and can be read straight down.
function weeklyCard(times, title, note) {
  const W = 900, H = 200, left = 34, right = 10, top = 12, bottom = 26;
  const iw = W - left - right, ih = H - top - bottom;

  // Weeks are bucketed from the Monday on or before the first logged day, so
  // the buckets line up with the day-of-week chart's Monday = 0 convention.
  const d0 = LDAY[0], d1 = LDAY[N - 1];
  const start = d0 - ((dateFromKey(d0).getUTCDay() + 6) % 7);
  const weeks = Math.ceil((d1 - start + 1) / 7);
  const vals = new Array(weeks).fill(0), byDay = new Map();
  for (const i of times) {
    vals[Math.floor((LDAY[i] - start) / 7)]++;
    byDay.set(LDAY[i], (byDay.get(LDAY[i]) || 0) + 1);
  }

  // A tick step that lands on 1/2/5/10/… so the gridlines read as round
  // numbers whether the song peaks at 3 plays a week or 30.
  const peak = Math.max(1, ...vals);
  const step = [1, 2, 5, 10, 20, 50, 100].find(v => peak / v <= 4) || 200;
  const maxV = Math.ceil(peak / step) * step;

  const x = w => left + (w / weeks) * iw;
  const y = v => top + ih - (v / maxV) * ih;
  const bw = iw / weeks;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": `${title}: one column per week, height is the play count` });

  // Logger downtime under the bars, so a run of empty weeks reads as "we
  // weren't listening" rather than "the station dropped it".
  for (const [ga, gb] of META.gaps) {
    const xa = x((dayKeyOf(ga) - start) / 7), xb = x((dayKeyOf(gb) + 1 - start) / 7);
    svg.append(svgEl("rect", { x: xa, y: top, width: Math.max(1.5, xb - xa),
      height: ih, fill: "var(--gap-band)" }));
  }
  for (let v = 0; v <= maxV; v += step) {
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y(v), y2: y(v),
      class: v === 0 ? "axis-line" : "grid-line" }));
    if (v > 0) svg.append(svgText(left - 6, y(v) + 4, String(v), "end"));
  }
  let lastMonth = -1;
  for (let w = 0; w < weeks; w++) {
    const dt = dateFromKey(start + w * 7);
    if (dt.getUTCDate() <= 7 && dt.getUTCMonth() !== lastMonth && dt.getUTCMonth() % 3 === 0) {
      lastMonth = dt.getUTCMonth();
      svg.append(svgText(x(w) + bw / 2, H - 7, keyMonthFmt.format(dt), "middle"));
    }
  }
  // The first and last buckets are usually part-weeks — logging began mid-week
  // and today is mid-week — so their totals sit low through no fault of the
  // song. They're dimmed and labelled rather than dropped, since the newest
  // bar is the one people look at first.
  vals.forEach((v, w) => {
    if (!v) return;
    const partial = w === 0 || w === weeks - 1;
    const h = Math.max(1.5, (v / maxV) * ih);
    const rect = svgEl("rect", { x: x(w) + bw * 0.15, y: top + ih - h,
      width: Math.max(1.2, bw * 0.7), height: h, rx: Math.min(1.5, bw / 4),
      fill: "var(--series-1)", opacity: partial ? 0.45 : 1 });
    const wk = dateFromKey(start + w * 7);
    // A weekly total is the wrong grain for "did it play on the 4th", so the
    // bar hands back the days it is made of rather than making that a trip to
    // another chart. Only the days with plays are listed — the empty ones are
    // the majority and say nothing.
    const split = [];
    for (let r = 0; r < 7; r++) {
      const c = byDay.get(start + w * 7 + r) || 0;
      if (c) split.push(`${DOW_LABELS[r]} ${keyShortFmt.format(dateFromKey(start + w * 7 + r))} · ${c}`);
    }
    rect.dataset.tip = JSON.stringify({
      v: `${v} play${v === 1 ? "" : "s"}`,
      l: `week of ${keyDateFmt.format(wk)}${partial ? " · part week" : ""}`,
      x: split });
    svg.append(rect);
  });

  const card = chartCard(title, svg, note);
  if (META.gaps.length) {
    const legend = el("div", "bandkey");
    legend.append(el("i"), el("span", null, "shaded — logger down, so those weeks have no data"));
    card.append(legend);
  }
  return card;
}
function chartCard(title, svg, note, ownTips) {
  const card = el("div", "card");
  card.append(el("h3", "cardtitle", title));
  if (note) card.append(el("p", "sub", note));
  const wrap = el("div", "chart-wrap");
  wrap.append(svg);
  card.append(wrap);
  if (!ownTips) attachCellTips(svg);
  return card;
}
function fmtDur(ms) {
  const h = ms / 3600000;
  if (h < 48) return `${h.toFixed(1)}h`;
  const d = h / 24;
  return d < 60 ? `${Math.round(d)} days` : `${(d / 30.44).toFixed(1)} months`;
}
function barChart(vals, labelFor, labelEvery, tipFmt) {
  const W = 460, H = 150, left = 30, right = 6, top = 8, bottom = 22;
  const iw = W - left - right, ih = H - top - bottom;
  const maxV = Math.max(1, ...vals);
  const bw = iw / vals.length;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart-svg", role: "img",
    "aria-label": "Play counts" });
  const ticks = [0, Math.round(maxV / 2), maxV];
  for (const v of ticks) {
    const y = top + ih - (v / maxV) * ih;
    svg.append(svgEl("line", { x1: left, x2: W - right, y1: y, y2: y,
      class: v === 0 ? "axis-line" : "grid-line" }));
    svg.append(svgText(left - 5, y + 4, fmtInt(v), "end"));
  }
  vals.forEach((v, i) => {
    if (v) {
      const bh = Math.max(1.5, (v / maxV) * ih);
      const rect = svgEl("rect", { x: left + i * bw + bw * 0.12, y: top + ih - bh,
        width: Math.max(1.5, bw * 0.76), height: bh, rx: Math.min(2, bw / 4),
        fill: "var(--series-1)" });
      rect.dataset.tip = JSON.stringify({
        v: tipFmt ? tipFmt(v) : `${fmtInt(v)} plays`, l: labelFor(i) });
      svg.append(rect);
    }
    if (i % labelEvery === 0 && bw * labelEvery > 24)
      svg.append(svgText(left + i * bw + bw / 2, H - 7, labelFor(i), "middle"));
  });
  return svg;
}

// ---------- svg + tooltip utils ----------
function svgEl(tag, attrs) {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
  return n;
}
function svgText(x, y, str, anchor) {
  const t = svgEl("text", { x, y, "text-anchor": anchor || "start" });
  t.textContent = str;
  return t;
}
// The tooltip is a single div that stays parented to <body> and is positioned
// in viewport coordinates. It must never be moved into a chart's wrapper: the
// containers charts live in get replaceChildren()'d on every re-render and
// route change, which would take the tooltip with them and leave $("#tip")
// null for the rest of the session.
function showTip(ev, value, label, lines) {
  const tip = $("#tip");
  tip.replaceChildren(el("div", "tv", value), el("div", "tl", label));
  for (const s of lines || []) tip.append(el("div", "tx", s));
  tip.style.display = "block";
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  let tx = ev.clientX + 14, ty = ev.clientY - 10;
  if (tx + tw + 8 > window.innerWidth) tx = ev.clientX - tw - 14;
  ty = Math.max(8, Math.min(ty, window.innerHeight - th - 8));
  tip.style.left = Math.max(8, tx) + "px";
  tip.style.top = ty + "px";
}
function hideTip() { $("#tip").style.display = "none"; }
function attachCellTips(svg) {
  svg.addEventListener("pointermove", ev => {
    const c = ev.target.closest("[data-tip]");
    if (!c) { hideTip(); return; }
    const d = JSON.parse(c.dataset.tip);
    showTip(ev, d.v, d.l, d.x);
  });
  svg.addEventListener("pointerleave", hideTip);
}
