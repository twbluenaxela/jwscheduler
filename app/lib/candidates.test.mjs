import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCandidates } from './candidates.mjs';
import { suggestMidweekWeek } from './suggest.js';
import { buildPastHistory } from './pastHistory.mjs';

// The picker and the star-suggest engine are two entry points to ONE decision.
// These tests pin them to the same answer; they diverged once already.
const REF = new Date(2026, 6, 1); // the slot being filled: 7/1/2026
const brother = (name, quals) => ({ name, g: 'M', quals, status: 'active' });

test('picker ranks 經文朗讀 on the whole 朗讀 family, exactly as the engine does', () => {
  // 甲 read at 研經班 42 days before the slot but has never done 經文朗讀;
  // 乙 last read (經文朗讀) 150 days ago. Per-cat recency would call 甲
  // "從未擔任此項" and rank him first — the family rule must rank 乙 first.
  const weeks = [
    { id: 9,  date: '5月 20日', treasures: [], ministry: [],
      living: [{ id: 'c0', cat: 'cbs', roleLabel: '主持/朗讀' }] },
    { id: 10, date: '2月 1日', ministry: [], living: [],
      treasures: [{ id: 't2', cat: 'reading', roleLabel: '學生' }] },
    { id: 11, date: '7月 1日', ministry: [], living: [],
      treasures: [{ id: 't2', cat: 'reading', roleLabel: '學生' }] },
  ];
  const assignments = { 'mw9_c0_1': '甲', 'mw10_t2_0': '乙' };
  const people = [brother('甲', ['經文朗讀', '研經班朗讀']), brother('乙', ['經文朗讀'])];

  const hist = buildPastHistory(weeks, assignments, [], REF);
  const ranked = buildCandidates(people, 'reading', false, 2, hist);
  assert.equal(ranked[0].n, '乙', '甲 read at 研經班 six weeks ago — he is not the freshest');
  assert.ok(ranked.find(c => c.n === '甲').viaFamily, '甲 must be flagged as having read recently');

  // …and the engine agrees on the same data.
  const engineHistory = [
    { name: '甲', cat: 'cbsread', date: '5月 20日' },
    { name: '乙', cat: 'reading', date: '2月 1日' },
  ];
  const res = suggestMidweekWeek(people, weeks[2], {}, engineHistory, REF);
  assert.equal(res['mw11_t2_0'], '乙', 'engine and picker must not disagree');
});

test('picker still labels a genuinely fresh candidate as the recommendation', () => {
  const people = [brother('甲', ['經文朗讀']), brother('乙', ['經文朗讀'])];
  const weeks = [{ id: 10, date: '6月 24日', ministry: [], living: [],
    treasures: [{ id: 't2', cat: 'reading', roleLabel: '學生' }] }];
  const hist = buildPastHistory(weeks, { 'mw10_t2_0': '甲' }, [], REF);
  const ranked = buildCandidates(people, 'reading', false, 2, hist);
  assert.equal(ranked[0].n, '乙');
  assert.equal(ranked[0].viaFamily, null, 'no family turn to report');
});

test('a cat in no family is unaffected by the family lookup', () => {
  const people = [brother('甲', ['傳道與生活主席']), brother('乙', ['傳道與生活主席'])];
  const weeks = [{ id: 10, date: '6月 24日', treasures: [], ministry: [], living: [] }];
  const hist = buildPastHistory(weeks, { 'mw10_chairman': '甲' }, [], REF);
  const ranked = buildCandidates(people, 'chairman', false, 2, hist);
  assert.equal(ranked[0].n, '乙');
  assert.equal(ranked.find(c => c.n === '甲').viaFamily, null);
});

