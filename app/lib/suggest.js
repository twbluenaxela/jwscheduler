// Pure suggestion engine — no DB, no fetch, no React.
// People input shape: { name, g, quals: string[], status }
// History input shape: { name, date }[]
//
// Tag + gender requirements come from CATS (data/index.js) — the SAME source of
// truth the people picker (AssignSheet) uses — so the ✦ suggest button and the
// candidate sheet always agree on who is eligible. (Do NOT re-introduce a private
// CAT_REQS table with the legacy 主席 tag — it was split into 傳道與生活主席 /
// 週末聚會主席 / 守望台主持人 and no member carries 主席 anymore.)
import { CATS } from '../data/index.js';
import {
  partTypeOf,
  effectiveCat,
  slotCat,
  FAMILIES,
  FAMILY_OF,
  CROWD_WINDOW_DAYS,
  MONTHLY_REPEAT_WINDOW_DAYS,
  BROTHER_MONTHLY_CATS,
  countsForMonthlyFlag,
  sameCalendarMonth,
} from './partTypes.mjs';
import { parseCnDate as parseDate, resolveRowDate, toIsoDate } from './cnDate.mjs';
import {
  buildPairIndex,
  partnerPairCounts,
  partnersWithin,
  PAIR_REPEAT_WINDOW_DAYS,
} from './pairHistory.mjs';
import { pioneerBonus } from './appointments.mjs';
import {
  assignmentIntervalInfo,
  compareIntervalViolation,
} from './assignmentPreferences.mjs';

const CAT_REQS = Object.fromEntries(
  Object.entries(CATS).map(([k, v]) => [k, { tag: v.tag, g: v.g }])
);

// How many top-fairness candidates to consider when rotating part types.
// Within this window the person who has gone longest without doing THIS
// specific part type + role wins, so nobody gets stuck with e.g. 初次交談
// or the 助手 role forever while overall fairness stays dominant.
const ROTATE_WINDOW = 5;

// …but the window may only reorder people who are roughly EQUALLY rested.
// 用心準備傳道工作 parts (初次交談 / 再次交談 / 解釋自己的信仰 / 教導人成為門徒)
// are all the same kind of student practice, so the goal is a steady rotation
// through the pool — the type distinction is for the record, not a licence to
// bring someone back early. Without this guard the rotation window could promote
// the 5th-ranked candidate (who served last week) over the 1st (who served two
// months ago) merely because they had never done THAT title, producing
// back-to-back weeks. A candidate may only be rotated ahead if their own gap is
// within one meeting cycle of the best available gap.
const ROTATE_GAP_TOLERANCE_DAYS = 7;

// Year inference lives in cnDate.mjs so the picker (pastHistory) and this
// engine can never disagree about what 「6月 3日」 means.
function historyDate(entry, ref) {
  return resolveRowDate(entry, ref);
}

// How far either side of `ref` a history entry counts toward a person's LOAD.
// The loaded history can span a whole service year; counting every entry ever
// made a brother who carried a heavy summer permanently lose every tie. Load
// means "how often lately", so only ±180 days counts.
const LOAD_WINDOW_DAYS = 180;

// Bounded soft load-balance weights (in days of effective gap) relative to the
// eligible pool's median 180-day load. Keeps rest gap dominant and preserves
// pioneerBonus (7 days) on ties/near-ties while steering extra turns toward
// under-used members and easing multi-qualified brothers.
const LOAD_PENALTY_DAYS_CAT = 10;
const LOAD_PENALTY_DAYS_MEETING = 3;
const LOAD_PENALTY_MIN_DAYS = -6;
const LOAD_PENALTY_MAX_DAYS = 30;

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function nearestAssignmentDays(history, name, ref) {
  const refMs = ref.getTime();
  let nearest = null;
  for (const h of history ?? []) {
    if (h.name !== name) continue;
    const d = historyDate(h, ref);
    if (!d || d.getTime() === refMs) continue;
    const days = Math.floor(Math.abs(d.getTime() - refMs) / 86400000);
    if (nearest == null || days < nearest) nearest = days;
  }
  return nearest;
}

