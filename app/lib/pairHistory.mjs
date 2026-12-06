// Pure helpers for 學生／助手 pairing history - no DB, no React, no fetch.
//
// 傳道示範 parts put two sisters together (學生 + 助手). Beyond rotating WHO
// serves, the congregation wants to rotate WHO SERVES WITH WHOM: the same two
// sisters paired again a few weeks later wastes the variety the pool allows.
// A repeat is allowed - it is a warning and a demotion, never a block - but
// only once the pair has had time to breathe.
import { resolveRowDate } from './cnDate.mjs';
import { parseMidweekSlotId, buildMidweekSlotId } from './slotId.mjs';

export const PAIR_REPEAT_WINDOW_DAYS = 180;

// Order-independent key: 甲+乙 and 乙+甲 are the same pairing. The separator is
// a NUL, which cannot occur in a name (unlike '+' or '|').
const SEP = '\u0000';
export function pairKey(a, b) {
  return [String(a ?? ''), String(b ?? '')].sort().join(SEP);
}

// pairs: [{ a, b, date }] where date is a Date.
// Returns Map<key, number[]> of pairing timestamps, ascending.
export function buildPairIndex(pairs) {
  const idx = new Map();
  for (const p of pairs ?? []) {
    if (!p?.a || !p?.b || !p.date || p.a === p.b) continue;
    const k = pairKey(p.a, p.b);
    const arr = idx.get(k) ?? [];
    arr.push(+p.date);
    idx.set(k, arr);
  }
  for (const arr of idx.values()) arr.sort((x, y) => x - y);
  return idx;
}

// The nearest time `a` and `b` were paired, in EITHER direction from `ref`
// (a pairing already booked for next month counts exactly like one last month -
// the same bidirectional rule the fairness gap uses). A pairing ON `ref` itself
// is the assignment being edited and is ignored.
// Returns null when they have never been paired inside the window.
export function recentPairing(index, a, b, ref, windowDays = PAIR_REPEAT_WINDOW_DAYS) {
  if (!index || !a || !b || a === b) return null;
  const arr = index.get(pairKey(a, b));
  if (!arr?.length) return null;
  const refMs = +ref;
  const win = windowDays * 86400000;
  let best = null;
  for (const t of arr) {
    const diff = t - refMs;
    if (diff === 0 || Math.abs(diff) > win) continue;
    if (best === null || Math.abs(diff) < Math.abs(best)) best = diff;
  }
  if (best === null) return null;
  return { days: Math.floor(Math.abs(best) / 86400000), future: best > 0, count: arr.length };
}

// All-time pairing summary for the candidate sheet. Unlike recentPairing this
// intentionally does not forget older pairings: the scheduler should be able to
// see that a pair has happened before and prefer a never-used or less-used pair.
// A pairing on the date currently being edited is excluded from the count.
export function pairingSummary(index, a, b, ref, recentWindowDays = PAIR_REPEAT_WINDOW_DAYS) {
  if (!index || !a || !b || a === b) return null;
  const arr = index.get(pairKey(a, b));
  if (!arr?.length) return null;
  const refMs = +ref;
  const deltas = arr.map(t => t - refMs).filter(diff => diff !== 0);
  if (!deltas.length) return null;
  const nearest = deltas.reduce((best, diff) => (
    best == null || Math.abs(diff) < Math.abs(best) ? diff : best
  ), null);
  const days = Math.floor(Math.abs(nearest) / 86400000);
  return {
    count: deltas.length,
    days,
    future: nearest > 0,
    recent: days <= recentWindowDays,
  };
}

// Historical pairing count for every partner of `name`, excluding a pair on
// the date currently being edited. The suggestion engine uses the minimum
// count available, which evens out partnerships instead of only avoiding the
// most recent repeat.
export function partnerPairCounts(index, name, ref) {
  const out = new Map();
  if (!index || !name) return out;
  const refMs = +ref;
  for (const [key, arr] of index) {
    const [x, y] = key.split(SEP);
    if (x !== name && y !== name) continue;
    const other = x === name ? y : x;
    const count = arr.filter(t => t !== refMs).length;
    if (other && other !== name && count) out.set(other, count);
  }
  return out;
}

// Every name paired with `name` within the window - the demotion set the
// suggestion engine applies to the counterpart slot.
export function partnersWithin(index, name, ref, windowDays = PAIR_REPEAT_WINDOW_DAYS) {
  const out = new Set();
  if (!index || !name) return out;
  const refMs = +ref;
  const win = windowDays * 86400000;
  for (const [k, arr] of index) {
    const [x, y] = k.split(SEP);
    if (x !== name && y !== name) continue;
    const other = x === name ? y : x;
    if (other === name) continue;
    if (arr.some(t => t - refMs !== 0 && Math.abs(t - refMs) <= win)) out.add(other);
  }
  return out;
}

