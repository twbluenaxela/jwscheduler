import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pairKey, buildPairIndex, recentPairing, pairingSummary, partnerPairCounts, partnersWithin,
  collectMidweekPairs, counterpartName, findRepeatPairs, findMixedGenderPairs, PAIR_REPEAT_WINDOW_DAYS,
} from './pairHistory.mjs';

const d = (y, m, day) => new Date(y, m - 1, day);
const REF = d(2026, 7, 1);

test('pairKey is order-independent', () => {
  assert.equal(pairKey('\u7532', '\u4e59'), pairKey('\u4e59', '\u7532'));
});

test('recentPairing finds a pairing inside the window, either direction', () => {
  const idx = buildPairIndex([
    { a: '\u7532', b: '\u4e59', date: d(2026, 5, 2) },   // 60 days before REF
    { a: '\u4e19', b: '\u4e01', date: d(2026, 8, 30) },  // 60 days after REF
  ]);
  assert.equal(recentPairing(idx, '\u4e59', '\u7532', REF).days, 60, 'order does not matter');
  assert.equal(recentPairing(idx, '\u7532', '\u4e59', REF).future, false);
  assert.equal(recentPairing(idx, '\u4e19', '\u4e01', REF).future, true, 'a future pairing counts too');
});

test('recentPairing ignores a pairing outside the window and on refDate itself', () => {
  const idx = buildPairIndex([
    { a: '\u7532', b: '\u4e59', date: d(2025, 1, 1) },  // way outside 180 days
    { a: '\u4e19', b: '\u4e01', date: REF },            // the assignment being edited
  ]);
  assert.equal(recentPairing(idx, '\u7532', '\u4e59', REF), null);
  assert.equal(recentPairing(idx, '\u4e19', '\u4e01', REF), null);
});

test('recentPairing window boundary is inclusive', () => {
  const inside = new Date(REF);
  inside.setDate(inside.getDate() - PAIR_REPEAT_WINDOW_DAYS);
  const outside = new Date(REF);
  outside.setDate(outside.getDate() - PAIR_REPEAT_WINDOW_DAYS - 1);
  assert.ok(recentPairing(buildPairIndex([{ a: 'x', b: 'y', date: inside }]), 'x', 'y', REF));
  assert.equal(recentPairing(buildPairIndex([{ a: 'x', b: 'y', date: outside }]), 'x', 'y', REF), null);
});

test('partnersWithin lists only partners inside the window', () => {
  const idx = buildPairIndex([
    { a: '\u7532', b: '\u4e59', date: d(2026, 5, 2) },
    { a: '\u7532', b: '\u4e19', date: d(2024, 5, 2) }, // too long ago
  ]);
  assert.deepEqual([...partnersWithin(idx, '\u7532', REF)], ['\u4e59']);
});

test('pairingSummary warns about old pairings and reports the all-time count', () => {
  const idx = buildPairIndex([
    { a: '甲', b: '乙', date: d(2024, 1, 1) },
    { a: '乙', b: '甲', date: d(2025, 1, 1) },
  ]);
  const summary = pairingSummary(idx, '甲', '乙', REF);
  assert.equal(summary.count, 2);
  assert.equal(summary.recent, false);
  assert.equal(summary.future, false);
});

test('partnerPairCounts excludes the pairing on the date being edited', () => {
  const idx = buildPairIndex([
    { a: '甲', b: '乙', date: d(2026, 5, 2) },
    { a: '甲', b: '乙', date: REF },
    { a: '甲', b: '丙', date: d(2026, 5, 9) },
  ]);
  assert.deepEqual([...partnerPairCounts(idx, '甲', REF)], [['乙', 1], ['丙', 1]]);
});

// ── collection from the app's own state ──────────────────────────────────────

const demo = (id) => ({ id, cat: 'ministry', roleLabel: '\u5b78\u751f/\u52a9\u624b', title: '\u521d\u6b21\u4ea4\u8ac7' });

test('collectMidweekPairs takes both halves of a filled demo part only', () => {
  const weeks = [{
    id: 42, date: '6\u6708 3\u65e5', treasures: [], living: [],
    ministry: [demo('m0'), demo('m1'), { id: 'm2', cat: 'ministry', roleLabel: '\u5b78\u751f', title: '\u6f14\u8b1b' }],
  }];
  const assignments = {
    'mw42_m0_0': '\u7532', 'mw42_m0_1': '\u4e59',  // full pair
    'mw42_m1_0': '\u4e19',                          // helper empty — not a pair
    'mw42_m2_0': '\u4e01',                          // single-slot talk — not a pair
  };
  const pairs = collectMidweekPairs(weeks, assignments);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].a, '\u7532');
  assert.equal(pairs[0].b, '\u4e59');
});