// Deterministic string hash (FNV-1a). No Math.random: the same input must always
// produce the same ranking, but two equally rested, equally loaded candidates
// rotate from week to week instead of the one stored first in the database
// winning every single time.
function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function countWithinLoadWindow(entries, ref) {
  const refMs = ref.getTime();
  const loadWin = LOAD_WINDOW_DAYS * 86400000;
  const counts = new Map();
  for (const h of entries ?? []) {
    if (!h.name) continue;
    const d = historyDate(h, ref);
    if (!d || d.getTime() === refMs) continue;
    if (Math.abs(d.getTime() - refMs) <= loadWin) {
      counts.set(h.name, (counts.get(h.name) ?? 0) + 1);
    }
  }
  return counts;
}

function rankCandidates(people, tag, gender, history, ref, allHistory = history, meetingHistory = history) {
  const eligible = people.filter(p =>
    p.status === 'active' &&
    (p.quals ?? []).includes(tag) &&
    (gender === 'any' || p.g === gender)
  );
  if (!eligible.length) return [];

  const refMs = ref.getTime();
  const loadWin = LOAD_WINDOW_DAYS * 86400000;
  const refIso = toIsoDate(ref);
  const lastSeen = new Map();
  const nextSeen = new Map();
  const counts = new Map();
  for (const h of history) {
    if (!h.name) continue;
    const d = historyDate(h, ref);
    if (!d || d.getTime() === refMs) continue;
    if (d.getTime() < refMs) {
      const prev = lastSeen.get(h.name);
      if (!prev || d > prev) lastSeen.set(h.name, d);
    } else {
      const next = nextSeen.get(h.name);
      if (!next || d < next) nextSeen.set(h.name, d);
    }
    if (Math.abs(d.getTime() - refMs) <= loadWin) {
      counts.set(h.name, (counts.get(h.name) ?? 0) + 1);
    }
  }
  // Within-meeting-type total load (strictly midweek-only or weekend-only).
  const meetingCounts = meetingHistory === history
    ? counts
    : countWithinLoadWindow(meetingHistory, ref);

  const catLoads = eligible.map(p => counts.get(p.name) ?? 0);
  const meetingLoads = eligible.map(p => meetingCounts.get(p.name) ?? 0);
  const medCatLoad = median(catLoads);
  const medMeetingLoad = median(meetingLoads);

  return eligible
    .map((p, idx) => {
      const daysSince = lastSeen.has(p.name)
        ? Math.floor((refMs - lastSeen.get(p.name).getTime()) / 86400000)
        : 9999;
      const daysUntil = nextSeen.has(p.name)
        ? Math.floor((nextSeen.get(p.name).getTime() - refMs) / 86400000)
        : 9999;
      const count = catLoads[idx];
      const meetingCount = meetingLoads[idx];
      // Bounded soft penalty relative to the eligible pool's median load.
      const rawLoadPenalty =
        (count - medCatLoad) * LOAD_PENALTY_DAYS_CAT +
        (meetingCount - medMeetingLoad) * LOAD_PENALTY_DAYS_MEETING;
      const loadPenalty = Math.max(
        LOAD_PENALTY_MIN_DAYS,
        Math.min(LOAD_PENALTY_MAX_DAYS, rawLoadPenalty),
      );
      // 先驅 rank as though they had been free a little longer than they
      // really have (appointments.mjs) — enough to win ties and near-ties, not
      // enough to jump someone genuinely less used.
      const rawGap = Math.min(daysSince, daysUntil) + pioneerBonus(p);
      const gap = rawGap - loadPenalty;
      const interval = assignmentIntervalInfo(p, nearestAssignmentDays(allHistory, p.name, ref));
      return {
        name: p.name,
        rawGap,
        gap,
        count,
        meetingCount,
        interval,
        tie: hashString(`${p.name}|${refIso}`),
      };
    })
    .sort((a, b) =>
      compareIntervalViolation(a.interval, b.interval)
      || b.gap - a.gap
      || a.count - b.count
      || a.meetingCount - b.meetingCount
      || a.tie - b.tie
    );
}