// Client-side collection: walk mapped midweek weeks + the assignments map and
// pull out both halves of every pair-capable part that has BOTH slots filled.
// `cats` limits which part categories count (傳道示範 demos by default - the
// 研經班 主持/朗讀 pools are far smaller, so pair repeats there are unavoidable
// and warning about them would be noise). A `hideHelper` part offers only its
// primary slot, so it is never a pairing.
function pairEntries(midweekWeeks, assignments, cats = ['ministry']) {
  const allow = new Set(cats);
  const out = [];
  const ref = new Date();
  for (const w of midweekWeeks ?? []) {
    const date = resolveRowDate(w, ref);
    if (!date) continue;
    const parts = [...(w.treasures ?? []), ...(w.ministry ?? []), ...(w.living ?? []), ...(w.parts ?? [])];
    for (const part of parts) {
      if (!allow.has(part.cat)) continue;
      if (part.hideHelper) continue;
      if (!String(part.roleLabel ?? '').includes('/')) continue;
      const slotId0 = buildMidweekSlotId(w.id, part.id, 0);
      const slotId1 = buildMidweekSlotId(w.id, part.id, 1);
      const a = assignments?.[slotId0];
      const b = assignments?.[slotId1];
      if (a && b) out.push({ slotId0, slotId1, weekId: w.id, partKey: part.id, date, a, b });
    }
  }
  return out;
}

// The pairings the app is showing, as { a, b, date } - what buildPairIndex eats.
export function collectMidweekPairs(midweekWeeks, assignments, cats = ['ministry']) {
  return pairEntries(midweekWeeks, assignments, cats).map(({ a, b, date }) => ({ a, b, date }));
}

// S-38 asks for the 助手 to be the same sex as the 學生 (family members are the
// documented exception, and we hold no family data), so a mixed-gender pair is
// surfaced for the admin to confirm rather than silently accepted or blocked.
// `genderOf` is a lookup (function, Map, or plain object) returning 'M' / 'F'.
// Both genders must be KNOWN: a name that is not in the roster is not flagged.
// Returns the same entries pairEntries produces, sorted by date ascending.
export function findMixedGenderPairs(midweekWeeks, assignments, genderOf, cats = ['ministry']) {
  const gender = typeof genderOf === 'function'
    ? genderOf
    : (name) => (genderOf instanceof Map ? genderOf.get(name) : genderOf?.[name]);
  const out = [];
  for (const entry of pairEntries(midweekWeeks, assignments, cats)) {
    if (entry.a === entry.b) continue;
    const ga = gender(entry.a);
    const gb = gender(entry.b);
    if (!ga || !gb || ga === gb) continue;
    out.push(entry);
  }
  out.sort((x, y) => +x.date - +y.date);
  return out;
}

// Every filled pairing whose same two people have ALSO been paired on another
// day inside the window - the persistent ⚠ the card shows once both halves are
// filled (the candidate sheet only warns while a slot is being picked, so
// nothing flagged the pair after the first half had been changed).
// Same-date pairings are ignored (that is the booking being looked at, the same
// rule recentPairing/pairingSummary follow), and `future` says the nearest other
// pairing is still ahead. Sorted by date ascending.
// Returns [{ slotId0, slotId1, weekId, partKey, date, a, b, nearestDays, future, count }].
export function findRepeatPairs(midweekWeeks, assignments, cats = ['ministry'], windowDays = PAIR_REPEAT_WINDOW_DAYS) {
  const groups = new Map();
  for (const entry of pairEntries(midweekWeeks, assignments, cats)) {
    if (entry.a === entry.b) continue;
    const key = pairKey(entry.a, entry.b);
    const list = groups.get(key) ?? [];
    list.push(entry);
    groups.set(key, list);
  }
  const win = windowDays * 86400000;
  const out = [];
  for (const list of groups.values()) {
    for (const entry of list) {
      const others = list.filter((other) => other !== entry && +other.date !== +entry.date);
      if (!others.length) continue;
      const nearest = others.reduce((best, other) => (
        best === null || Math.abs(+other.date - +entry.date) < Math.abs(+best.date - +entry.date) ? other : best
      ), null);
      const diff = +nearest.date - +entry.date;
      if (Math.abs(diff) > win) continue;
      out.push({
        slotId0: entry.slotId0, slotId1: entry.slotId1, weekId: entry.weekId, partKey: entry.partKey,
        date: entry.date, a: entry.a, b: entry.b,
        nearestDays: Math.floor(Math.abs(diff) / 86400000), future: diff > 0, count: others.length,
      });
    }
  }
  out.sort((x, y) => +x.date - +y.date);
  return out;
}

// The name holding the OTHER half of the pair-capable part that `slotId`
// belongs to — the person a candidate for this slot would be paired with.
// Returns '' for non-pair parts, non-demo parts, or when the other half is
// still empty. slotId shape: mw{weekId}_{partKey}_{0|1}; the partKey may contain
// underscores (added parts), so it is parsed by slotId.mjs.
export function counterpartName(slotId, midweekWeeks, assignments, cats = ['ministry']) {
  const parsed = parseMidweekSlotId(slotId);
  if (!parsed || parsed.partKey === null || parsed.index === null) return '';
  const { weekId, partKey, index } = parsed;
  const w = (midweekWeeks ?? []).find(wk => String(wk.id) === String(weekId));
  if (!w) return '';
  const parts = [...(w.treasures ?? []), ...(w.ministry ?? []), ...(w.living ?? []), ...(w.parts ?? [])];
  const part = parts.find(p => p.id === partKey);
  if (!part || !cats.includes(part.cat)) return '';
  if (!String(part.roleLabel ?? '').includes('/')) return '';
  return assignments?.[buildMidweekSlotId(weekId, partKey, index === 0 ? 1 : 0)] ?? '';
}