test('picker strongly demotes a person still inside their preferred assignment interval', () => {
  const people = [
    { ...brother('甲', ['傳道與生活主席']), assignmentIntervalMonths: 5, assignmentNote: '五個月一次' },
    brother('乙', ['傳道與生活主席']),
  ];
  const weeks = [
    { id: 10, date: '4月 1日', treasures: [], ministry: [], living: [] },
    { id: 11, date: '6月 1日', treasures: [], ministry: [], living: [] },
  ];
  const assignments = {
    'mw10_openPrayer': '甲', // any assignment 91 days ago: still inside 5 months
    'mw11_chairman': '乙',  // chaired 30 days ago, but has no special interval
  };
  const hist = buildPastHistory(weeks, assignments, [], REF);
  const ranked = buildCandidates(people, 'chairman', false, 2, hist);
  assert.equal(ranked[0].n, '乙');
  assert.equal(ranked[1].interval.months, 5);
  assert.equal(ranked[1].note, '五個月一次');
});

test('the 先驅 nudge is the same in the picker as in the engine', () => {
  // Same tie as suggest.test.mjs: both entry points must prefer the 先驅.
  const week = { id: 1, treasures: [{ id: 't0', cat: 'treasures', roleLabel: '學生' }], ministry: [], living: [] };
  const people = [
    brother('甲', ['寶藏演講']),
    { ...brother('乙', ['寶藏演講']), appt: '先驅' },
  ];
  const weeks = [
    { id: 9, date: '5月 6日', ministry: [], living: [], treasures: [{ id: 't0', cat: 'treasures', roleLabel: '學生' }] },
    { id: 8, date: '5月 6日', ministry: [], living: [], treasures: [{ id: 't1', cat: 'treasures', roleLabel: '學生' }] },
  ];
  const assignments = { 'mw9_t0_0': '甲', 'mw8_t1_0': '乙' };

  const hist = buildPastHistory(weeks, assignments, [], REF);
  assert.equal(buildCandidates(people, 'treasures', false, 2, hist)[0].n, '乙');

  const engineHistory = [
    { name: '甲', cat: 'treasures', date: '5月 6日' },
    { name: '乙', cat: 'treasures', date: '5月 6日' },
  ];
  assert.equal(suggestMidweekWeek(people, week, {}, engineHistory, REF)['mw1_t0_0'], '乙');
});

test('an assignment 10 days away is neither crowded nor recent in either entry point', () => {
  // The shared CROWD_WINDOW_DAYS (7) — not a literal 14 — decides both. A person
  // who served 10 days from the slot is not "recent" to the picker, not "busy
  // nearby" to the picker, and not crowded to the engine.
  const people = [brother('甲', ['傳道與生活主席']), brother('乙', ['傳道與生活主席'])];

  // 1) The picker: 甲 chaired 10 days after the slot. recent/soon are per-cat,
  //    so this is exactly the check that used to fire at < 14 and demote him.
  const weeks = [
    { id: 10, date: '7月 11日', treasures: [], ministry: [], living: [] }, // 10 days after REF
    { id: 11, date: '7月 1日', treasures: [], ministry: [], living: [] },  // the slot being filled
  ];
  const hist = buildPastHistory(weeks, { 'mw10_chairman': '甲' }, [], REF);
  const jia = buildCandidates(people, 'chairman', false, 2, hist).find(c => c.n === '甲');
  assert.equal(jia.soon, false, '10 days away is outside the shared crowd window');
  assert.equal(jia.recent, false);
  assert.equal(jia.busyNearby, false);

  // 2) The engine, on the same evidence: 甲 never chaired but has a prayer part
  //    10 days out. Crowding is any-category there, and only a ±7 window may
  //    demote him — 乙 chaired 50 days ago, so 甲 keeps the longer gap.
  const engineHistory = [
    { name: '甲', cat: 'prayer', isoDate: '2026-07-11' },
    { name: '乙', cat: 'chairman', isoDate: '2026-05-12' },
  ];
  assert.equal(
    suggestMidweekWeek(people, weeks[1], {}, engineHistory, REF)['mw11_chairman'],
    '甲',
    'the engine and the picker agree that 10 days away is not crowded',
  );
});

