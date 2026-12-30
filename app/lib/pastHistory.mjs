// Pure function — no React, no DB, no fetch.
// Builds a history map of assignments around a reference date per person+tag,
// used by AssignSheet to display real recency stats.
//
// refDate: the date of the slot being assigned (not necessarily today).
//   Assignments STRICTLY BEFORE refDate feed lastDate/daysSince/halfYearCount;
//   assignments STRICTLY AFTER refDate feed nextDate/daysUntil/upcomingCount —
//   editing an earlier week must see that a person is already booked in an
//   upcoming week (otherwise reassigning 9/10 can double-book someone who is
//   on the schedule for 9/17). An assignment ON refDate itself is the meeting
//   being planned (the slot being edited / a sibling on the same date) and
//   counts in neither direction.
//   `daysSince`/`daysUntil` are measured from refDate — so 6/3 shows "28 天"
//   when assigning for 7/1, never 0 (same-day) or a negative number.
//
// Returns: { [name]: { [tag]: { lastDate: Date|null, daysSince: number|null,
//   halfYearCount: number, nextDate: Date|null, daysUntil: number|null,
//   upcomingCount: number } } }

import { CATS } from '../data/index.js';
import { slotCat, sameCalendarMonth } from './partTypes.mjs';
import { parseCnDate as parseDate, resolveRowDate } from './cnDate.mjs';
import { parseMidweekSlotId } from './slotId.mjs';
import { isMidweekSuspended } from './weekType.mjs';

// Returns the meeting date for the slot being assigned.
// Falls back to today if the slot's week/row can't be found.
export function slotRefDate(slotId, midweekWeeks, weekendRows) {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  if (slotId?.startsWith('mw')) {
    const weekId = parseMidweekSlotId(slotId)?.weekId;
    const w = midweekWeeks.find(wk => wk.id === weekId);
    if (w) {
      const d = resolveRowDate(w, now);
      if (d) return d;
    }
  } else if (slotId?.startsWith('we')) {
    const rowId = Number(slotId.split('_')[0].slice(2));
    const row = weekendRows.find(r => r._id === rowId || r.id === rowId);
    if (row) {
      const d = resolveRowDate(row, now);
      if (d) return d;
    }
  }
  return now;
}

export function buildPastHistory(midweekWeeks, assignments, weekendRows, refDate = new Date()) {
  const ref = new Date(refDate);
  ref.setHours(0, 0, 0, 0);
  const halfYearAgo = new Date(ref);
  halfYearAgo.setDate(halfYearAgo.getDate() - 180);

  const weekDateMap = {};
  for (const w of midweekWeeks) {
    if (isMidweekSuspended(w)) continue;
    const d = resolveRowDate(w, ref);
    if (d) weekDateMap[w.id] = d;
  }

  const hist = {};

  function record(name, tag, date) {
    // An assignment ON the slot's own meeting date is the meeting being planned
    // (the slot being edited / a sibling on the same date) — count it in
    // neither direction. Before ref → past stats; after ref → upcoming stats.
    if (!name || !tag || !date || +date === +ref) return;
    if (!hist[name]) hist[name] = {};
    if (!hist[name][tag]) {
      hist[name][tag] = {
        lastDate: null,
        halfYearCount: 0,
        nextDate: null,
        upcomingCount: 0,
        sameMonthCount: 0,
      };
    }
    const entry = hist[name][tag];
    if (sameCalendarMonth(date, ref)) {
      entry.sameMonthCount++;
    }
    if (date < ref) {
      if (!entry.lastDate || date > entry.lastDate) entry.lastDate = date;
      if (date >= halfYearAgo) entry.halfYearCount++;
    } else {
      if (!entry.nextDate || date < entry.nextDate) entry.nextDate = date;
      entry.upcomingCount++;
    }
  }

  for (const [slotId, name] of Object.entries(assignments)) {
    if (!name || !slotId.startsWith('mw')) continue;
    const parsed = parseMidweekSlotId(slotId);
    if (!parsed) continue;
    const { weekId, key, partKey, index } = parsed;
    const date = weekDateMap[weekId];
    if (!date) continue;
    if (key === 'chairman') {
      record(name, CATS.chairman.tag, date);
    } else if (key === 'openPrayer' || key === 'closePrayer') {
      record(name, CATS.prayer.tag, date);
    } else {
      // partKey is 't0', 'm0', or an added part's 'x_…'. Splitting on '_' here
      // took only 'x' for an added part, so those assignments never reached the
      // fairness history at all.
      const w = midweekWeeks.find(wk => wk.id === weekId);
      // Mapped weeks store parts under section arrays (treasures/ministry/living),
      // not a flat `parts` array. Fall back to `parts` for seed/test data.
      const allParts = w
        ? [...(w.treasures ?? []), ...(w.ministry ?? []), ...(w.living ?? []), ...(w.parts ?? [])]
        : [];
      const part = allParts.find(p => p.id === partKey);
      // Slot-level cat: ministry 演講 parts count under 傳道演講, the CBS
      // reader (_1) under 研經班朗讀 — matching the pool the picker offers.
      const catKey = part ? slotCat(part, index) : null;
      if (catKey && CATS[catKey]) record(name, CATS[catKey].tag, date);
    }
  }

  const weTagMap = {
    speaker: CATS.publictalk?.tag,
    chair:   CATS.weekendchair?.tag,
    wt:      CATS.wt?.tag,
    read:    CATS.wtread?.tag,
  };
  for (const row of weekendRows) {
    if (row.type === 'event' || row.type === 'suspended') continue;
    const d = resolveRowDate(row, ref);
    if (!d) continue;
    for (const [field, tag] of Object.entries(weTagMap)) {
      if (tag) record(row[field], tag, d);
    }
    // 招待 has no candidate category of its own, but it is still an assignment
    // and must count toward a person's preferred all-role interval.
    record(row.host, '__all__', d);
  }

  // Compute day distances relative to refDate (never negative — lastDate < ref < nextDate).
  for (const tags of Object.values(hist)) {
    for (const entry of Object.values(tags)) {
      entry.daysSince = entry.lastDate
        ? Math.floor((ref - entry.lastDate) / 86400000)
        : null;
      entry.daysUntil = entry.nextDate
        ? Math.floor((entry.nextDate - ref) / 86400000)
        : null;
    }
  }

  return hist;
}
