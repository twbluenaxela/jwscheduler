import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPastHistory, slotRefDate } from './pastHistory.mjs';

// Scenario: today = 6/2, assigning for 7/1 slot (refDate = 7/1)
const REF = new Date(2026, 6, 1);   // 2026-07-01 — the slot being assigned
const TODAY = new Date(2026, 5, 2); // 2026-06-02 — actual today (unused by buildPastHistory)

const WEEK_JUNE3  = { id: 1, date: '6月 3日', parts: [] };  // 2026-06-03 — before 7/1 ✓
const WEEK_JULY1  = { id: 2, date: '7月 1日', parts: [] };  // 2026-07-01 — same as ref ✓
const WEEK_JULY8  = { id: 3, date: '7月 8日', parts: [] };  // 2026-07-08 — after ref ✗

test('6/3 assignment counts when assigning for 7/1 (ref date = 7/1)', () => {
  const assignments = { 'mw1_chairman': '于樂洋' };
  const hist = buildPastHistory([WEEK_JUNE3], assignments, [], REF);
  assert.ok(hist['于樂洋'], '6/3 is before 7/1 and should be counted');
  assert.equal(hist['于樂洋']['傳道與生活主席'].halfYearCount, 1);
});

test('daysSince is measured from refDate, never negative (6/3 → 7/1 = 28 days)', () => {
  const assignments = { 'mw1_chairman': '于樂洋' };
  const hist = buildPastHistory([WEEK_JUNE3], assignments, [], REF);
  assert.equal(hist['于樂洋']['傳道與生活主席'].daysSince, 28);
});

test('an earlier prayer assignment still counts when assigning a later slot', () => {
  // 林俊吉 did 禱告 on 6/3; assigning a 6/24-ish slot (ref 7/1) → counts, daysSince = 28.
  const assignments = { 'mw1_openPrayer': '林俊吉' };
  const hist = buildPastHistory([WEEK_JUNE3], assignments, [], REF);
  assert.equal(hist['林俊吉']['禱告'].daysSince, 28);
});

test('same-date assignment is excluded (the meeting being planned, not history)', () => {
  // Regression: a 禱告 person already in the 6/24 slot must NOT show "0 天前剛擔任"
  // when you open that same 6/24 禱告 slot.
  const assignments = { 'mw2_chairman': '于樂洋' };
  const hist = buildPastHistory([WEEK_JULY1], assignments, [], REF);
  assert.equal(hist['于樂洋'], undefined, 'assignment on the slot date must not count');
});

test('assignment after ref date is tracked as upcoming, not past', () => {
  const assignments = { 'mw3_chairman': '于樂洋' };
  const hist = buildPastHistory([WEEK_JULY8], assignments, [], REF);
  const entry = hist['于樂洋']['傳道與生活主席'];
  assert.equal(entry.daysSince, null, 'no past history');
  assert.equal(entry.halfYearCount, 0, 'future must not inflate the past load count');
  assert.deepEqual(entry.nextDate, new Date(2026, 6, 8));
  assert.equal(entry.daysUntil, 7, '7/8 is 7 days after the 7/1 slot');
  assert.equal(entry.upcomingCount, 1);
});

test('past assignment leaves upcoming fields empty', () => {
  const assignments = { 'mw1_chairman': '于樂洋' };
  const hist = buildPastHistory([WEEK_JUNE3], assignments, [], REF);
  const entry = hist['于樂洋']['傳道與生活主席'];
  assert.equal(entry.daysSince, 28);
  assert.equal(entry.nextDate, null);
  assert.equal(entry.daysUntil, null);
  assert.equal(entry.upcomingCount, 0);
});

test('openPrayer and closePrayer both map to 禱告 tag', () => {
  const assignments = {
    'mw1_openPrayer': '林俊吉',
    'mw1_closePrayer': '林俊吉',
  };
  const hist = buildPastHistory([WEEK_JUNE3], assignments, [], REF);
  assert.equal(hist['林俊吉']['禱告'].halfYearCount, 2);
});

test('halfYearCount window is 180 days before refDate', () => {
  const oldWeek = { id: 4, date: '12月 20日', parts: [] }; // 2025-12-20 — >180 days before 7/1/2026
  const assignments = {
    'mw1_chairman': '于樂洋',  // 2026-06-03 — within 180 days of 7/1 ✓
    'mw4_chairman': '于樂洋',  // 2025-12-20 — outside 180 days of 7/1 ✗
  };
  const hist = buildPastHistory([WEEK_JUNE3, oldWeek], assignments, [], REF);
  assert.equal(hist['于樂洋']['傳道與生活主席'].halfYearCount, 1);
  assert.deepEqual(hist['于樂洋']['傳道與生活主席'].lastDate, new Date(2026, 5, 3));
});