// Names with an assignment in ANY category inside the window (other than the
// meeting itself). They are demoted below everyone who is free around that date
// (see demoteCrowded) — but stay pickable, so slots still fill when the whole
// pool is busy. The default window lives in partTypes.mjs.
function crowdedNames(entries, ref, windowDays = CROWD_WINDOW_DAYS) {
  const refMs = ref.getTime();
  const win = windowDays * 86400000;
  const out = new Set();
  for (const h of entries) {
    if (!h.name) continue;
    const d = historyDate(h, ref);
    if (!d) continue;
    const diff = Math.abs(d.getTime() - refMs);
    if (diff !== 0 && diff <= win) out.add(h.name);
  }
  return out;
}

// Names with an assignment in the SAME calendar month as `ref` (other than the
// meeting itself), matching heatmap.mjs's monthly red-flag rules.
function sameMonthNames(entries, ref) {
  const refMs = ref.getTime();
  const out = new Set();
  for (const h of entries) {
    if (!h.name) continue;
    const d = historyDate(h, ref);
    if (!d || d.getTime() === refMs) continue;
    if (sameCalendarMonth(d, ref)) out.add(h.name);
  }
  return out;
}

function demoteCrowded(ranked, crowded, monthlyFlagged = null) {
  const hasC = crowded?.size > 0;
  const hasM = monthlyFlagged?.size > 0;
  if (!hasC && !hasM) return ranked;
  const tier = (c) => {
    const f = hasM && monthlyFlagged.has(c.name);
    const cr = hasC && crowded.has(c.name);
    if (!f && !cr) return 0; // clean
    if (!f && cr) return 1;  // crowded / 28d repeat, no calendar-month red flag
    if (f && !cr) return 2;  // calendar-month red flag only
    return 3;                // both
  };
  return [...ranked].sort((a, b) => tier(a) - tier(b));
}

function toRef(refDate) {
  if (refDate instanceof Date) return refDate;
  return parseDate(refDate) ?? new Date();
}

function pickOne(ranked, used) {
  for (const c of ranked) {
    if (!used.has(c.name)) {
      used.add(c.name);
      return c.name;
    }
  }
  return null;
}

// A candidate may lose a pick to a better-rested rival, never to a barely-rested
// one. Pair variety is a TIEBREAK inside this band of fairness, not a rule that
// outranks rest: a sister rested 200 days with one past pairing must beat a
// sister rested 5 days who has never paired.
const PAIR_GAP_TOLERANCE_DAYS = 28;