test('picker filters strictly to status === active', () => {
  const people = [
    brother('啟用甲', ['傳道與生活主席']),
    { name: '停用乙', g: 'M', quals: ['傳道與生活主席'], status: 'inactive' },
    { name: '待審丙', g: 'M', quals: ['傳道與生活主席'], status: 'pending' },
  ];
  const ranked = buildCandidates(people, 'chairman', false, 2, {});
  assert.deepEqual(ranked.map(c => c.n), ['啟用甲']);
});

test('picker applies heatmap-aligned calendar-month demotion', () => {
  const refJuly1 = new Date(2026, 6, 1);
  const sister = (name, quals) => ({ name, g: 'F', quals, status: 'active' });
  const people = [sister('甲', ['傳道示範']), sister('乙', ['傳道示範'])];
  const weeks = [
    { id: 1, date: '7月 30日', isoDate: '2026-07-30', treasures: [], living: [],
      ministry: [{ id: 'm0', cat: 'ministry', roleLabel: '學生/助手' }] },
    { id: 2, date: '6月 10日', isoDate: '2026-06-10', treasures: [], living: [],
      ministry: [{ id: 'm0', cat: 'ministry', roleLabel: '學生/助手' }] },
  ];
  const hist = buildPastHistory(weeks, { 'mw1_m0_0': '甲', 'mw2_m0_0': '乙' }, [], refJuly1);
  const ranked = buildCandidates(people, 'ministry', false, 2, hist);
  assert.equal(ranked[0].n, '乙', 'avoid creating a July calendar-month flag for 甲');
  assert.equal(ranked.find(c => c.n === '甲').sameMonthRepeat, true);
  assert.equal(ranked.find(c => c.n === '乙').sameMonthRepeat, false);
});

test('picker sorts all-interval-violating pool by lowest violation ratio', () => {
  const people = [
    { ...brother('甲', ['傳道與生活主席']), assignmentIntervalMonths: 5 },
    { ...brother('乙', ['傳道與生活主席']), assignmentIntervalMonths: 1 },
  ];
  const weeks = [
    { id: 1, isoDate: '2026-02-16', date: '2月 16日', treasures: [], ministry: [], living: [] }, // 135d before 7/1
    { id: 2, isoDate: '2026-06-21', date: '6月 21日', treasures: [], ministry: [], living: [] }, // 10d before 7/1
  ];
  const hist = buildPastHistory(weeks, { 'mw1_chairman': '甲', 'mw2_chairman': '乙' }, [], REF);
  const ranked = buildCandidates(people, 'chairman', false, 2, hist);
  assert.equal(ranked[0].n, '甲', '甲 ratio 15/150=0.10 beats 乙 ratio 20/30=0.67');
});

test('picker applies bounded 180-day load weighting on similarly rested candidates', () => {
  const people = [brother('重負甲', ['傳道與生活主席']), brother('輕負乙', ['傳道與生活主席'])];
  const weeks = [
    { id: 1, isoDate: '2026-03-23', date: '3月 23日', treasures: [], ministry: [], living: [] }, // 100d before 7/1
    { id: 2, isoDate: '2026-02-10', date: '2月 10日', treasures: [], ministry: [], living: [] },
    { id: 3, isoDate: '2026-01-20', date: '1月 20日', treasures: [], ministry: [], living: [] },
    { id: 4, isoDate: '2026-01-10', date: '1月 10日', treasures: [], ministry: [], living: [] },
  ];
  const assignments = {
    'mw1_chairman': '重負甲',
    'mw1_openPrayer': '輕負乙',
    'mw2_chairman': '重負甲',
    'mw3_chairman': '重負甲',
    'mw4_chairman': '重負甲',
  };
  const hist = buildPastHistory(weeks, assignments, [], REF);
  const ranked = buildCandidates(people, 'chairman', false, 2, hist);
  assert.equal(ranked[0].n, '輕負乙', 'lighter 180-day load wins over heavier-load rival');
});