test('lastDate is always the most recent assignment before refDate', () => {
  const weekMay = { id: 5, date: '5月 6日', parts: [] }; // 2026-05-06
  const assignments = {
    'mw1_chairman': '于樂洋',  // 2026-06-03
    'mw5_chairman': '于樂洋',  // 2026-05-06
  };
  const hist = buildPastHistory([WEEK_JUNE3, weekMay], assignments, [], REF);
  assert.deepEqual(hist['于樂洋']['傳道與生活主席'].lastDate, new Date(2026, 5, 3));
});

test('past weekend speaker assignment counted', () => {
  const rows = [{ _id: 1, date: '5/10', speaker: '王弟兄', chair: '', wt: '', read: '' }];
  const hist = buildPastHistory([], {}, rows, REF);
  assert.equal(hist['王弟兄']['公眾演講'].halfYearCount, 1);
  assert.deepEqual(hist['王弟兄']['公眾演講'].lastDate, new Date(2026, 4, 10));
});

test('future weekend row (after refDate) counts as upcoming', () => {
  const rows = [{ _id: 2, date: '8/1', speaker: '王弟兄', chair: '', wt: '', read: '' }];
  const hist = buildPastHistory([], {}, rows, REF);
  const entry = hist['王弟兄']['公眾演講'];
  assert.equal(entry.daysSince, null);
  assert.equal(entry.daysUntil, 31, '8/1 is 31 days after the 7/1 slot');
  assert.equal(entry.upcomingCount, 1);
});

test('empty name fields are skipped', () => {
  const rows = [{ _id: 3, date: '5/10', speaker: '', chair: null, wt: undefined, read: '陳姊妹' }];
  const hist = buildPastHistory([], {}, rows, REF);
  assert.equal(Object.keys(hist).length, 1);
  assert.ok(hist['陳姊妹']);
});

test('weekend host service contributes to the all-role assignment history', () => {
  const rows = [{ _id: 4, date: '5/10', speaker: '', chair: '', wt: '', read: '', host: '招待甲' }];
  const hist = buildPastHistory([], {}, rows, REF);
  assert.equal(hist['招待甲'].__all__.daysSince, 52);
});

test('midweek part assignment uses part cat tag (flat parts array)', () => {
  const week = { id: 6, date: '6月 3日', parts: [{ id: 't0', cat: 'treasures' }] };
  const assignments = { 'mw6_t0_0': '楊家松' };
  const hist = buildPastHistory([week], assignments, [], REF);
  assert.equal(hist['楊家松']['寶藏演講'].halfYearCount, 1);
});

test('midweek part assignment resolves parts from section arrays (DB-mapped shape)', () => {
  // This mirrors mapWeek() output: no flat `parts`, parts live under section arrays.
  const week = {
    id: 7,
    date: '6月 3日',
    treasures: [{ id: 't0', cat: 'treasures' }, { id: 'g0', cat: 'gems' }],
    ministry:  [{ id: 'm0', cat: 'ministry', roleLabel: '學生/助手' }],
    living:    [{ id: 'cbs', cat: 'cbs' }],
  };
  const assignments = {
    'mw7_t0_0': '于樂洋',   // 寶藏演講
    'mw7_g0_0': '楊家松',   // 經文寶石
    'mw7_m0_0': '陳弟兄',   // 傳道示範
  };
  const hist = buildPastHistory([week], assignments, [], REF);
  assert.equal(hist['于樂洋']['寶藏演講'].halfYearCount, 1, '寶藏演講 should be recorded');
  assert.equal(hist['楊家松']['經文寶石'].halfYearCount, 1);
  assert.equal(hist['陳弟兄']['傳道示範'].halfYearCount, 1);
});

test('returns empty object when no data', () => {
  const hist = buildPastHistory([], {}, [], REF);
  assert.deepEqual(hist, {});
});