// Fairness-first pick with part-type rotation and strict same-gender support.
// - strictG: S-38 hard gender filter for 傳道示範 demos (never falls back to
//   opposite gender; leaves the slot empty if no same-gender candidate exists).
// - type/role: among the top ROTATE_WINDOW by fairness within
//   ROTATE_GAP_TOLERANCE_DAYS, pick whoever has gone longest without this
//   specific (type, role), and for 學生 ('0') slots favor fewer recent student
//   turns so nobody gets stuck as a perpetual 助手.
// - pairedCounts / pairedRecently: partnership balance within the rest band.
function pickRotated(ranked, used, {
  type,
  role,
  typeRoleLast,
  strictG,
  genderOf,
  crowded,
  monthlyFlagged,
  pairedRecently,
  pairedCounts,
  studentCount,
  allowedNames,
} = {}) {
  let avail = ranked.filter(c => !used.has(c.name));
  if (allowedNames) {
    avail = avail.filter(c => allowedNames.has(c.name));
  }
  // S-38: strict same-gender filter for 傳道示範 demo pairs — never fall back.
  if (strictG && genderOf) {
    avail = avail.filter(c => genderOf(c.name) === strictG);
  }
  if (!avail.length) return null;

  // A personal interval is a strong preference, not a ban. Prefer anyone who
  // is already outside their interval; if everyone remaining is inside, keep
  // them sorted by lowest violation ratio (already guaranteed by rankCandidates).
  const outsideInterval = avail.filter(c => !c.interval);
  if (outsideInterval.length) avail = outsideInterval;

  // Heatmap-aligned calendar-month demotion + 7d crowd / 28d family repeat.
  // Avoid creating a calendar-month red flag whenever a non-flagged candidate
  // exists; then avoid 7d crowd / 28d family repeat. Never an exclusion.
  if (monthlyFlagged?.size) {
    const noMonthFlag = avail.filter(c => !monthlyFlagged.has(c.name));
    if (noMonthFlag.length) avail = noMonthFlag;
  }
  if (crowded?.size) {
    const free = avail.filter(c => !crowded.has(c.name));
    if (free.length) avail = free;
  }
  if (!avail.length) return null;

  // Pair variety only applies inside the rest tolerance: anyone genuinely much
  // better rested than the best available candidate is dropped BEFORE the
  // partnership filters run, so a past pairing can never cost someone a pick
  // against a barely-rested rival.
  const restFloor = avail[0].gap - PAIR_GAP_TOLERANCE_DAYS;
  avail = avail.filter(c => c.gap >= restFloor);

  // Partnership balance. Prefer a never-used pair; if every option is a repeat,
  // prefer the least-used pairing.
  if (pairedCounts) {
    const minCount = Math.min(...avail.map(c => pairedCounts.get(c.name) ?? 0));
    avail = avail.filter(c => (pairedCounts.get(c.name) ?? 0) === minCount);
  }
  // Pair variety: someone already paired with this slot's counterpart inside
  // PAIR_REPEAT_WINDOW_DAYS drops below everyone who has not been.
  if (pairedRecently?.size) {
    const fresh = avail.filter(c => !pairedRecently.has(c.name));
    if (fresh.length) avail = fresh;
  }
  if (!avail.length) return null;

  let best = avail[0];
  if (type && typeRoleLast) {
    const floor = avail[0].gap - ROTATE_GAP_TOLERANCE_DAYS;
    const pool = avail.filter(c => c.gap >= floor).slice(0, ROTATE_WINDOW);
    best = pool.reduce((a, b) => {
      const la = typeRoleLast.get(`${a.name}|${type}|${role}`) ?? -1;
      const lb = typeRoleLast.get(`${b.name}|${type}|${role}`) ?? -1;
      // When filling a 學生 ('0') slot, nudge perpetual helpers forward by
      // comparing recent student turns when neither candidate has a strictly
      // older/never turn for this (type, role), OR when one has 0 student turns.
      if (role === '0' && studentCount) {
        const sa = studentCount.get(a.name) ?? 0;
        const sb = studentCount.get(b.name) ?? 0;
        if ((sa === 0) !== (sb === 0)) return sb < sa ? b : a;
      }
      if (lb !== la) return lb < la ? b : a; // strictly older (or never) wins
      if (role === '0' && studentCount) {
        const sa = studentCount.get(a.name) ?? 0;
        const sb = studentCount.get(b.name) ?? 0;
        if (sb !== sa) return sb < sa ? b : a;
      }
      return a; // tie keeps fairness order
    });
  }
  used.add(best.name);
  return best.name;
}

// Dynamic MRV comparison: dead pools (totalAvail === 0) go last; otherwise
// tightest effective free pool first, then total available, then programme order.
function compareMrv(a, b) {
  if ((a.total === 0) !== (b.total === 0)) return a.total === 0 ? 1 : -1;
  return (a.free - b.free) || (a.total - b.total) || (a.order - b.order);
}

