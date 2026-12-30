// Pure candidate ranking for the manual picker (AssignSheet) — no React, so it
// can be unit-tested next to the ✦ suggest engine it has to agree with.
//
// The two entry points to the same decision are the ✦ button (app/lib/suggest.js)
// and this sheet. They MUST rank on the same notion of recency: a reviewer caught
// them diverging after assignment families were introduced — the engine ranked
// 經文朗讀 on the whole 朗讀 family while this picker still ranked per-cat and
// offered a brother who read at 研經班 six weeks ago as 從未擔任此項. The demotion
// windows (CROWD_WINDOW_DAYS / MONTHLY_REPEAT_WINDOW_DAYS) therefore live in
// partTypes.mjs and are imported by both files rather than spelled out here.
import { CATS } from '../data/index.js';
import { pairingSummary } from './pairHistory.mjs';
import {
  familyCats,
  CROWD_WINDOW_DAYS,
  BROTHER_MONTHLY_CATS,
  countsForMonthlyFlag,
} from './partTypes.mjs';
import { pioneerBonus } from './appointments.mjs';
import {
  ASSIGNMENT_INTERVAL_WEIGHT,
  assignmentIntervalInfo,
  compareIntervalViolation,
} from './assignmentPreferences.mjs';

const WEEKEND_CAT_KEYS = new Set(['publictalk', 'weekendchair', 'wt', 'wtread']);

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function buildCandidates(people, catKey, jitter, spread, pastHistory, pair) {
  const c = CATS[catKey];
  if (!c || !people?.length) return [];
  const sibCats = familyCats(catKey);
  const isWeekend = WEEKEND_CAT_KEYS.has(catKey);
  const meetingTags = Object.entries(CATS)
    .filter(([k]) => WEEKEND_CAT_KEYS.has(k) === isWeekend)
    .map(([, v]) => v.tag);
  const brotherMonthlyTags = [...BROTHER_MONTHLY_CATS]
    .map(k => CATS[k]?.tag)
    .filter(Boolean);

  const eligible = people.filter(
    p => p.status === 'active' && (p.quals ?? []).includes(c.tag) && (c.g === 'any' || p.g === c.g)
  );
  if (!eligible.length) return [];

  // Compute pool-relative 180-day load medians (strictly within the same
  // meeting type: midweek and weekend stay separate).
  const catLoads = eligible.map(p =>
    sibCats.reduce((sum, fc) => sum + (pastHistory?.[p.name]?.[CATS[fc]?.tag]?.halfYearCount ?? 0), 0)
  );
  const meetingLoads = eligible.map(p =>
    meetingTags.reduce((sum, tag) => sum + (pastHistory?.[p.name]?.[tag]?.halfYearCount ?? 0), 0)
  );
  const medCatLoad = median(catLoads);
  const medMeetingLoad = median(meetingLoads);

  return eligible
    .map((p, idx) => {
      const entry = pastHistory?.[p.name]?.[c.tag];
      // daysSince/daysUntil are precomputed relative to the slot's date in
      // buildPastHistory. The weight uses the BIDIRECTIONAL gap: someone
      // already booked for this part in an upcoming week ranks like someone
      // who just served — otherwise editing an earlier week double-books them.
      const d = entry?.daysSince ?? null;
      const u = entry?.daysUntil ?? null;
      const load = entry?.halfYearCount ?? 0;
      const catLoad = catLoads[idx];
      const meetingLoad = meetingLoads[idx];
      // FAMILY recency (partTypes.mjs): for 用心準備傳道工作 and 朗讀 cats the
      // sibling cat's turns count too, so a brother who read at 研經班 six weeks
      // ago is not offered as "從未擔任此項" for 經文朗讀. This must match the
      // ✦ engine, which ranks family cats on the union of the family's history —
      // the two entry points to the same decision have to agree.
      let famGap = null, famVia = null;
      for (const fc of sibCats) {
        const fe = pastHistory?.[p.name]?.[CATS[fc]?.tag];
        for (const g of [fe?.daysSince, fe?.daysUntil]) {
          if (g != null && (famGap === null || g < famGap)) { famGap = g; famVia = fc; }
        }
      }
      // Nearest assignment in ANY category — warns when the person is busy
      // with a different part around this date.
      let anyGap = null;
      for (const e of Object.values(pastHistory?.[p.name] ?? {})) {
        for (const g of [e.daysSince, e.daysUntil]) {
          if (g != null && (anyGap === null || g < anyGap)) anyGap = g;
        }
      }
      // Heatmap-aligned calendar-month repeat: sisters on any 2nd part in the
      // same calendar month; brothers on any 2nd part in ministry / ministrytalk /
      // reading in the same calendar month. Demotion, never an exclusion.
      let sameMonthRepeat = false;
      if (p.g === 'F') {
        sameMonthRepeat = Object.values(pastHistory?.[p.name] ?? {}).some(e => (e.sameMonthCount ?? 0) > 0);
      } else if (p.g === 'M' && countsForMonthlyFlag('M', catKey)) {
        sameMonthRepeat = brotherMonthlyTags.some(tag => (pastHistory?.[p.name]?.[tag]?.sameMonthCount ?? 0) > 0);
      }
      // Same 先驅 nudge the ✦ engine applies (appointments.mjs), in the same
      // unit (days of gap) and before the weight curve, so the two entry points
      // to this decision keep ranking on one rule.
      const gap = Math.min(d ?? 9999, u ?? 9999, famGap ?? 9999) + pioneerBonus(p);
      let w = Math.pow(gap, spread);
      // Bounded load-balance adjustment relative to the pool median so low-load
      // members catch up and multi-qualified brothers aren't overworked, while
      // keeping rest gap dominant and preserving pioneerBonus.
      const loadScore = (catLoad - medCatLoad) * 0.08 + (meetingLoad - medMeetingLoad) * 0.04;
      const loadClamped = Math.max(-0.25, Math.min(0.6, loadScore));
      w *= 1 / (1 + loadClamped);
      // The crowd window is shared with the ✦ engine (partTypes.mjs): an
      // assignment 10 days away is neither "recent" nor "busy nearby" in either
      // entry point, and nothing here may disagree with suggest.js about it.
      const recent = d !== null && d < CROWD_WINDOW_DAYS;
      const soon = u !== null && u < CROWD_WINDOW_DAYS;
      const busyNearby = !recent && !soon && anyGap !== null && anyGap < CROWD_WINDOW_DAYS;
      if (recent || soon) w *= 0.1;
      else if (busyNearby) w *= 0.3;
      if (sameMonthRepeat) w *= 0.15;
      // Personal cadence is global across assignment categories. It is a strong
      // demotion, not an exclusion, so a small pool can still fill the slot.
      const interval = assignmentIntervalInfo(p, anyGap);
      if (interval) w *= ASSIGNMENT_INTERVAL_WEIGHT;
      // 學生／助手 variety: every previous pairing is shown and counted. Fresh
      // pairs rank first; among repeats, a lower historical count ranks higher.
      const paired = pair?.with
        ? pairingSummary(pair.index, p.name, pair.with, pair.ref)
        : null;
      if (paired) w *= 1 / (1 + paired.count * 4);
      if (paired?.recent) w *= 0.5;
      if (jitter) w *= 0.55 + Math.random() * 0.9;
      // Only worth showing when the family turn is the NEARER one and it was in
      // a different cat — otherwise the per-cat line above already says it.
      const viaFamily = famVia && famVia !== catKey && famGap != null && famGap < (d ?? 9999)
        ? { days: famGap, name: CATS[famVia]?.name ?? famVia }
        : null;
      return {
        n: p.name,
        g: p.g,
        a: p.appt,
        d,
        u,
        w,
        recent,
        soon,
        busyNearby,
        sameMonthRepeat,
        load,
        paired,
        viaFamily,
        interval,
        note: p.assignmentNote ?? '',
      };
    })
    .sort((a, b) => (
      compareIntervalViolation(a.interval, b.interval) || b.w - a.w
    ));
}
