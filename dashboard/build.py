#!/usr/bin/env python3
"""
Build the static dashboard data files from data/radio_plays.duckdb.

Emits into dashboard/site/data/:
  songs.json  — [[artist, song, artwork_file|null, total_plays, youtube_id|null], ...];
                song id = index
  plays.json  — {"t0": <epoch-minute>, "dt": [...], "s": [...]}
                delta-encoded UTC epoch-minutes + song ids, ascending
  meta.json   — totals, recording gaps, rotation inference, records & oddities,
                dataset coverage
  plays.csv / plays.parquet — full play log (played_at_utc, artist, song)
                for public download; linked from the site footer

Anything a browser can derive in one pass over plays.json (per-song play counts,
recent-window totals, gaps between plays) is deliberately left to the client —
only cross-song work that would need the whole log resident is precomputed here.

Also copies the 150px artwork thumbs used by the site into site/artwork/.

The YouTube ids come from youtube/links.tsv, which scripts/fetch_youtube.py
writes and a person can correct by hand. A song with no id there just gets no
play button; the site falls back to a YouTube search link.

Run after scripts/update_duckdb.py. Pure read of the DB.
"""
import csv
import json
import random
import shutil
import sys
from bisect import bisect_left, bisect_right
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from math import sqrt
from pathlib import Path
from statistics import median, pstdev
from zoneinfo import ZoneInfo

import duckdb

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "radio_plays.duckdb"
SITE = Path(__file__).resolve().parent / "site"
DATA_OUT = SITE / "data"
ART_SRC = ROOT / "artwork" / "artwork_small"
ART_OUT = SITE / "artwork"
YT_LINKS = ROOT / "youtube" / "links.tsv"

CT = ZoneInfo("America/Chicago")

ROTATION_WINDOW_DAYS = 28
ROTATION_MIN_PLAYS = 3

# What counts as the logger being down, as opposed to the stream simply not
# reporting a track. Deliberately conservative: hour-long gaps are common
# and *structured* — they land on the same Central-time hours every day, which
# is the live-show grid, not failure (see build_silence). Only multi-hour holes
# get called downtime, and in practice every one of those runs half a day or
# more.
OUTAGE_MIN_MINUTES = 6 * 60

# Days after an outage before a "first heard on" date can be believed.
INTAKE_SETTLE_DAYS = 7

# Gaps long enough to be worth reporting, but short enough to be the show grid
# rather than the logger.
QUIET_MIN_MINUTES = 45

# An hour counts as off air if it logged at most this many track changes. Not
# zero: a song that starts a minute before the top of the hour still lands one
# row inside it, which is why the midnight block looked half-hearted when this
# was a zero test. The distribution is starkly bimodal — across the grid era,
# hours inside a show slot come in at 0, 1, 2 or 3 changes (3,756 of them) or at
# 12+ (290, the December suspension); nothing at all lands in between.
SILENT_MAX_PLAYS = 2

# A day is "gridded" if this many Central-time hours were off air. The show
# blocks take out seven a day; a day running music round the clock takes out
# none. Nothing sits in between, so the cut is safe.
GRID_MIN_SILENT_HOURS = 4

# The station's own published schedule (its programming page, as kept locally in
# radio_schedule_table.html). Only the personality shows are listed here, and
# only because the log independently says they are the silent hours: every slot
# below is a metadata blackout, and every music block on the same schedule —
# Walmart World Music, Walmart World Overnights, the 8–10a Sensory Hours —
# reports track changes as normal. The names are the station's; the hours below
# are what the log actually shows, recomputed every build.
WEEKDAYS, WEEKEND, EVERY_DAY = frozenset(range(5)), frozenset({5, 6}), frozenset(range(7))
SHOWS = [
    ("The Chris Show", [(6, 8, WEEKDAYS), (6, 7, WEEKEND), (18, 19, EVERY_DAY)]),
    ("The Bo Show", [(0, 1, EVERY_DAY), (12, 13, EVERY_DAY)]),
    ("Kirby Gwen & Friends", [(3, 4, EVERY_DAY), (15, 16, EVERY_DAY)]),
]

# "Seasonal" is derived, not keyword-matched: a song whose plays cluster in the
# run-up to Christmas. This window only decides which *songs* are holiday music,
# and is deliberately loose; when the holiday playlist starts and stops is read
# off the log by find_takeovers().
SEASON_START = (11, 15)
HOLIDAY_MIN_PLAYS = 20
HOLIDAY_SHARE = 0.9

# A takeover is a stretch where holiday music has replaced the playlist rather
# than been mixed into it. Judged on runs of consecutive plays (40 is about two
# hours), so one stray track — the Bangles' "Hazy Shade Of Winter" turns up all
# through November — can't start the season, and neither can a year like 2024,
# when holiday songs were only about one play in five.
TAKEOVER_RUN = 40
TAKEOVER_SHARE = 0.6
TAKEOVER_MERGE_MINUTES = 7 * 1440

# Night is defined on the station's own clock (Central — Walmart's HQ timezone
# and the timezone its published schedule used), not the viewer's.
NIGHT_HOURS = set([23, 0, 1, 2, 3, 4, 5])
SKEW_WINDOW_DAYS = 56
SKEW_MIN_PLAYS = 10

# --- recurrence -------------------------------------------------------------
# How long the station waits before playing a song again. A play count says how
# much a track is worth to the station; the interval says how the scheduler is
# built, which is the question the rest of the site can't reach.
RECUR_MIN_PLAYS = 4       # plays in the window before a median interval means anything
RECUR_CV_MIN_PLAYS = 8    # and before the spacing test is worth running
# Bands on the median interval. Deliberately phrased as a listener would
# experience them, like TIERS, rather than as bucket edges.
RECUR_BANDS = [
    (0, 12, "Several times a day", "you could hear it twice in one shift"),
    (12, 28, "About once a day", "you would hear it on most shifts"),
    (28, 56, "Every day or two", "familiar, but not every visit"),
    (56, 120, "A couple of times a week", "you would have to be in a lot"),
    (120, 10**9, "Weekly at most", "the deep end of the pool"),
]
# Histogram edges in hours, chosen so the floor below is legible: the interesting
# structure is all under three days, and the tail past that is one bucket.
RECUR_BINS = [0, 4, 8, 12, 16, 20, 24, 30, 36, 48, 72, 120, 168, 10**9]
# The spacing null: plays dropped at random in the window, subject only to the
# station's own observed minimum separation. Sampled exactly rather than by
# rejection — n points in [0, W] no closer than f apart is n uniform points in
# [0, W − (n−1)f] with i·f added back to the i-th. Rejection sampling would
# have silently dropped every high-rotation song (the ones that can barely fit),
# which is the half of the catalogue the question is about.
RECUR_SEED = 7

# Play tiers, by plays in the 28-day window. (label, min_plays, blurb)
TIERS = [
    ("Heavy", 28, "at least once a day"),
    ("Regular", 14, "every other day or so"),
    ("Weekly", 7, "roughly twice a week"),
    ("Occasional", 3, "a few times a month"),
    ("One-off", 1, "once or twice, then gone"),
]


def ct_hour(ts_utc: datetime) -> int:
    """Central hour of a UTC-aware timestamp."""
    return ts_utc.astimezone(CT).hour


def ct_date(minute):
    return datetime.fromtimestamp(minute * 60, timezone.utc).astimezone(CT).date()


def long_date(d):
    return f"{d.strftime('%B')} {d.day}"


# --- the holiday playlist ----------------------------------------------------
# For about four weeks a year the station runs a different playlist. Everything
# that says "right now" or "compared with last month" has to know about that, or
# it reports the regular catalogue as retired in December and as new in January.
# So the log is treated as two interleaved timelines: holiday takeovers, and
# regular time, which steps over them. app.js mirrors these four functions.

def find_takeovers(seq, holiday):
    """
    Stretches where holiday music replaced the playlist, as inclusive
    (first_minute, last_minute) spans, and whether the last one is still going.
    """
    need = TAKEOVER_RUN * TAKEOVER_SHARE
    spans, hits, active = [], 0, False
    for i, (m, sid) in enumerate(seq):
        hits += sid in holiday
        if i >= TAKEOVER_RUN:
            hits -= seq[i - TAKEOVER_RUN][1] in holiday
        active = i >= TAKEOVER_RUN - 1 and hits >= need
        if not active:
            continue
        run = [t for t, x in seq[i - TAKEOVER_RUN + 1:i + 1] if x in holiday]
        if spans and run[0] - spans[-1][1] <= TAKEOVER_MERGE_MINUTES:
            spans[-1][1] = run[-1]
        else:
            spans.append([run[0], run[-1]])
    if active:
        spans[-1][1] = seq[-1][0]
    return [tuple(x) for x in spans], active


def in_takeover(takeovers, m):
    return next(((a, b) for a, b in takeovers if a <= m <= b), None)


def regular_start(takeovers, end, days):
    """The minute `days` of regular time before `end`, stepping over takeovers."""
    start = end - days * 1440
    for a, b in reversed(takeovers):
        if a >= end:
            continue
        if b <= start:
            break
        start -= b - a
    return start


def scaled(n, days):
    """A 28-day play threshold, scaled to a shorter window but never below one."""
    return max(1, int(n * days / ROTATION_WINDOW_DAYS + 0.5))