test('collectMidweekPairs ignores CBS pairs by default (tiny pool, repeats unavoidable)', () => {
  const weeks = [{
    id: 42, date: '6\u6708 3\u65e5', treasures: [], ministry: [],
    living: [{ id: 'cbs', cat: 'cbs', roleLabel: '\u4e3b\u6301/\u6717\u8b80', title: '\u7814\u7d93\u73ed' }],
  }];
  const assignments = { 'mw42_cbs_0': '\u7532', 'mw42_cbs_1': '\u4e59' };
  assert.equal(collectMidweekPairs(weeks, assignments).length, 0);
  assert.equal(collectMidweekPairs(weeks, assignments, ['ministry', 'cbs']).length, 1);
});

test('counterpartName returns the other half of a demo part, else empty', () => {
  const weeks = [{ id: 42, treasures: [], living: [], ministry: [demo('m0')] }];
  const assignments = { 'mw42_m0_0': '\u7532' };
  assert.equal(counterpartName('mw42_m0_1', weeks, assignments), '\u7532');
  assert.equal(counterpartName('mw42_m0_0', weeks, assignments), '', 'helper slot is empty');
  assert.equal(counterpartName('mw42_chairman', weeks, assignments), '');
});

// ── Added parts (`x_<hex>` partKeys contain underscores) ─────────────────────
const ADDED = 'x_0123456789abcdef0123456789abcdef';

test('counterpartName finds the other half of an added pair part', () => {
  const weeks = [{
    id: 37, date: '6月 3日',
    living: [{ id: ADDED, title: '年度服務報告', cat: 'ministry', roleLabel: '學生/助手' }],
  }];
  const assignments = { [`mw37_${ADDED}_0`]: '甲', [`mw37_${ADDED}_1`]: '乙' };
  assert.equal(counterpartName(`mw37_${ADDED}_0`, weeks, assignments), '乙');
  assert.equal(counterpartName(`mw37_${ADDED}_1`, weeks, assignments), '甲');
  assert.equal(counterpartName(`mw37_${ADDED}_0`, weeks, {}), '');
});

test('collectMidweekPairs pairs an added demo part', () => {
  const weeks = [{
    id: 37, date: '6月 3日',
    living: [{ id: ADDED, title: '年度服務報告', cat: 'ministry', roleLabel: '學生/助手' }],
  }];
  const assignments = { [`mw37_${ADDED}_0`]: '甲', [`mw37_${ADDED}_1`]: '乙' };
  const pairs = collectMidweekPairs(weeks, assignments);
  assert.equal(pairs.length, 1);
  assert.equal(pairKey(pairs[0].a, pairs[0].b), pairKey('甲', '乙'));
});

test('counterpartName ignores a non-pair added part', () => {
  const weeks = [{ id: 37, date: '6月 3日', living: [{ id: ADDED, title: '報告', cat: 'living', roleLabel: '' }] }];
  assert.equal(counterpartName(`mw37_${ADDED}_0`, weeks, {}), '');
});

// ── repeat pairings across the schedule ──────────────────────────────────────

const weekOf = (id, isoDate, part = demo('m0')) => ({ id, isoDate, treasures: [], living: [], ministry: [part] });

test('findRepeatPairs flags a repeat inside the window, earliest first, and says which way', () => {
  const weeks = [weekOf(1, '2026-07-01'), weekOf(2, '2026-07-15')];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw2_m0_0: '甲', mw2_m0_1: '乙' };
  const repeats = findRepeatPairs(weeks, assignments);
  assert.equal(repeats.length, 2);
  assert.equal(repeats[0].weekId, 1);
  assert.equal(repeats[0].slotId0, 'mw1_m0_0');
  assert.equal(repeats[0].slotId1, 'mw1_m0_1');
  assert.equal(repeats[0].partKey, 'm0');
  assert.equal(repeats[0].nearestDays, 14);
  assert.equal(repeats[0].count, 1);
  assert.equal(repeats[0].future, true, 'the nearest other pairing is still ahead');
  assert.equal(repeats[1].weekId, 2);
  assert.equal(repeats[1].future, false, 'and it lies in the past from the later booking');
});

test('findRepeatPairs ignores a repeat just outside the window', () => {
  // 2025-01-01 + 181 days = 2025-07-01, one day past PAIR_REPEAT_WINDOW_DAYS.
  const weeks = [weekOf(1, '2025-01-01'), weekOf(2, '2025-07-01')];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw2_m0_0: '甲', mw2_m0_1: '乙' };
  assert.deepEqual(findRepeatPairs(weeks, assignments), []);
  assert.equal(findRepeatPairs(weeks, assignments, ['ministry'], PAIR_REPEAT_WINDOW_DAYS + 1).length, 2);
});

test('findRepeatPairs does not care which half holds which name', () => {
  const weeks = [weekOf(1, '2026-07-01'), weekOf(2, '2026-07-08')];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw2_m0_0: '乙', mw2_m0_1: '甲' };
  assert.equal(findRepeatPairs(weeks, assignments).length, 2);
});