// Suggest speaker, chair, wt, read for a weekend row.
// existing: already-filled fields to exclude from suggestions.
// pastRows: ALL schedule rows — past AND future (future bookings count against
//   a candidate via the bidirectional gap + crowd demotion).
// refDate: the row's meeting date (Date or date-string); defaults to today.
export function suggestWeekendRow(people, pastRows, existing = {}, refDate = new Date(), allHistory = null) {
  const ref = toRef(refDate);
  const used = new Set(Object.values(existing).filter(Boolean));
  const hist = {
    speaker: pastRows.filter(r => r.speaker).map(r => ({ name: r.speaker, date: r.date, isoDate: r.isoDate })),
    chair:   pastRows.filter(r => r.chair).map(r => ({ name: r.chair,   date: r.date, isoDate: r.isoDate })),
    wt:      pastRows.filter(r => r.wt).map(r => ({ name: r.wt,         date: r.date, isoDate: r.isoDate })),
    read:    pastRows.filter(r => r.read).map(r => ({ name: r.read,      date: r.date, isoDate: r.isoDate })),
  };
  // Within-meeting-type total load stays strictly weekend-only.
  const weekendAll = [...hist.speaker, ...hist.chair, ...hist.wt, ...hist.read];
  const crowded = crowdedNames(weekendAll, ref);
  const everyAssignment = allHistory ?? weekendAll;

  const result = {
    speaker: null,
    chair: null,
    wt: null,
    read: null,
  };
  const slots = [
    { field: 'speaker', catKey: 'publictalk',   history: hist.speaker, order: 0 },
    { field: 'chair',   catKey: 'weekendchair', history: hist.chair,   order: 1 },
    { field: 'wt',      catKey: 'wt',           history: hist.wt,      order: 2 },
    { field: 'read',    catKey: 'wtread',       history: hist.read,    order: 3 },
  ].filter(s => !existing[s.field]);

  const measureSlot = (s) => {
    const req = CAT_REQS[s.catKey];
    let total = 0;
    let free = 0;
    for (const p of people) {
      if (p.status !== 'active') continue;
      if (!(p.quals ?? []).includes(req.tag)) continue;
      if (req.g !== 'any' && p.g !== req.g) continue;
      if (used.has(p.name)) continue;
      total++;
      const insideInterval = Boolean(assignmentIntervalInfo(p, nearestAssignmentDays(everyAssignment, p.name, ref)));
      if (!insideInterval && !crowded.has(p.name)) free++;
    }
    return { free, total, order: s.order };
  };

  while (slots.length) {
    slots.sort((a, b) => compareMrv(measureSlot(a), measureSlot(b)));
    const next = slots.shift();
    const req = CAT_REQS[next.catKey];
    const ranked = demoteCrowded(
      rankCandidates(people, req.tag, req.g, next.history, ref, everyAssignment, weekendAll),
      crowded,
    );
    result[next.field] = pickOne(ranked, used);
  }
  return result;
}