def rotation_window(takeovers, end):
    """
    What "in rotation at `end`" is measured over: the last 28 regular days, or,
    during a takeover, the takeover so far (28 days at most).
    """
    t = in_takeover(takeovers, end)
    if t:
        start = max(t[0], end - ROTATION_WINDOW_DAYS * 1440)
        return {"from": start, "to": end, "holiday": True,
                "days": max(1, (end - start) / 1440)}
    return {"from": regular_start(takeovers, end, ROTATION_WINDOW_DAYS), "to": end,
            "holiday": False, "days": ROTATION_WINDOW_DAYS}


def rows_in(seq, takeovers, w):
    """The (minute, song_id) plays a window covers. Both ends inclusive."""
    lo = bisect_left(seq, (w["from"], -1))
    hi = bisect_left(seq, (w["to"] + 1, -1))
    rows = seq[lo:hi]
    return rows if w["holiday"] else [r for r in rows if not in_takeover(takeovers, r[0])]


def pool_of(rows, days):
    need = scaled(ROTATION_MIN_PLAYS, days)
    return {sid: n for sid, n in Counter(sid for _, sid in rows).items() if n >= need}


def squeeze(rows, takeovers):
    """
    Regular plays with the takeovers cut out of the clock, so a song that rested
    through the holidays isn't credited with a four-week wait between plays.
    """
    return [(m - sum(b - a for a, b in takeovers if b < m), sid) for m, sid in rows]


def build_holiday(con, seq, takeovers, active, holiday):
    """One entry per December in the log, whether or not holiday music took over."""
    by_year = {ct_date(a).year: (a, b) for a, b in takeovers}
    seasons = []
    for year, share in con.execute("""
        SELECT year(date_local), avg((h.song IS NOT NULL)::INT)
        FROM plays LEFT JOIN holiday_songs h USING (artist, song)
        WHERE month(date_local) = 12 AND day(date_local) <= 25
        GROUP BY 1 HAVING count(*) >= 500 ORDER BY 1
    """).fetchall():
        # Too little to call a season: holiday songs can't be told apart from
        # new singles until the log has a January to compare them with.
        if share < 0.05:
            continue
        seasons.append({"year": year, "share": round(share, 3), "takeover": None})
    for year in sorted(set(by_year) - {s["year"] for s in seasons}):
        seasons.append({"year": year, "share": None, "takeover": None})
    for s in seasons:
        if s["year"] not in by_year:
            continue
        a, b = by_year[s["year"]]
        ongoing = active and (a, b) == takeovers[-1]
        rows = rows_in(seq, takeovers, {"from": a, "to": b, "holiday": True})
        rec = build_recurrence(rows)
        before = pool_of(rows_in(seq, takeovers, {
            "from": regular_start(takeovers, a, ROTATION_WINDOW_DAYS), "to": a - 1,
            "holiday": False}), ROTATION_WINDOW_DAYS)
        # How much of the regular rotation came back, once there are four
        # regular weeks after the takeover to judge it on.
        after_end = b + ROTATION_WINDOW_DAYS * 1440
        returned = None
        if before and not ongoing and seq[-1][0] >= after_end:
            after = pool_of(rows_in(seq, takeovers, {
                "from": b + 1, "to": after_end, "holiday": False}), ROTATION_WINDOW_DAYS)
            returned = round(len(before.keys() & after.keys()) / len(before), 3)
        s["takeover"] = {
            "from_min": a, "to_min": b, "ongoing": ongoing,
            "from": ct_date(a).isoformat(),
            # It hands back shortly after midnight; the last day it ran is the
            # one before, not the half hour it spilled into.
            "to": ct_date(b - 6 * 60).isoformat() if not ongoing else None,
            "plays": sum(sid in holiday for _, sid in rows),
            "songs": len({sid for _, sid in rows if sid in holiday}),
            "floor": rec and rec["p1"],
            "returned": returned,
        }
    return {"active": active, "songs": sorted(holiday), "seasons": seasons}


def build_rotation(cur_rows, prev_counts, skew_rows, spans, days, prev_days, seasonal=()):
    """
    cur_rows:    (ts_utc, song_id) inside the rotation window
    prev_counts: {song_id: plays} for the window before it
    skew_rows:   (ts_utc, song_id) over the 56-day day/night test window
    spans:       {song_id: (first_ts, last_ts)} over the whole log
    days:        length of the rotation window; 28 outside the holidays
    prev_days:   length of the window before it
    seasonal:    holiday songs to leave out of entered/left, because on the
                 regular playlist they come and go with the calendar, not
                 because the station added or retired them

    No show/segment mapping: the published schedule can't be verified against
    the log (music runs straight through the blocks it says are talk), so
    everything here is derived from the clock alone.
    """
    min_plays = scaled(ROTATION_MIN_PLAYS, days)
    counts = Counter(sid for _, sid in cur_rows)
    window_total = sum(counts.values())
    pool = {sid: n for sid, n in counts.items() if n >= min_plays}

    # The tiers describe a rate ("at least once a day"), so the cuts shrink with
    # the window. Early in a takeover the low ones collapse into each other.
    cuts = [(label, scaled(floor, days), blurb) for label, floor, blurb in TIERS]
    tiers = []
    for label, floor, blurb in cuts:
        higher = [f for _, f, _ in cuts[:len(tiers)]]
        ceil = min(higher) if higher else 10**9
        members = sorted(((sid, n) for sid, n in counts.items() if floor <= n < ceil),
                         key=lambda x: -x[1])
        tiers.append({
            "label": label, "blurb": blurb, "min_plays": floor,
            "songs": len(members),
            "plays": sum(n for _, n in members),
            "top": members[:40],
        })

    # "In rotation" means the same thing on both sides of the comparison:
    # at least ROTATION_MIN_PLAYS per 28 days.
    cur_ids = set(pool) - set(seasonal)
    prev_ids = set(prev_counts) - set(seasonal)
    entered = sorted(((sid, counts[sid]) for sid in cur_ids - prev_ids),
                     key=lambda x: -x[1])
    left = prev_ids - cur_ids

    # Songs that fell out. The interesting columns are the ones you can't see
    # from a play count: how hard it was being played right before it stopped,
    # and how long it had been around. Ranked by former intensity — a track
    # dropping from 2 plays a day is a bigger change than one dropping from 3
    # plays a month. counts[sid] is what it still managed this window (often 0).
    dropped = []
    for sid in left:
        n_prev = prev_counts[sid]
        first, last = spans[sid]
        dropped.append([
            sid, n_prev,
            round(n_prev / prev_days, 2),
            counts.get(sid, 0),
            last.date().isoformat(),
            max(1, (last - first).days),
        ])
    dropped.sort(key=lambda r: -r[1])

    # --- day/night pools -------------------------------------------------
    # Each song gets a night share. Compared against the station-wide night
    # share, the spread is far wider than chance would produce — that's the
    # evidence for separate pools, without naming any show.
    night_by_song, tot_by_song = Counter(), Counter()
    night_plays = 0
    for ts, sid in skew_rows:
        tot_by_song[sid] += 1
        if ct_hour(ts) in NIGHT_HOURS:
            night_by_song[sid] += 1
            night_plays += 1
    baseline = night_plays / max(1, len(skew_rows))

    tested, zs = [], []
    for sid, n in tot_by_song.items():
        if n < SKEW_MIN_PLAYS:
            continue
        k = night_by_song[sid]
        z = (k / n - baseline) / sqrt(baseline * (1 - baseline) / n)
        tested.append((sid, n, k / n, z))
        zs.append(z)
    n_night = sum(1 for *_, z in tested if z > 2)
    n_day = sum(1 for *_, z in tested if z < -2)
    z_sd = sqrt(sum(z * z for z in zs) / len(zs)) if zs else 0

    # Within a tie on share, the most-played song is the more convincing
    # example — 0-for-27 says far more than 0-for-10.
    by_night = sorted(tested, key=lambda t: (-t[2], -t[1]))
    by_day = sorted(tested, key=lambda t: (t[2], -t[1]))
    daynight = {
        "window_days": SKEW_WINDOW_DAYS,
        "min_plays": SKEW_MIN_PLAYS,
        "baseline": round(baseline, 3),
        "n_tested": len(tested),
        "n_night": n_night,
        "n_day": n_day,
        # Never once overnight, on enough plays that luck is a poor explanation.
        "never_night": sum(1 for _, n, share, _ in tested if n >= 20 and share == 0),
        "expected": round(0.0228 * len(tested)),
        "z_sd": round(z_sd, 2),
        "night_top": [[sid, n, round(s, 2)] for sid, n, s, _ in by_night[:20]],
        "day_top": [[sid, n, round(s, 2)] for sid, n, s, _ in by_day[:20]],
    }

    return {
        "window_days": round(days),
        "min_plays": min_plays,
        # The unscaled rule, for the client to apply at other dates.
        "base_days": ROTATION_WINDOW_DAYS,
        "base_min_plays": ROTATION_MIN_PLAYS,
        "window_plays": window_total,
        "pool_size": len(pool),
        "distinct_songs": len(counts),
        "tiers": tiers,
        "entered": entered[:40],
        "n_entered": len(entered),
        "dropped": dropped[:40],
        "n_left": len(left),
        "prev_pool": len(prev_ids),
        "daynight": daynight,
    }