test('findRepeatPairs ignores a same-date pairing and counts only other pairings', () => {
  const weeks = [weekOf(1, '2026-07-01'), { ...weekOf(1, '2026-07-01'), ministry: [demo('m1')] }];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw1_m1_0: '甲', mw1_m1_1: '乙' };
  assert.deepEqual(findRepeatPairs(weeks, assignments), []);
});

test('findRepeatPairs ignores a part whose helper is hidden', () => {
  const hidden = { id: 'm0', cat: 'ministry', roleLabel: '學生/助手', title: '初次交談', hideHelper: true };
  const weeks = [weekOf(1, '2026-07-01', hidden), weekOf(2, '2026-07-08', hidden)];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw2_m0_0: '甲', mw2_m0_1: '乙' };
  assert.deepEqual(findRepeatPairs(weeks, assignments), []);
});

test('findRepeatPairs ignores non-ministry parts unless asked for them', () => {
  const cbs = { id: 'cbs', cat: 'cbs', roleLabel: '主持/朗讀', title: '研經班' };
  const weeks = [weekOf(1, '2026-07-01', cbs), weekOf(2, '2026-07-08', cbs)];
  const assignments = { mw1_cbs_0: '甲', mw1_cbs_1: '乙', mw2_cbs_0: '甲', mw2_cbs_1: '乙' };
  assert.deepEqual(findRepeatPairs(weeks, assignments), []);
  assert.equal(findRepeatPairs(weeks, assignments, ['ministry', 'cbs']).length, 2);
});

test('findRepeatPairs ignores single-slot ministry parts', () => {
  const talk = { id: 'm0', cat: 'ministry', roleLabel: '學生', title: '演講' };
  const weeks = [weekOf(1, '2026-07-01', talk), weekOf(2, '2026-07-08', talk)];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙', mw2_m0_0: '甲', mw2_m0_1: '乙' };
  assert.deepEqual(findRepeatPairs(weeks, assignments), []);
});

// ── mixed-gender pairs (S-38: the 助手 should be the 學生's gender) ───────────
const genderOf = {
  甲: 'F', 乙: 'F', 丙: 'M',
  丁: 'F', // a sister paired with a brother
};

test('findMixedGenderPairs flags a pair whose genders differ', () => {
  const weeks = [weekOf(1, '2026-07-01')];
  const assignments = { mw1_m0_0: '丙', mw1_m0_1: '丁' };
  const mixed = findMixedGenderPairs(weeks, assignments, genderOf);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].slotId0, 'mw1_m0_0');
  assert.equal(mixed[0].slotId1, 'mw1_m0_1');
  assert.equal(mixed[0].weekId, 1);
  assert.equal(mixed[0].partKey, 'm0');
  assert.equal(mixed[0].a, '丙');
  assert.equal(mixed[0].b, '丁');
});

test('findMixedGenderPairs ignores a same-gender pair', () => {
  const weeks = [weekOf(1, '2026-07-01')];
  const assignments = { mw1_m0_0: '甲', mw1_m0_1: '乙' };
  assert.deepEqual(findMixedGenderPairs(weeks, assignments, genderOf), []);
});

test('findMixedGenderPairs does not flag a pair with an unknown gender', () => {
  const weeks = [weekOf(1, '2026-07-01')];
  // 戊 is not in the roster (the engine may fall back to anyone rather than
  // leave a slot blank) — an unknown gender is not evidence of a mixed pair.
  const assignments = { mw1_m0_0: '丙', mw1_m0_1: '戊' };
  assert.deepEqual(findMixedGenderPairs(weeks, assignments, genderOf), []);
});

test('findMixedGenderPairs ignores a hidden helper and non-ministry parts', () => {
  const hidden = { ...demo('m0'), hideHelper: true };
  const hiddenWeeks = [weekOf(1, '2026-07-01', hidden)];
  assert.deepEqual(
    findMixedGenderPairs(hiddenWeeks, { mw1_m0_0: '丙', mw1_m0_1: '丁' }, genderOf),
    [],
  );
  const cbs = { id: 'cbs', cat: 'cbs', roleLabel: '主持/朗讀', title: '研經班' };
  const cbsWeeks = [weekOf(1, '2026-07-01', cbs)];
  assert.deepEqual(
    findMixedGenderPairs(cbsWeeks, { mw1_cbs_0: '丙', mw1_cbs_1: '丁' }, genderOf),
    [],
  );
});

test('findMixedGenderPairs accepts a function lookup and a Map', () => {
  const weeks = [weekOf(1, '2026-07-01')];
  const assignments = { mw1_m0_0: '丙', mw1_m0_1: '丁' };
  assert.equal(findMixedGenderPairs(weeks, assignments, (name) => genderOf[name]).length, 1);
  assert.equal(findMixedGenderPairs(weeks, assignments, new Map(Object.entries(genderOf))).length, 1);
});