// Suggest assignments for all empty slots in a midweek week.
// week: { id, treasures, ministry, living } frontend shape (parts have .id = partKey, .cat, .roleLabel, .title)
// existingAssignments: { [slotId]: name } — already confirmed slots
// pastHistory: [{ name, cat, date, type?, role? }] — ALL other weeks, past AND
//   future (upcoming bookings count against a candidate via the bidirectional
//   gap + crowd demotion). cat is the EFFECTIVE cat (ministry talks under
//   'ministrytalk'); type/role enable part-type rotation and are optional
//   (old-shape entries still count toward overall fairness).
export function suggestMidweekWeek(people, week, existingAssignments, pastHistory, refDate = new Date(), allHistory = pastHistory) {
  const ref = toRef(refDate);
  const refMs = ref.getTime();
  const loadWin = LOAD_WINDOW_DAYS * 86400000;
  const wId = `mw${week.id}`;
  const used = new Set(Object.values(existingAssignments).filter(Boolean));
  const result = {};
  const genderByName = new Map(people.map(p => [p.name, p.g]));
  const genderOf = (name) => genderByName.get(name);

  const histByCat = {};
  // `${name}|${type}|${role}` -> latest ms. FUTURE entries count too: someone
  // already booked for 初次交談 next week is the MOST recent holder of that
  // part type, not "never did it" — otherwise the rotation window would
  // resurrect exactly the person the bidirectional gap just pushed down.
  const typeRoleLast = new Map();
  // Recent 學生 ('0') count in ministry demos (±180d) to avoid perpetual helpers.
  const studentCount = new Map();
  for (const h of pastHistory) {
    (histByCat[h.cat] ??= []).push({ name: h.name, date: h.date, isoDate: h.isoDate });
    const d = historyDate(h, ref);
    if (!d || d.getTime() === refMs) continue;
    if (h.type && h.role != null) {
      const k = `${h.name}|${h.type}|${h.role}`;
      const prev = typeRoleLast.get(k);
      if (prev == null || d.getTime() > prev) typeRoleLast.set(k, d.getTime());
    }
    if (h.cat === 'ministry' && String(h.role) === '0' && Math.abs(d.getTime() - refMs) <= loadWin) {
      studentCount.set(h.name, (studentCount.get(h.name) ?? 0) + 1);
    }
  }

  // 學生／助手 pairing history. Entries carrying a `pairId` (weekId+partKey)
  // are the two halves of ONE pair-capable part: grouping by pairId recovers
  // who served WITH whom, without the caller having to pass a second history.
  const pairSlots = new Map();
  for (const h of pastHistory) {
    if (!h.pairId || h.role == null || !h.name) continue;
    const slot = pairSlots.get(h.pairId) ?? { date: h.date, isoDate: h.isoDate };
    slot[String(h.role)] = h.name;
    pairSlots.set(h.pairId, slot);
  }
  const pairIndex = buildPairIndex(
    [...pairSlots.values()]
      .filter(s => s['0'] && s['1'])
      .map(s => ({ a: s['0'], b: s['1'], date: historyDate(s, ref) }))
      .filter(s => s.date)
  );

  // Within-meeting-type total load stays strictly midweek-only.
  const crowded = crowdedNames(pastHistory, ref);
  // Heatmap-aligned calendar-month busy sets (midweek-only).
  const sameMonthAny = sameMonthNames(pastHistory, ref);
  const sameMonthBrother = sameMonthNames(
    pastHistory.filter(h => BROTHER_MONTHLY_CATS.has(h.cat)),
    ref,
  );
  const monthlyFlagSetFor = (catKey) => {
    const out = new Set();
    for (const p of people) {
      if (p.g === 'F' && sameMonthAny.has(p.name)) out.add(p.name);
      else if (p.g === 'M' && countsForMonthlyFlag('M', catKey) && sameMonthBrother.has(p.name)) out.add(p.name);
    }
    return out;
  };
  // Per-FAMILY monthly repeat sets — a 朗讀 turn last week must not demote a
  // ministry candidate (and vice versa); only same-family load counts.
  const monthlyByFamily = Object.fromEntries(
    Object.entries(FAMILIES).map(([fam, cats]) => [
      fam,
      crowdedNames(
        pastHistory.filter(h => cats.includes(h.cat)),
        ref,
        MONTHLY_REPEAT_WINDOW_DAYS,
      ),
    ])
  );
  const effCrowdedFor = (catKey) => {
    const fam = FAMILY_OF.get(catKey);
    return fam ? new Set([...crowded, ...monthlyByFamily[fam]]) : crowded;
  };
  const histFor = (catKey) => {
    const fam = FAMILY_OF.get(catKey);
    return fam ? FAMILIES[fam].flatMap(c => histByCat[c] ?? []) : (histByCat[catKey] ?? []);
  };
  // Memoize per-person nearest assignment distance across allHistory for MRV.
  const nearestAllCache = new Map();
  const isInsideInterval = (p) => {
    if (!nearestAllCache.has(p.name)) {
      nearestAllCache.set(p.name, nearestAssignmentDays(allHistory, p.name, ref));
    }
    return Boolean(assignmentIntervalInfo(p, nearestAllCache.get(p.name)));
  };

  const suggest = (slotId, catKey, opts = {}) => {
    if (existingAssignments[slotId]) return;
    const req = CAT_REQS[catKey];
    if (!req) return;
    const effCrowded = effCrowdedFor(catKey);
    const monthlyFlagged = monthlyFlagSetFor(catKey);
    const hist = histFor(catKey);
    const ranked = demoteCrowded(
      rankCandidates(people, req.tag, req.g, hist, ref, allHistory, pastHistory),
      effCrowded,
      monthlyFlagged,
    );
    const pairedRecently = opts.pairWith
      ? partnersWithin(pairIndex, opts.pairWith, ref, PAIR_REPEAT_WINDOW_DAYS)
      : null;
    const pairedCounts = opts.pairWith
      ? partnerPairCounts(pairIndex, opts.pairWith, ref)
      : null;
    const name = pickRotated(ranked, used, {
      ...opts,
      typeRoleLast,
      genderOf,
      crowded: effCrowded,
      monthlyFlagged,
      pairedRecently,
      pairedCounts,
      studentCount,
    });
    if (name) result[slotId] = name;
  };

  // Count eligible / free candidates for a single catKey (optionally locked to gender).
  const countPool = (catKey, strictG = null) => {
    const req = CAT_REQS[catKey];
    if (!req) return { free: 0, total: 0 };
    const effCrowded = effCrowdedFor(catKey);
    const monthlyFlagged = monthlyFlagSetFor(catKey);
    let total = 0;
    let free = 0;
    for (const p of people) {
      if (p.status !== 'active') continue;
      if (!(p.quals ?? []).includes(req.tag)) continue;
      if (req.g !== 'any' && p.g !== req.g) continue;
      if (strictG && p.g !== strictG) continue;
      if (used.has(p.name)) continue;
      total++;
      if (!isInsideInterval(p) && !effCrowded.has(p.name) && !monthlyFlagged.has(p.name)) free++;
    }
    return { free, total };
  };

  // Count same-gender viable candidates for a 傳道示範 pair when both halves are empty.
  const demoViableStudents = (catKey) => {
    const req = CAT_REQS[catKey];
    if (!req) return { allowedNames: new Set(), free: 0, total: 0, preferredNames: new Set() };
    const effCrowded = effCrowdedFor(catKey);
    const monthlyFlagged = monthlyFlagSetFor(catKey);
    const avail = people.filter(p =>
      p.status === 'active' &&
      (p.quals ?? []).includes(req.tag) &&
      (req.g === 'any' || p.g === req.g) &&
      !used.has(p.name)
    );
    const byGender = new Map();
    for (const p of avail) {
      const g = p.g;
      if (!g) continue;
      if (!byGender.has(g)) byGender.set(g, []);
      byGender.get(g).push(p);
    }
    const allowedNames = new Set();
    const preferredNames = new Set();
    let free = 0;
    for (const [, group] of byGender) {
      if (group.length < 2) continue; // S-38: need at least one same-gender helper
      for (const s of group) {
        allowedNames.add(s.name);
        const sFree = !isInsideInterval(s) && !effCrowded.has(s.name) && !monthlyFlagged.has(s.name);
        const hasFreeHelper = group.some(h =>
          h.name !== s.name &&
          !isInsideInterval(h) &&
          !effCrowded.has(h.name) &&
          !monthlyFlagged.has(h.name)
        );
        if (hasFreeHelper) {
          const recentPartners = partnersWithin(pairIndex, s.name, ref, PAIR_REPEAT_WINDOW_DAYS);
          const hasFreshFreeHelper = group.some(h =>
            h.name !== s.name &&
            !isInsideInterval(h) &&
            !effCrowded.has(h.name) &&
            !monthlyFlagged.has(h.name) &&
            !recentPartners.has(h.name)
          );
          if (hasFreshFreeHelper) preferredNames.add(s.name);
        }
        if (sFree && hasFreeHelper) free++;
      }
    }
    return { allowedNames, preferredNames, free, total: allowedNames.size };
  };

  let order = 0;
  const units = [
    {
      order: order++,
      isDone: () => Boolean(existingAssignments[`${wId}_chairman`]),
      measure: () => countPool('chairman'),
      run: () => suggest(`${wId}_chairman`, 'chairman'),
    },
    {
      order: order++,
      isDone: () => Boolean(existingAssignments[`${wId}_openPrayer`]),
      measure: () => countPool('prayer'),
      run: () => suggest(`${wId}_openPrayer`, 'prayer'),
    },
    {
      order: order++,
      isDone: () => Boolean(existingAssignments[`${wId}_closePrayer`]),
      measure: () => countPool('prayer'),
      run: () => suggest(`${wId}_closePrayer`, 'prayer'),
    },
  ];

  for (const section of ['treasures', 'ministry', 'living']) {
    for (const part of week[section] ?? []) {
      const type = part.cat === 'ministry' ? partTypeOf(part.title) : null;
      const isDemo = part.cat === 'ministry' && String(part.roleLabel ?? '').includes('/');
      const slot0 = `${wId}_${part.id}_0`;
      const slot1 = `${wId}_${part.id}_1`;
      const hasHelper = String(part.roleLabel ?? '').includes('/') && !part.hideHelper;
      const cat0 = effectiveCat(part);
      const cat1 = slotCat(part, '1');
      units.push({
        order: order++,
        isDone: () => Boolean(existingAssignments[slot0]) && (!hasHelper || Boolean(existingAssignments[slot1])),
        measure: () => {
          const filled0 = existingAssignments[slot0];
          const filled1 = hasHelper ? existingAssignments[slot1] : null;
          if (!hasHelper) return countPool(cat0);
          if (isDemo) {
            if (filled0 && !filled1) return countPool(cat1, genderOf(filled0) ?? null);
            if (!filled0 && filled1) return countPool(cat0, genderOf(filled1) ?? null);
            const v = demoViableStudents(cat0);
            return { free: v.free, total: v.total };
          }
          const p0 = filled0 ? null : countPool(cat0);
          const p1 = filled1 ? null : countPool(cat1);
          if (p0 && p1) return { free: Math.min(p0.free, p1.free), total: Math.min(p0.total, p1.total) };
          return p0 ?? p1;
        },
        run: () => {
          const filled0 = existingAssignments[slot0];
          const filled1 = hasHelper ? existingAssignments[slot1] : null;
          if (isDemo && hasHelper) {
            // S-38 STRICT: zero mixed-gender pairs ever suggested.
            if (!filled0 && filled1) {
              const strictG = genderOf(filled1) ?? null;
              if (strictG) {
                suggest(slot0, cat0, { type, role: '0', strictG, pairWith: filled1 });
              }
              return;
            }
            if (!filled0 && !filled1) {
              const { allowedNames, preferredNames } = demoViableStudents(cat0);
              if (!allowedNames.size) {
                // No same-gender pair exists anywhere in the remaining pool:
                // still allow filling the student slot while leaving the
                // unpaired helper slot empty (zero mixed-gender pairs ever).
                suggest(slot0, cat0, { type, role: '0' });
                return;
              }
              // Only restrict to preferredNames when doing so keeps candidates
              // available and doesn't exclude genuinely much better-rested pairs.
              const usePreferred = preferredNames.size > 0 && (() => {
                const effCrowded = effCrowdedFor(cat0);
                const monthlyFlagged = monthlyFlagSetFor(cat0);
                const req = CAT_REQS[cat0];
                const ranked = demoteCrowded(
                  rankCandidates(people, req.tag, req.g, histFor(cat0), ref, allHistory, pastHistory),
                  effCrowded,
                  monthlyFlagged,
                ).filter(c => !used.has(c.name) && allowedNames.has(c.name));
                if (!ranked.length) return false;
                const bestFree = ranked.filter(c => !c.interval && !monthlyFlagged.has(c.name) && !effCrowded.has(c.name));
                const band = bestFree.length ? bestFree : ranked;
                const bestGap = band[0].gap;
                return band.some(c => preferredNames.has(c.name) && c.gap >= bestGap - PAIR_GAP_TOLERANCE_DAYS);
              })();
              suggest(slot0, cat0, {
                type,
                role: '0',
                allowedNames: usePreferred ? preferredNames : allowedNames,
              });
            }
            const student = existingAssignments[slot0] || result[slot0];
            if (student && !filled1) {
              const strictG = genderOf(student) ?? null;
              if (strictG) {
                suggest(slot1, cat1, { type, role: '1', strictG, pairWith: student });
              }
            }
            return;
          }
          // Non-demo (single slot, hideHelper, or CBS 主持/朗讀).
          suggest(slot0, cat0, {
            type,
            role: '0',
            pairWith: isDemo ? existingAssignments[slot1] || null : null,
          });
          if (hasHelper) {
            suggest(slot1, cat1, { type, role: '1' });
          }
        },
      });
    }
  }

  // Dynamic MRV: re-measure remaining unfilled units before each pick so every
  // assignment updates the effective pool of the remaining units immediately.
  const pending = units.filter(u => !u.isDone());
  while (pending.length) {
    pending.sort((a, b) => compareMrv({ ...a.measure(), order: a.order }, { ...b.measure(), order: b.order }));
    const next = pending.shift();
    next.run();
  }

  return result;
}