def build_recurrence(seq, days=ROTATION_WINDOW_DAYS):
    """
    How long the station waits before coming back to a song.

    A play count tells you what the station likes. The *interval* tells you how
    the scheduler is built, and it answers a question nothing else on the page
    reaches: does the station work to a rotation clock, or draw from a weighted
    pool? The log says the second, with one hard rule on top.

    **The rule is a floor.** Outside the holidays almost nothing repeats inside
    about sixteen hours; on the much smaller holiday playlist it is about four.
    Look at the histogram and there is a wall: the bins below it are empty, not thin.

    **Above the floor there is no clock.** Each song is matched against its own
    null — same play count, same window, times drawn at random subject to the
    same floor — and the real gaps are no more even than the random ones. About
    half the catalogue beats its null, which is what chance gives. So the answer
    is a shuffle with a cooling-off period, not a schedule.

    This function is deliberately capable of overturning that: if the station
    ever does start working to a clock, `cv_obs` drops away from `cv_null` and
    `cv_steadier` climbs past half, with no code change. The site's copy reads
    the comparison rather than asserting the conclusion.

    seq: (epoch_minute, song_id) ascending, restricted to the window.
    """
    by_song = {}
    for m, sid in seq:
        by_song.setdefault(sid, []).append(m)

    gaps_of = {sid: [b - a for a, b in zip(ms, ms[1:])]
               for sid, ms in by_song.items() if len(ms) >= RECUR_MIN_PLAYS}
    if not gaps_of:
        return None
    all_gaps = sorted(g for gs in gaps_of.values() for g in gs)

    def pct(f):
        return all_gaps[min(len(all_gaps) - 1, int(len(all_gaps) * f))]

    hist = []
    for lo, hi in zip(RECUR_BINS, RECUR_BINS[1:]):
        n = (bisect_left(all_gaps, hi * 60) - bisect_left(all_gaps, lo * 60))
        hist.append([lo, hi if hi < 10**8 else None, n])

    # --- per-song intervals ----------------------------------------------
    per_song = []
    for sid, gs in gaps_of.items():
        gs = sorted(gs)
        q = lambda f: gs[min(len(gs) - 1, int(len(gs) * f))]
        per_song.append([sid, round(median(gs)), q(0.25), q(0.75),
                         gs[0], gs[-1], len(by_song[sid])])
    per_song.sort(key=lambda r: r[1])

    bands = []
    for lo, hi, label, blurb in RECUR_BANDS:
        members = [r for r in per_song if lo * 60 <= r[1] < hi * 60]
        bands.append({
            "label": label, "blurb": blurb, "from_h": lo,
            "to_h": hi if hi < 10**8 else None,
            "songs": len(members),
            "top": [[r[0], r[1], r[2], r[3], r[6]] for r in members[:40]],
        })

    # --- is it a clock, or a shuffle with a cooling-off period? -----------
    # Each song is matched against its *own* null: same play count, same window,
    # times drawn at random subject to the floor. If the station were working to
    # a rotation clock, real gaps would be markedly more even than that. They
    # are not — which is the finding, and it is the reason this is computed
    # rather than asserted.
    #
    # The floor granted to the null is p1, not p5: the loosest reading of the
    # station's rule, which makes the null as ragged as the data allows and so
    # gives any real regularity the best possible chance of showing up.
    floor = pct(0.01)
    rng = random.Random(RECUR_SEED)
    window = max(m for m, _ in seq) - min(m for m, _ in seq)
    obs_cv, null_cv, steadier = [], [], 0
    for sid, gs in gaps_of.items():
        n = len(by_song[sid])
        if n < RECUR_CV_MIN_PLAYS:
            continue
        room = window - (n - 1) * floor
        mean = sum(gs) / len(gs)
        if room <= 0 or not mean:
            continue        # this song cannot fit its own plays under the floor
        t = sorted(rng.uniform(0, room) for _ in range(n))
        t = [x + i * floor for i, x in enumerate(t)]
        sim = [b - a for a, b in zip(t, t[1:])]
        m_sim = sum(sim) / len(sim)
        if not m_sim:
            continue
        o, s = pstdev(gs) / mean, pstdev(sim) / m_sim
        obs_cv.append(o)
        null_cv.append(s)
        steadier += o < s

    return {
        "window_days": round(days),
        "min_plays": RECUR_MIN_PLAYS,
        "cv_min_plays": RECUR_CV_MIN_PLAYS,
        "n_songs": len(gaps_of),
        "n_gaps": len(all_gaps),
        "hist": hist,
        "p1": floor, "p5": pct(0.05), "p25": pct(0.25), "p50": pct(0.5),
        "p75": pct(0.75), "p95": pct(0.95),
        "under_day": bisect_left(all_gaps, 1440),
        "cv_obs": round(median(obs_cv), 3) if obs_cv else None,
        "cv_null": round(median(null_cv), 3) if null_cv else None,
        "cv_n": len(obs_cv),
        "cv_steadier": steadier,
        "bands": bands,
        "fastest": [[r[0], r[1], r[2], r[3], r[6]] for r in per_song[:12]],
    }


def outage_spans(plays_min):
    """
    Stretches the logger was demonstrably not listening, read off the play
    sequence itself rather than off the calendar — so partial-day outages that
    a blank-day count misses are included.
    """
    return [(a, b) for a, b in zip(plays_min, plays_min[1:])
            if b - a >= OUTAGE_MIN_MINUTES]


def thin_spans(con):
    """
    Runs of days on which the logger was up but catching next to nothing: under a
    quarter of a typical day's plays. They are neither blank days nor, for the
    most part, outages, so nothing else on the page would own up to them.
    """
    days = [date.fromisoformat(d) for (d,) in con.execute("""
        WITH d AS (SELECT date_local dt, count(*) n FROM plays GROUP BY 1)
        SELECT dt::VARCHAR FROM d
        WHERE n < 0.25 * (SELECT median(n) FROM d)
          AND dt > (SELECT min(dt) FROM d) AND dt < (SELECT max(dt) FROM d)
        ORDER BY 1
    """).fetchall()]
    runs = []
    for d in days:
        if runs and d - runs[-1][1] == timedelta(days=1):
            runs[-1][1] = d
        else:
            runs.append([d, d])
    return [[a.isoformat(), b.isoformat()] for a, b in runs]