// slotRefDate tests
test('slotRefDate returns the meeting date for a midweek slot', () => {
  const weeks = [{ id: 7, date: '7月 1日', parts: [] }];
  const d = slotRefDate('mw7_chairman', weeks, []);
  assert.deepEqual(d, new Date(new Date().getFullYear() === 2026 ? 2026 : new Date().getFullYear(), 6, 1));
});

test('slotRefDate falls back to today (midnight) for unknown slot', () => {
  const d = slotRefDate('mw999_chairman', [], []);
  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  assert.equal(d.toDateString(), todayMidnight.toDateString());
});

// ── Added parts (`x_<hex>` partKeys contain an underscore) ───────────────────
// Regression: `slotId.split('_')` read only 'x' as the partKey, so an
// assignment to a user-added part never entered the fairness history.
test('an added part assignment counts under its own cat', () => {
  const key = 'x_0123456789abcdef0123456789abcdef';
  const week = {
    id: 10, date: '6月 3日', parts: [],
    living: [{ id: key, partNum: 4, title: '年度服務報告', cat: 'living', roleLabel: '' }],
  };
  const assignments = { [`mw10_${key}_0`]: '于樂洋' };
  const hist = buildPastHistory([week], assignments, [], REF);
  assert.equal(hist['于樂洋']['生活演講'].halfYearCount, 1);
  assert.equal(hist['于樂洋']['生活演講'].daysSince, 28);
});

test('an added cbs part keeps its 主持/朗讀 split in the history', () => {
  const key = 'x_fedcba9876543210fedcba9876543210';
  const week = {
    id: 11, date: '6月 3日', parts: [],
    living: [{ id: key, partNum: 5, title: '會眾研經班', cat: 'cbs', roleLabel: '主持/朗讀' }],
  };
  const hist = buildPastHistory(
    [week],
    { [`mw11_${key}_0`]: '甲', [`mw11_${key}_1`]: '乙' },
    [],
    REF,
  );
  assert.equal(hist['甲']['研經班主持'].halfYearCount, 1);
  assert.equal(hist['乙']['研經班朗讀'].halfYearCount, 1);
});

test('slotRefDate resolves an added part slot to the week date', () => {
  const key = 'x_0123456789abcdef0123456789abcdef';
  const week = { id: 10, date: '6月 3日', parts: [] };
  assert.deepEqual(slotRefDate(`mw10_${key}_0`, [week], []), new Date(2026, 5, 3));
});

test('excludes suspended/assembly midweek weeks and event/suspended weekend rows', () => {
  const weeks = [
    { id: 20, date: '6月 10日', type: 'suspended', parts: [] },
    { id: 21, date: '6月 17日', type: 'assembly', parts: [] },
    { id: 22, date: '6月 24日', type: 'normal', parts: [] },
  ];
  const weekendRows = [
    { _id: 1, date: '6/14', type: 'event', speaker: '甲' },
    { _id: 2, date: '6/21', type: 'suspended', speaker: '乙' },
    { _id: 3, date: '6/28', type: 'normal', speaker: '丙' },
  ];
  const hist = buildPastHistory(
    weeks,
    { 'mw20_chairman': '甲', 'mw21_chairman': '乙', 'mw22_chairman': '丙' },
    weekendRows,
    REF,
  );
  assert.equal(hist['甲'], undefined);
  assert.equal(hist['乙'], undefined);
  assert.equal(hist['丙']['傳道與生活主席'].halfYearCount, 1);
  assert.equal(hist['丙']['公眾演講'].halfYearCount, 1);
});

test('tracks sameMonthCount in the same calendar month as refDate', () => {
  const refJuly15 = new Date(2026, 6, 15);
  const weeks = [
    { id: 30, isoDate: '2026-07-01', date: '7月 1日', parts: [] },  // same month, past
    { id: 31, isoDate: '2026-07-15', date: '7月 15日', parts: [] }, // refDate itself — excluded
    { id: 32, isoDate: '2026-07-29', date: '7月 29日', parts: [] }, // same month, future
    { id: 33, isoDate: '2026-06-24', date: '6月 24日', parts: [] }, // previous month
  ];
  const hist = buildPastHistory(
    weeks,
    {
      'mw30_chairman': '甲',
      'mw31_chairman': '甲',
      'mw32_chairman': '甲',
      'mw33_chairman': '乙',
    },
    [],
    refJuly15,
  );
  assert.equal(hist['甲']['傳道與生活主席'].sameMonthCount, 2);
  assert.equal(hist['乙']['傳道與生活主席'].sameMonthCount, 0);
});