def build_coverage(plays_min, events, down, first_day, last_day, n_gap_days):
    """
    What a downloader of the CSV needs in order to judge it: how much of the
    span was actually observed, and what the holes are.

    Coverage is the share of clock hours in which the logger recorded anything
    at all — a song, or one of the `station_events` rows marking a live show or
    an advert. Measuring it on songs alone understates the log badly: for the
    first two years the shows took seven Central-time hours out of every day and
    produced no music by design, so those hours read as missed when they were
    observed perfectly well. `song_uptime` keeps the narrower figure.

    What is left splits into a handful of long outages, which really are the
    logger failing, and many short quiet blocks, which are the stream's own
    behaviour. Bundling the two into one downtime figure would be dishonest, so
    they stay separate.
    """
    events_min = [m for m, _ in events]
    logged = sorted(set(plays_min) | set(events_min))
    span = logged[-1] - logged[0]
    covered_hours = len({m // 60 for m in logged})
    span_hours = round(span / 60)
    song_hours = len({m // 60 for m in plays_min})
    by_kind = Counter(k for _, k in events)

    quiet = [b - a for a, b in zip(logged, logged[1:])
             if QUIET_MIN_MINUTES <= b - a < OUTAGE_MIN_MINUTES]

    return {
        "first_day": first_day,
        "last_day": last_day,
        "span_days": round(span / 1440),
        "span_hours": span_hours,
        "covered_hours": covered_hours,
        "uptime": round(covered_hours / max(1, span_hours), 4),
        # The narrower, songs-only view, and what the events add on top of it.
        "song_hours": song_hours,
        "song_uptime": round(song_hours / max(1, span_hours), 4),
        "event_hours": covered_hours - song_hours,
        "n_events": len(events_min),
        "n_shows": by_kind.get("show", 0),
        "n_promos": by_kind.get("promo", 0),
        "blank_days": n_gap_days,
        "n_outages": len(down),
        "outage_hours": round(sum(b - a for a, b in down) / 60),
        "longest_outage_hours": round(max((b - a for a, b in down), default=0) / 60),
        "n_quiet": len(quiet),
        "quiet_hours": round(sum(quiet) / 60),
        "rows": len(plays_min),
        "csv_bytes": (DATA_OUT / "plays.csv").stat().st_size,
        "parquet_bytes": (DATA_OUT / "plays.parquet").stat().st_size,
    }


def write_data_readme(meta):
    """
    A plain-text data dictionary that travels with the download.

    The site explains all of this, but a CSV that has been passed on twice has
    left the site behind, and the caveats are the part you cannot reconstruct
    from the file: which gaps are ours and which are the show grid, what
    song identity means, and what the strings have *not* been normalised
    against. Generated every build so the figures cannot drift from the data.
    """
    c, sil = meta["coverage"], meta["silence"]
    stamp = lambda m: datetime.fromtimestamp(m * 60, timezone.utc).strftime("%Y-%m-%d %H:%M")
    gaps = "\n".join(f"  {stamp(a)}  to  {stamp(b)}   {round((b - a) / 60):>4} h"
                     for a, b in meta["outages"]) or "  (none)"
    thin = "\n".join(f"  {a}  to  {b}" for a, b in meta["thin"]) or "  (none)"
    holiday = holiday_note(meta["holiday"])
    grid = (f"""
Until {sil['changeover']} the station ran three live talk shows on fixed daily
slots, about {sil['before']['silent_hours_per_day']} hours out of every 24, always the same
Central-time hours, matching its own published schedule. The log carries no
music inside them. Since {sil['changeover']} it has run
music through all 24 hours. If you compare two periods either side of that
date, you are comparing two different stations.
""" if sil and sil.get("changeover") and sil.get("before") else "")

    (DATA_OUT / "README.txt").write_text(f"""\
Walmart Radio play log
======================

Every song observed on the public in-store Walmart Radio stream, logged by
polling its metadata endpoint once a minute and recording each track change.

  Coverage    {meta['first_day']} to {meta['last_day']} ({c['span_days']:,} days)
  Rows        {c['rows']:,} plays
  Songs       {meta['n_songs']:,} titles by {meta['n_artists']:,} artists
  Built       {meta['generated_at']}

Files
-----
  plays.csv       one row per play, UTF-8, one header row
  plays.parquet   the same rows, zstd-compressed, typed
  README.txt      this file

Columns
-------
  played_at_utc   Time the track change was observed. UTC, second precision.
                  CSV: ISO 8601 with an explicit Z (2026-08-13T12:34:56Z).
                  Parquet: a UTC-aware timestamp.
  artist          Artist string exactly as the stream reported it.
  song            Title as reported, including any "(Feat. ...)" or remix credit.

Song identity is the (artist, song) pair. Nothing is normalised or resolved
against MusicBrainz or any other authority, so the same recording can appear
under more than one string if the station's own metadata varies. Punctuation,
capitalisation and featured-artist credits are reproduced, not cleaned.

The timestamp is when the change was *observed*, within about a minute of when
it happened. It is not the track's start time as the station would report it,
and there is no duration column. The gap to the next row is the closest thing,
and it is wrong wherever a gap intervenes.

What is missing, and why it matters
-----------------------------------
Play counts are lower bounds. {pct_str(c['uptime'])} of the clock hours in the span contain
something the logger recorded, whether a song or one of the live-show and advert
markers described below. Songs alone account for {pct_str(c['song_uptime'])}, and the markers
cover a further {c['event_hours']:,} hours that would otherwise look unobserved. The
remainder splits into two kinds of gap, and they are not the same thing:

  Logger downtime   {c['n_outages']} outages, {c['outage_hours']:,} hours in total, longest {c['longest_outage_hours']} hours.
                    Nothing at all was recorded. This is us failing, and it
                    is listed in full below.
  Station quiet     {c['n_quiet']:,} shorter blocks with no music, about {c['quiet_hours']:,} hours. The
                    stream was up. It just was not reporting a song.
{grid}
Do not bundle the two into one "downtime" figure.

A note on the live shows. For the first two years the station ran three live
talk shows on a fixed Central-time grid, and the early metadata source named
them: {c['n_shows']:,} show blocks and {c['n_promos']:,} adverts are in the dataset because of it.
The source changed on 2025-07-24 to one that reports only artist and title, so
from that date the shows leave no trace at all, so their hours are genuinely
unobserved rather than empty. Any comparison spanning that date is comparing
two different loggers.

Logger outages
--------------
Every stretch of six hours or more with nothing recorded, in UTC.

{gaps}

Thin days
---------
The logger was up but caught under a quarter of a typical day's plays. Treat
these as missing too.

{thin}
{holiday}
Provenance and reuse
--------------------
An independent, non-commercial record of a public broadcast. Not affiliated
with, sponsored by, or endorsed by Walmart. The log is factual observation, so
use it for whatever you like. A link back is appreciated.

  Site        https://scubdon.github.io/wmradio/
  Source      https://github.com/scubdon/wmradio
  Corrections https://github.com/scubdon/wmradio/issues
""")


def holiday_note(h):
    lines = []
    for s in h["seasons"]:
        t = s["takeover"]
        if t:
            lines.append(f"  {s['year']}  replaced the regular playlist "
                         + (f"from {t['from']} to {t['to']}" if t["to"]
                            else f"on {t['from']}, and still running"))
        else:
            lines.append(f"  {s['year']}  mixed in, {pct_str(s['share'])} of plays from 1 to 25 December")
    if not lines:
        return ""
    return """
Holiday music
-------------
Around Christmas the station can run a different playlist altogether. Play
counts and repeat intervals from those weeks don't describe the rest of the year.

""" + "\n".join(lines) + "\n"


def pct_str(f):
    return f"{round(f * 100)}%"


DOW_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def deltas(xs):
    """First value zero, then successive differences — the client re-adds t0."""
    return [b - a for a, b in zip(xs[:1] + xs, xs)]


def describe_days(dows):
    if len(dows) == 7:
        return "every day"
    if dows == {0, 1, 2, 3, 4}:
        return "weekdays"
    if dows == {5, 6}:
        return "weekends"
    return ", ".join(DOW_NAMES[d] for d in sorted(dows))


def build_silence(con, down):
    """
    The station's daily grid of live shows.

    Three live shows hold fixed Central-time slots on the station's own
    published schedule. For most of this log the music log carries no songs
    inside those hours and is busy outside them, so grouping every hour by
    Central-time slot and weekday recovers the grid: the same hours every day
    on the station's own clock, with the weekday/weekend split intact.

    down: [(start_min, end_min)] UTC epoch-minute outage spans, so days the
    logger slept are dropped rather than counted as the station going quiet.
    """
    rows = con.execute("""
        WITH p AS (SELECT (ts_utc AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') ct
                   FROM plays)
        SELECT ct::DATE::VARCHAR AS d, hour(ct) AS h, count(*) AS n
        FROM p GROUP BY 1, 2
    """).fetchall()

    by_day = {}
    for d, h, n in rows:
        by_day.setdefault(d, {})[h] = n

    # A partial day is indistinguishable from a quiet one, so drop any date the
    # logger was down for part of, plus the first and last (both truncated).
    skip = set()
    for a, b in down:
        d = datetime.fromtimestamp(a * 60, timezone.utc).astimezone(CT).date()
        end = datetime.fromtimestamp(b * 60, timezone.utc).astimezone(CT).date()
        while d <= end:
            skip.add(d.isoformat())
            d += timedelta(days=1)
    days = sorted(by_day)
    skip.update(days[:1] + days[-1:])
    days = [d for d in days if d not in skip]
    if not days:
        return None

    silent = {d: {h for h in range(24) if by_day[d].get(h, 0) <= SILENT_MAX_PLAYS}
              for d in days}
    gridded = {d for d in days if len(silent[d]) >= GRID_MIN_SILENT_HOURS}

    # The changeover is the start of the run of gridless days that reaches the
    # present. Isolated gridless days earlier on (the December holiday run,
    # which suspends the grid on weekdays) stay in the "before" era, where they
    # belong — they were exceptions to a schedule that was still in force.
    i = len(days)
    while i > 0 and days[i - 1] not in gridded:
        i -= 1
    changeover = days[i] if i < len(days) else None

    def era(subset):
        if not subset:
            return None
        n_days = [[0] * 24 for _ in range(7)]
        n_silent = [[0] * 24 for _ in range(7)]
        n_plays = [[0] * 24 for _ in range(7)]
        plays = 0
        for d in subset:
            dow = date.fromisoformat(d).weekday()
            plays += sum(by_day[d].values())
            for h in range(24):
                n_days[dow][h] += 1
                n_plays[dow][h] += by_day[d].get(h, 0)
                if h in silent[d]:
                    n_silent[dow][h] += 1
        grid = [[round(n_silent[w][h] / n_days[w][h], 3) if n_days[w][h] else None
                 for h in range(24)] for w in range(7)]
        return {
            "days": len(subset),
            "from": subset[0],
            "to": subset[-1],
            "grid": grid,
            "plays": [[round(n_plays[w][h] / n_days[w][h], 1) if n_days[w][h] else None
                       for h in range(24)] for w in range(7)],
            "plays_per_day": round(plays / len(subset)),
            "silent_hours_per_day": round(
                sum(len(silent[d]) for d in subset) / len(subset), 1),
        }

    before = era(days[:i])
    after = era(days[i:])

    # Contiguous runs of hours that are silent on most days, grouped by which
    # days they apply to — the schedule in words rather than in colour.
    blocks = []
    if before:
        per_hour = [{w for w in range(7) if (before["grid"][w][h] or 0) >= 0.6}
                    for h in range(24)]
        h = 0
        while h < 24:
            if not per_hour[h]:
                h += 1
                continue
            j = h
            while j + 1 < 24 and per_hour[j + 1] == per_hour[h]:
                j += 1
            blocks.append({"from": h, "to": j + 1, "days": describe_days(per_hour[h])})
            h = j + 1

    # --- match the derived blocks against the station's published schedule ---
    # The grid above was read off the log without reference to any schedule.
    # This is the check, and it is the whole argument: if the named shows are
    # what fills the blocks, then every show hour should be off air and every
    # other hour should not.
    slot_of = {}
    for i, (name, slots) in enumerate(SHOWS):
        for a, b, dows in slots:
            for h in range(a, b):
                for w in dows:
                    slot_of[(w, h)] = i

    hit = miss = false_alarm = clear = 0
    per_show = [{"name": name, "hours": 0, "by_year": {}, "slots": slots}
                for name, slots in SHOWS]
    occ = []            # (start_epoch_minute, minutes, show index) for observed hours
    for d in days:
        if d not in gridded:
            continue
        dt = date.fromisoformat(d)
        w = dt.weekday()
        for h in range(24):
            off = h in silent[d]
            show = slot_of.get((w, h))
            if show is None:
                false_alarm += off
                clear += not off
                continue
            hit += off
            miss += not off
            if off:
                s = per_show[show]
                s["hours"] += 1
                s["by_year"][dt.year] = s["by_year"].get(dt.year, 0) + 1
                start = datetime(dt.year, dt.month, dt.day, h, tzinfo=CT)
                occ.append((int(start.timestamp()) // 60, 60, show))

    # Merge each show's adjacent hours into one on-air stretch, so a listener's
    # 6–8am is one two-hour block rather than two ones.
    occ.sort()
    merged = []
    for start, mins, show in occ:
        if merged and merged[-1][2] == show and merged[-1][0] + merged[-1][1] == start:
            merged[-1][1] += mins
        else:
            merged.append([start, mins, show])

    for s in per_show:
        s["by_year"] = sorted(s["by_year"].items())
        s["slots"] = [[a, b, describe_days(set(dows))] for a, b, dows in s["slots"]]

    return {
        "changeover": changeover,
        "blocks": blocks,
        "before": before,
        "after": after,
        "shows": {
            "names": [name for name, _ in SHOWS],
            "per_show": per_show,
            # Delta-encoded so the occurrence list stays small in meta.json.
            "t0": merged[0][0] if merged else 0,
            "dt": deltas([m[0] for m in merged]),
            "mins": [m[1] for m in merged],
            "s": [m[2] for m in merged],
            "match": {
                "show_hours_off": hit,
                "show_hours_total": hit + miss,
                "other_hours_off": false_alarm,
                "other_hours_total": false_alarm + clear,
            },
        },
    }


def build_records(con, seq, songs, songs_index, pool_ids, down, recur, holiday, period):
    """
    Records & oddities — the "how is that even possible" facts a 224k-play log
    contains and a chart doesn't show. Everything here is one query or one pass;
    it's all recomputed from scratch on every build.

    seq:  (epoch_minute, song_id) ascending
    down: [(start_min, end_min)] stretches the logger was not listening
    holiday: build_holiday()'s output
    period:  the rotation window in words, e.g. "over the last 28 days"

    Every query here picks a single winning row, and ties for the top spot are
    normal rather than exotic — hundreds of songs sit at exactly one play. So
    each ORDER BY carries enough columns to break every tie, or the same
    database would publish a different record on the next build. Dated records
    break ties towards the earlier date: whoever reached the number first holds
    it until something beats it, rather than merely matching it.
    """
    def rec(key, title, value, sub, sid=None, artist=None):
        return {"k": key, "title": title, "value": value, "sub": sub,
                "sid": sid, "artist": artist}

    out = []
    sid_of = lambda a, s: songs_index[(a, s)]

    # --- all-time leaders -------------------------------------------------
    top_artist, artist_plays, artist_songs = con.execute("""
        SELECT artist, count(*) n, count(DISTINCT song) k
        FROM plays GROUP BY 1 ORDER BY n DESC, artist LIMIT 1
    """).fetchone()
    out.append(rec("top_song", "Most-played song ever", f"{songs[0][3]:,} plays",
                   f"{songs[0][1]} by {songs[0][0]}", sid=0))
    out.append(rec("top_artist", "Most-played artist ever", f"{artist_plays:,} plays",
                   f"{top_artist} · {artist_songs} songs in the log", artist=top_artist))

    wide = con.execute("""
        SELECT artist, count(DISTINCT song) k FROM plays
        GROUP BY 1 ORDER BY k DESC, artist LIMIT 1
    """).fetchone()
    out.append(rec("widest_artist", "Most different songs by one artist", f"{wide[1]} songs",
                   f"{wide[0]} · everything they have ever had played",
                   artist=wide[0]))

    # --- single-day extremes ---------------------------------------------
    d = con.execute("""
        SELECT artist, song, date_local::VARCHAR, count(*) n FROM plays
        GROUP BY 1,2,3 ORDER BY n DESC, 3, artist, song LIMIT 1
    """).fetchone()
    out.append(rec("song_day", "Most plays of one song in a day", f"{d[3]}×",
                   f"{d[1]} by {d[0]}, on {d[2]}", sid=sid_of(d[0], d[1])))

    d = con.execute("""
        SELECT artist, date_local::VARCHAR, count(*) n, count(DISTINCT song) k
        FROM plays GROUP BY 1,2 ORDER BY n DESC, 2, artist LIMIT 1
    """).fetchone()
    out.append(rec("artist_day", "Most airtime for one artist in a day", f"{d[2]} plays",
                   f"{d[0]} · {d[3]} different songs, on {d[1]}", artist=d[0]))

    # --- seasonality, derived rather than keyword-matched -----------------
    season = con.execute("""
        SELECT artist, song, n, x FROM holiday_songs
        ORDER BY x::DOUBLE / n DESC, n DESC, artist, song LIMIT 1
    """).fetchone()
    if season:
        artist, song, n, x = season
        out.append(rec("seasonal", "Most relentlessly seasonal song",
                       f"{round(x / n * 100)}% festive",
                       f"{song} by {artist}, {x:,} of its {n:,} plays between "
                       f"mid-November and New Year's Eve", sid=sid_of(artist, song)))

    # --- gap-based records, one pass over the per-song play times ---------
    by_song = {}
    for i, (m, sid) in enumerate(seq):
        by_song.setdefault(sid, []).append((m, i))

    # A silence only counts against the station for the part of it we were
    # actually listening to, so downtime is subtracted from every gap rather
    # than disqualifying it — otherwise the 36-day 2025 outage would knock out
    # every candidate that happens to straddle it. Both ends of a downtime span
    # are themselves plays, so no song gap ever starts or ends inside one and a
    # prefix sum over the spans is exact.
    down_ends = [e for _, e in down]
    down_cum = [0]
    for s, e in down:
        down_cum.append(down_cum[-1] + (e - s))
    cum_down = lambda x: down_cum[bisect_right(down_ends, x)]
    observed = lambda a, b: (b - a) - (cum_down(b) - cum_down(a))

    best_short = best_return = best_burst = best_streak = None

    for sid, plays_of in by_song.items():
        if len(plays_of) < 2:
            continue
        ms = [m for m, _ in plays_of]
        for (a, ia), (b, ib) in zip(plays_of, plays_of[1:]):
            gap = b - a
            # The failure mode for a tiny gap is the metadata endpoint
            # flickering off and back onto the same track, which logs as a
            # repeat with nothing in between. Requiring at least one other
            # song between the two plays rules that out; what survives is the
            # station genuinely coming back round to it.
            if ib - ia >= 2 and (best_short is None or gap < best_short[1]):
                best_short = (sid, gap, b)
            if best_return is None or observed(a, b) > best_return[1]:
                best_return = (sid, observed(a, b), b, gap)

        # Most plays inside any rolling 24 hours.
        lo = 0
        for hi in range(len(ms)):
            while ms[hi] - ms[lo] > 1440:
                lo += 1
            if best_burst is None or hi - lo + 1 > best_burst[1]:
                best_burst = (sid, hi - lo + 1, ms[hi])

        # Longest run of consecutive days with at least one play. Uses UTC day
        # boundaries (the log's own clock) — good enough for a streak.
        days = sorted({m // 1440 for m in ms})
        run = best = 1
        end = days[0]
        for p, q in zip(days, days[1:]):
            run = run + 1 if q == p + 1 else 1
            if run > best:
                best, end = run, q
        if best_streak is None or best > best_streak[1]:
            best_streak = (sid, best, end * 1440)

    fmt_day = lambda m: datetime.fromtimestamp(m * 60, timezone.utc).date().isoformat()

    if best_short:
        sid, gap, when = best_short
        out.append(rec("short_gap", "Shortest gap between repeats",
                       f"{gap // 60}h {gap % 60}m" if gap >= 60 else f"{gap} min",
                       f"{songs[sid][1]} by {songs[sid][0]}, twice on {fmt_day(when)}",
                       sid=sid))
    if best_burst:
        sid, n, when = best_burst
        out.append(rec("burst", "Most plays of one song in 24 hours", f"{n}×",
                       f"{songs[sid][1]} by {songs[sid][0]}, ending {fmt_day(when)}",
                       sid=sid))
    if best_streak:
        sid, n, when = best_streak
        out.append(rec("streak", "Longest run of consecutive days played", f"{n} days",
                       f"{songs[sid][1]} by {songs[sid][0]}, through {fmt_day(when)}",
                       sid=sid))
    if best_return:
        sid, gap, when, raw = best_return
        # The value is listening time, not calendar time: any logger downtime
        # inside the stretch is deducted, because we cannot claim the station
        # skipped a song during hours nobody was watching. Both numbers are
        # stated so the deduction is visible rather than implied.
        lost = round((raw - gap) / 1440)
        out.append(rec("return", "Longest disappearance before coming back",
                       f"{round(gap / 1440)} days",
                       f"{songs[sid][1]} by {songs[sid][0]} resurfaced on {fmt_day(when)}. "
                       f"{round(raw / 1440):,} days passed in all, and "
                       + (f"{lost:,} of them fall inside logger outages and are not counted."
                          if lost else "the logger was up for all of it."), sid=sid))

    # --- longest-serving track --------------------------------------------
    span_best = max(
        ((sid, p[0][0], p[-1][0], len(p)) for sid, p in by_song.items() if len(p) >= 50),
        key=lambda r: r[2] - r[1], default=None)
    if span_best:
        sid, a, b, n = span_best
        out.append(rec("longest_active", "Longest-serving song",
                       f"{round((b - a) / 1440)} days",
                       f"{songs[sid][1]} by {songs[sid][0]}, {n:,} plays from "
                       f"{fmt_day(a)} to {fmt_day(b)}", sid=sid))

    # --- who owns the current rotation ------------------------------------
    pool_artists = Counter(songs[sid][0] for sid in pool_ids)
    if pool_artists:
        # most_common() would settle a tie by whichever artist the pool set
        # happened to yield first; sort the name in as a tiebreaker instead.
        name, k = min(pool_artists.items(), key=lambda kv: (-kv[1], kv[0]))
        out.append(rec("pool_artist", "Most songs in rotation right now", f"{k} songs",
                       f"{name}, of the {len(pool_ids):,} titles currently in rotation"
                       + (" on the holiday playlist" if holiday["active"] else ""),
                       artist=name))

    # --- longest stretch with nothing repeated ----------------------------
    # Sliding window over the whole log: how long can you stand in the aisle
    # before the station plays something you have already heard that shift?
    last_at, start, best_run = {}, 0, (0, 0, 0)
    for i, (m, sid) in enumerate(seq):
        if last_at.get(sid, -1) >= start:
            start = last_at[sid] + 1
        last_at[sid] = i
        if i - start + 1 > best_run[0]:
            best_run = (i - start + 1, seq[start][0], m)
    if best_run[0] > 1:
        n, a, b = best_run
        out.append(rec("norepeat", "Longest run with nothing repeated", f"{n} songs",
                       f"{round((b - a) / 60)} hours straight without a single track "
                       f"coming back, ending {fmt_day(b)}"))

    # The same window over artists rather than songs — the harder record, since
    # a station with 40 Fleetwood Mac tracks can dodge a song repeat for far
    # longer than it can dodge an artist repeat.
    artist_of = [row[0] for row in songs]
    last_at, start, best_art = {}, 0, (0, 0, 0)
    for i, (m, sid) in enumerate(seq):
        a = artist_of[sid]
        if last_at.get(a, -1) >= start:
            start = last_at[a] + 1
        last_at[a] = i
        if i - start + 1 > best_art[0]:
            best_art = (i - start + 1, seq[start][0], m)
    if best_art[0] > 1:
        n, a, b = best_art
        out.append(rec("noartist", "Longest run without repeating an artist",
                       f"{n} songs",
                       f"{round((b - a) / 60)} hours in which no act got a second "
                       f"look-in, ending {fmt_day(b)}"))

    # --- station-level extremes -------------------------------------------
    d = con.execute("""
        SELECT date_local::VARCHAR, count(*) n, count(DISTINCT song) k
        FROM plays GROUP BY 1 ORDER BY n DESC, 1 LIMIT 1
    """).fetchone()
    out.append(rec("busiest", "Busiest day the station has had", f"{d[1]} plays",
                   f"{d[0]} · {d[2]} different songs, one every "
                   f"{round(1440 / d[1] * 10) / 10:g} minutes"))

    d = con.execute("""
        SELECT date_local::VARCHAR, count(DISTINCT song) k, count(*) n
        FROM plays GROUP BY 1 ORDER BY k DESC LIMIT 1
    """).fetchone()
    out.append(rec("widest_day", "Most different songs in one day", f"{d[1]} songs",
                   f"{d[0]} · {d[2]} plays, and only "
                   f"{d[2] - d[1]} of them a repeat"))

    # The opposite extreme, and the one that catches the holiday run: a full
    # day's plays drawn from as few titles as possible. Restricted to days with
    # a normal quantity of music, or a half-logged day would win it on nothing.
    d = con.execute("""
        WITH d AS (SELECT date_local dt, count(DISTINCT song) k, count(*) n
                   FROM plays GROUP BY 1 HAVING count(*) >= 250)
        SELECT dt::VARCHAR, k, n, (SELECT median(n::DOUBLE / k) FROM d)
        FROM d ORDER BY k::DOUBLE / n LIMIT 1
    """).fetchone()
    if d:
        out.append(rec("narrowest_day", "Least varied day the station has had",
                       f"{d[1]} songs, {d[2]} plays",
                       f"{d[0]} · every title came round {round(d[2] / d[1], 1)} times "
                       f"that day, against {round(d[3], 1)} on a typical one"))

    # First heard *since* the opening weeks, which are all debuts by definition.
    # A day just after the logger was down doesn't count either: it inherits
    # every debut that happened while nobody was listening. The log's original
    # "record", 2024-12-07, was exactly that.
    blind = set()
    for a, b in down:
        d0 = datetime.fromtimestamp(a * 60, timezone.utc).date()
        d1 = datetime.fromtimestamp(b * 60, timezone.utc).date()
        for k in range((d1 - d0).days + INTAKE_SETTLE_DAYS + 1):
            blind.add((d0 + timedelta(days=k)).isoformat())
    d = next((r for r in con.execute("""
        WITH f AS (SELECT artist, song, min(date_local) d FROM plays GROUP BY 1, 2)
        SELECT d::VARCHAR, count(*) k FROM f
        WHERE d > (SELECT min(date_local) + 60 FROM plays)
        GROUP BY 1 ORDER BY k DESC, 1
    """).fetchall() if r[0] not in blind), None)
    takeovers = [s["takeover"] for s in holiday["seasons"] if s["takeover"]]
    if d:
        out.append(rec("intake", "Most new songs added in one day", f"{d[1]} songs",
                       f"all heard for the first time on {d[0]}"
                       + (", the day holiday music took over"
                          if any(t["from"] == d[0] for t in takeovers) else "")))

    # --- the long tail ----------------------------------------------------
    # One row, picked once: several one-play songs routinely share the same
    # date, and independent any_value(... ORDER BY d) calls are free to answer
    # from different rows, which would pair one song's title with another's
    # artist. Take the whole row in a single ORDER BY instead, alphabetical
    # within a date so the same day always yields the same track.
    once = con.execute("""
        WITH s AS (SELECT artist, song, count(*) n, max(date_local) d FROM plays GROUP BY 1, 2),
        o AS (SELECT artist, song, d FROM s WHERE n = 1)
        SELECT (SELECT count(*) FROM o), artist, song, d::VARCHAR
        FROM o ORDER BY d DESC, artist, song LIMIT 1
    """).fetchone()
    if once and once[0]:
        out.append(rec("once", "Songs played exactly once, ever", f"{once[0]} songs",
                       f"the most recent was {once[2]} by {once[1]}, on {once[3]}",
                       sid=sid_of(once[1], once[2])))

    # --- tied to a single hour of the day ---------------------------------
    # The day/night split writ small: a song that keeps its appointment.
    ck = con.execute("""
        WITH p AS (
            SELECT artist, song,
                   hour(ts_utc AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') h
            FROM plays),
        t AS (SELECT artist, song, count(*) n FROM p GROUP BY 1, 2 HAVING count(*) >= 100),
        x AS (SELECT p.artist, p.song, h, count(*) k FROM p JOIN t USING (artist, song)
              GROUP BY 1, 2, 3)
        SELECT x.artist, x.song, x.h, x.k, t.n
        FROM x JOIN t USING (artist, song)
        ORDER BY x.k::DOUBLE / t.n DESC, x.artist, x.song, x.h LIMIT 1
    """).fetchone()
    if ck:
        artist, song, h, k, n = ck
        out.append(rec("clockbound", "Most clock-bound song",
                       f"{round(k / n * 100)}% in one hour",
                       f"{song} by {artist}, {k} of its {n} plays between "
                       f"{h}:00 and {h + 1}:00 Central", sid=sid_of(artist, song)))

    # --- when the holiday takeover starts ---------------------------------
    if takeovers:
        t = takeovers[-1]
        d0 = date.fromisoformat(t["from"])
        earlier = [date.fromisoformat(x["from"]) for x in takeovers[:-1]]
        out.append(rec("xmas", "When Christmas starts at Walmart", long_date(d0),
                       f"the day holiday music took over the playlist in {d0.year}, "
                       f"{(date(d0.year, 12, 25) - d0).days} days before Christmas. "
                       f"{t['songs']} holiday songs and {t['plays']:,} plays "
                       + ("so far." if t["ongoing"] else
                          f"later, it ended on {long_date(date.fromisoformat(t['to']))}.")
                       + (f" In {earlier[-1].year} it started on {long_date(earlier[-1])}."
                          if earlier else "")))

    # --- the song that keeps the best time ---------------------------------
    # Straight out of the recurrence analysis: of everything in rotation, the
    # track whose gaps vary least. This is the scheduler at its most visible.
    if recur and recur["fastest"]:
        best = None
        for sid, med, q1, q3, n in (r for band in recur["bands"] for r in band["top"]):
            spread = (q3 - q1) / max(1, med)
            if n >= RECUR_CV_MIN_PLAYS and (best is None or spread < best[0]):
                best = (spread, sid, med, q1, q3, n)
        if best:
            _, sid, med, q1, q3, n = best
            hrs = lambda m: f"{m / 60:.1f}h"
            out.append(rec("metronome", "The song that keeps the best time",
                           f"every {hrs(med)}",
                           f"{songs[sid][1]} by {songs[sid][0]}, {n} plays "
                           f"{period}, with half of its waits between "
                           f"{hrs(q1)} and {hrs(q3)}", sid=sid))

    return out


def load_youtube_links():
    """(artist, song) -> video id, for every song fetch_youtube.py has resolved.

    Rows with a blank video_id are songs deliberately left unlinked -- either
    nothing good was found or someone decided none of the hits was the right
    recording -- and are skipped here so the site shows a search link instead.
    """
    if not YT_LINKS.exists():
        return {}
    with YT_LINKS.open(newline="", encoding="utf-8") as fh:
        return {(r["artist"], r["song"]): r["video_id"]
                for r in csv.DictReader(fh, delimiter="\t") if r["video_id"]}


def main():
    con = duckdb.connect(str(DB_PATH), read_only=True)
    DATA_OUT.mkdir(parents=True, exist_ok=True)
    ART_OUT.mkdir(parents=True, exist_ok=True)

    # station_events arrived with scripts/restore_show_rows.py and only covers
    # the Rockbot-API era; a database that predates it still builds, just with
    # the old songs-only coverage figure.
    has_events = bool(con.execute(
        "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'station_events'"
    ).fetchone()[0])

    # --- songs.json (id = index, ordered by total plays desc) ---
    songs = con.execute("""
        SELECT artist, song, min(artwork_file) AS art, count(*) AS n
        FROM plays GROUP BY artist, song ORDER BY n DESC, artist, song
    """).fetchall()
    songs_index = {(a, s): i for i, (a, s, _, _) in enumerate(songs)}
    yt = load_youtube_links()
    songs_out = [[a, s, art, n, yt.get((a, s))] for a, s, art, n in songs]

    # --- plays.json (delta-encoded epoch minutes UTC + song ids) ---
    plays = con.execute("""
        SELECT epoch(ts_utc)::BIGINT // 60 AS m, artist, song
        FROM plays ORDER BY ts_utc
    """).fetchall()
    t0 = plays[0][0]
    dts, sids = [], []
    prev = t0
    for m, a, s in plays:
        dts.append(int(m - prev))
        prev = m
        sids.append(songs_index[(a, s)])
    dts[0] = 0

    # --- gaps (days with zero plays, ET calendar like the DB) ---
    gaps = con.execute("""
        WITH cal AS (
            SELECT unnest(generate_series(
                (SELECT min(date_local) FROM plays),
                (SELECT max(date_local) FROM plays), INTERVAL 1 DAY))::DATE d),
        days AS (SELECT DISTINCT date_local FROM plays),
        missing AS (SELECT d FROM cal LEFT JOIN days ON d = date_local
                    WHERE date_local IS NULL),
        grp AS (SELECT d, d - (ROW_NUMBER() OVER (ORDER BY d))::INT g FROM missing)
        SELECT min(d)::VARCHAR, max(d)::VARCHAR FROM grp GROUP BY g ORDER BY 1
    """).fetchall()

    # --- which songs are holiday music, and when they took over -----------
    mo, day = SEASON_START
    con.execute(f"""
        CREATE TEMP TABLE holiday_songs AS
        WITH s AS (
            SELECT artist, song, count(*) n,
                   count(*) FILTER (festive) x,
                   count(DISTINCT year(date_local)) FILTER (festive) seasons,
                   max(date_local) FILTER (festive) last
            FROM (SELECT *, month(date_local) = 12
                            OR (month(date_local) = {mo} AND day(date_local) >= {day}) festive
                  FROM plays)
            GROUP BY 1, 2)
        -- "proven": it has come back for a second season, or it has had a whole
        -- January to turn up in and didn't.
        SELECT artist, song, n, x,
               seasons > 1 OR (SELECT max(date_local) FROM plays)
                              > make_date(year(last) + 1, 1, 31) AS proven
        FROM s
        WHERE n >= {HOLIDAY_MIN_PLAYS} AND x::DOUBLE / n >= {HOLIDAY_SHARE}
    """)
    proven = {songs_index[(a, s)]: p for a, s, p in con.execute(
        "SELECT artist, song, proven FROM holiday_songs").fetchall()}
    # Sorted by minute, then by the order the plays arrived in: everything that
    # subtracts consecutive plays depends on it.
    seq = [(int(m), sid) for (m, _, _), sid in zip(plays, sids)]
    takeovers, active = find_takeovers(seq, set(proven))
    # A single that debuts in late November looks exactly like holiday music
    # until January. Unproven songs only count if they live inside a takeover.
    inside = Counter(sid for m, sid in seq
                     if not proven.get(sid, True) and in_takeover(takeovers, m))
    holiday_ids = {sid for sid, p in proven.items()
                   if p or inside[sid] >= HOLIDAY_SHARE * songs[sid][3]}
    con.executemany("DELETE FROM holiday_songs WHERE artist = ? AND song = ?",
                    [songs[sid][:2] for sid in proven.keys() - holiday_ids] or [("", "")])
    holiday = build_holiday(con, seq, takeovers, active, holiday_ids)

    # --- rotation inference -----------------------------------------------
    # "Right now" is the holiday playlist during a takeover, and the last 28
    # days of regular programming the rest of the time. "Before" is last year's
    # holiday playlist, or the 28 regular days before those.
    now = rotation_window(takeovers, seq[-1][0])
    cur = rows_in(seq, takeovers, now)
    if active:
        before = None
        if len(takeovers) > 1:
            a, b = takeovers[-2]
            a = max(a, b - ROTATION_WINDOW_DAYS * 1440)
            before = {"from": a, "to": b, "holiday": True, "days": max(1, (b - a) / 1440)}
        regular_end = takeovers[-1][0] - 1
        period = f"since holiday music took over on {long_date(ct_date(takeovers[-1][0]))}"
    else:
        before = {"from": regular_start(takeovers, now["from"], ROTATION_WINDOW_DAYS),
                  "to": now["from"] - 1, "holiday": False, "days": ROTATION_WINDOW_DAYS}
        regular_end = now["to"]
        period = f"over the last {ROTATION_WINDOW_DAYS} days"
    skips = not active and now["to"] - now["from"] > ROTATION_WINDOW_DAYS * 1440
    if skips:
        period += " of regular programming"

    prev_pool = pool_of(rows_in(seq, takeovers, before), before["days"]) if before else {}
    # Day and night are a property of the regular playlist, so that test always
    # runs on regular time.
    skew_from = regular_start(takeovers, regular_end, SKEW_WINDOW_DAYS)
    skew_rows = rows_in(seq, takeovers,
                        {"from": skew_from, "to": regular_end, "holiday": False})
    stamp = lambda rows: [(datetime.fromtimestamp(m * 60, timezone.utc), sid) for m, sid in rows]
    span_rows = con.execute(
        "SELECT artist, song, min(ts_utc), max(ts_utc) FROM plays GROUP BY 1, 2"
    ).fetchall()
    rotation = build_rotation(
        stamp(cur), prev_pool, stamp(skew_rows),
        {songs_index[(a, s)]: (f, l) for a, s, f, l in span_rows},
        now["days"], before["days"] if before else ROTATION_WINDOW_DAYS,
        # The Bangles' "Hazy Shade Of Winter" plays through November, so on
        # regular time it would show as just added each autumn and dropped
        # each January. During a takeover the holiday songs are the point.
        seasonal=() if active else holiday_ids,
    )
    pool_ids = set(pool_of(cur, now["days"]))
    regular_rows = rows_in(seq, takeovers, {
        "from": regular_start(takeovers, regular_end, ROTATION_WINDOW_DAYS),
        "to": regular_end, "holiday": False})
    regular_rec = build_recurrence(squeeze(regular_rows, takeovers))
    regular_pool = set(pool_of(regular_rows, ROTATION_WINDOW_DAYS))
    rotation.update({
        "holiday": active,
        "period": period,
        "skips_holiday": skips,
        "has_previous": bool(before),
        "regular_pool": len(regular_pool),
        "n_paused": len(regular_pool - pool_ids) if active else 0,
    })
    rotation["daynight"]["skips_holiday"] = (
        active or regular_end - skew_from > SKEW_WINDOW_DAYS * 1440)
    holiday["regular_floor"] = regular_rec and regular_rec["p1"]

    # --- weekly debuts (songs first ever heard that week) ---
    debuts = con.execute("""
        WITH firsts AS (SELECT artist, song, min(ts_utc) f FROM plays GROUP BY 1,2)
        SELECT date_trunc('week', f)::DATE::VARCHAR w, count(*) FROM firsts
        GROUP BY 1 ORDER BY 1
    """).fetchall()

    # --- monthly playlist-shape trends -----------------------------------
    # top50_share = how concentrated the month was (December spikes: holiday
    # music crowds everything else out, in the years it takes over). fresh_share =
    # plays from songs that were not played at all the month before. The last
    # column is the holiday share, which says when the others are seasonal.
    trends = con.execute("""
        WITH m AS (
            SELECT date_trunc('month', date_local)::DATE mo, artist, song, count(*) n
            FROM plays GROUP BY 1,2,3),
        tot AS (SELECT mo, sum(n) plays, count(*) distinct_songs FROM m GROUP BY 1),
        rk AS (SELECT mo, n, row_number() OVER (PARTITION BY mo ORDER BY n DESC) r FROM m),
        top50 AS (SELECT mo, sum(n) top_plays FROM rk WHERE r <= 50 GROUP BY 1),
        fresh AS (
            SELECT c.mo, sum(c.n) fresh_plays FROM m c
            LEFT JOIN m p ON p.artist = c.artist AND p.song = c.song
                         AND p.mo = c.mo - INTERVAL 1 MONTH
            WHERE p.song IS NULL GROUP BY 1),
        hol AS (SELECT mo, sum(m.n) hol_plays FROM m JOIN holiday_songs USING (artist, song)
                GROUP BY 1)
        SELECT tot.mo::VARCHAR, tot.plays, tot.distinct_songs,
               round(top50.top_plays::DOUBLE / tot.plays, 3),
               round(coalesce(fresh.fresh_plays, 0)::DOUBLE / tot.plays, 3),
               round(coalesce(hol.hol_plays, 0)::DOUBLE / tot.plays, 3)
        FROM tot JOIN top50 USING (mo) LEFT JOIN fresh USING (mo)
        LEFT JOIN hol USING (mo) ORDER BY 1
    """).fetchall()

    n_plays, n_artists, first_day, last_day = con.execute("""
        SELECT count(*), count(DISTINCT artist),
               min(date_local)::VARCHAR, max(date_local)::VARCHAR FROM plays
    """).fetchone()

    # --- public download files -------------------------------------------
    # Written before meta.json so the coverage panel can quote real file sizes.
    #
    # Timestamps go out **timezone-aware**, which is not what the DB holds:
    # `ts_utc` is naive, and a downloader has no way to know that from the file
    # itself. The CSV is formatted as ISO 8601 with an explicit `Z`, and the
    # Parquet column is a real UTC-aware timestamp (`AT TIME ZONE 'UTC'` reads
    # the naive value *as* UTC, so this is a relabelling, not a shift).
    con.execute(f"""
        COPY (SELECT strftime(date_trunc('second', ts_utc), '%Y-%m-%dT%H:%M:%SZ')
                       AS played_at_utc, artist, song
              FROM plays ORDER BY ts_utc)
        TO '{DATA_OUT / "plays.csv"}' (HEADER, DELIMITER ',')
    """)
    con.execute(f"""
        COPY (SELECT date_trunc('second', ts_utc) AT TIME ZONE 'UTC' AS played_at_utc,
                     artist, song
              FROM plays ORDER BY ts_utc)
        TO '{DATA_OUT / "plays.parquet"}' (FORMAT PARQUET, COMPRESSION ZSTD)
    """)

    # --- records & dataset coverage --------------------------------------
    play_min = [int(m) for m, _, _ in plays]
    # Live shows and adverts. They are not songs, so they stay out of every
    # music statistic, but they are proof the logger was awake — which makes
    # them the difference between "no music" and "nothing observed".
    events = [(int(m), k) for m, k in con.execute(
        "SELECT epoch(ts_utc)::BIGINT // 60, kind FROM station_events ORDER BY ts_utc"
    ).fetchall()] if has_events else []
    # An outage is now a stretch with nothing at all in it, not merely no music.
    down = outage_spans(sorted(set(play_min) | {m for m, _ in events}))
    recurrence = build_recurrence(cur, now["days"]) if active else regular_rec
    records = build_records(con, seq, songs_out, songs_index,
                            pool_ids, down, recurrence, holiday, period)
    blank_days = sum((date.fromisoformat(b) - date.fromisoformat(a)).days + 1
                     for a, b in gaps)
    coverage = build_coverage(play_min, events, down, first_day, last_day, blank_days)
    silence = build_silence(con, down)

    meta = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "total_plays": n_plays,
        "n_songs": len(songs),
        "n_artists": n_artists,
        "first_day": first_day,
        "last_day": last_day,
        "last_play_utc_min": int(plays[-1][0]),
        "gaps": [[a, b] for a, b in gaps],
        "outages": [[a, b] for a, b in down],
        "thin": thin_spans(con),
        "holiday": holiday,
        "weekly_debuts": [[w, n] for w, n in debuts],
        "trends": [list(r) for r in trends],
        "rotation": rotation,
        "recurrence": recurrence,
        "records": records,
        "coverage": coverage,
        "silence": silence,
    }

    write_data_readme(meta)
    (DATA_OUT / "songs.json").write_text(json.dumps(songs_out, separators=(",", ":")))
    (DATA_OUT / "plays.json").write_text(
        json.dumps({"t0": int(t0), "dt": dts, "s": sids}, separators=(",", ":")))
    (DATA_OUT / "meta.json").write_text(json.dumps(meta, separators=(",", ":")))

    # --- artwork thumbs for songs the site knows about ---
    copied = missing = 0
    wanted = {art for _, _, art, _ in songs if art}
    for fname in wanted:
        src = ART_SRC / fname
        dst = ART_OUT / fname
        if dst.exists():
            continue
        if src.exists():
            shutil.copy2(src, dst)
            copied += 1
        else:
            missing += 1

    sizes = {p.name: f"{(DATA_OUT / p.name).stat().st_size / 1024:.0f} KB"
             for p in DATA_OUT.iterdir()}
    print(f"plays: {n_plays:,}  songs: {len(songs):,}  artists: {n_artists:,}")
    print(f"data files: {sizes}")
    print(f"artwork thumbs: +{copied} copied, {missing} referenced but not on disk")
    n_yt = sum(1 for row in songs_out if row[4])
    yt_plays = sum(row[3] for row in songs_out if row[4])
    print(f"youtube links: {n_yt:,}/{len(songs):,} songs, covering {yt_plays:,}/{n_plays:,} plays")
    dn = rotation["daynight"]
    for s in holiday["seasons"]:
        t = s["takeover"]
        print(f"holiday {s['year']}: " + (
            f"took over {t['from']} → {t['to'] or 'still running'}, {t['songs']} songs, "
            f"{t['plays']:,} plays, floor {(t['floor'] or 0) / 60:.1f}h, returned {t['returned']}"
            if t else f"mixed in, {pct_str(s['share'])} of plays 1–25 Dec"))
    print(f"rotation pool ({period}): {rotation['pool_size']} songs "
          f"of {rotation['distinct_songs']} heard; +{rotation['n_entered']} in, "
          f"-{rotation['n_left']} out vs prior window")
    print(f"day/night: {dn['n_night']} night-skewed + {dn['n_day']} day-skewed of "
          f"{dn['n_tested']} tested (chance would give ~{dn['expected']} each); "
          f"z sd={dn['z_sd']}")
    print(f"coverage: {coverage['uptime'] * 100:.1f}% of hours logged something over "
          f"{coverage['span_days']} days ({coverage['song_uptime'] * 100:.1f}% a song, "
          f"+{coverage['event_hours']:,}h from {coverage['n_events']:,} show/advert markers) · "
          f"{coverage['n_outages']} outages "
          f"({coverage['outage_hours']}h, longest {coverage['longest_outage_hours']}h) · "
          f"{coverage['n_quiet']} short quiet blocks ({coverage['quiet_hours']}h)")
    if recurrence:
        r = recurrence
        h = lambda m: f"{m / 60:.1f}h"
        print(f"recurrence: {r['n_gaps']:,} repeat gaps over {r['n_songs']} songs · "
              f"p5 {h(r['p5'])} · median {h(r['p50'])} · p95 {h(r['p95'])}")
        print(f"  spacing: observed CV {r['cv_obs']} vs {r['cv_null']} for a random draw "
              f"respecting the same {h(r['p1'])} floor — {r['cv_steadier']}/{r['cv_n']} songs "
              f"steadier than their own null (half = no clock)")
        print("  bands: " + " · ".join(f"{b['label']} {b['songs']}" for b in r["bands"]))
    print(f"records: {len(records)}")
    if silence:
        b, a = silence["before"], silence["after"]
        print("silence grid: " + " · ".join(
            f"{x['from']}–{x['to']} CT, {'every day' if x['days'] == 'every day' else x['days']}"
            for x in silence["blocks"]))
        print(f"  grid era: {b['days']} days, {b['silent_hours_per_day']}h/day silent, "
              f"{b['plays_per_day']} plays/day"
              + (f" · dropped {silence['changeover']}: {a['days']} days since, "
                 f"{a['silent_hours_per_day']}h/day silent, {a['plays_per_day']} plays/day"
                 if a else " · still in force"))
        m = silence["shows"]["match"]
        print(f"  schedule match: {m['show_hours_off']}/{m['show_hours_total']} published show "
              f"hours off air; {m['other_hours_off']}/{m['other_hours_total']} other hours off air")
        for s in silence["shows"]["per_show"]:
            print(f"    {s['name']}: {s['hours']:,}h — "
                  + ", ".join(f"{y}: {n:,}h" for y, n in s["by_year"]))


if __name__ == "__main__":
    sys.exit(main())
