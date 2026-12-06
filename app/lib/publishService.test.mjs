import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPublishPlan, applyPublish } from './publish.mjs';
import { makeFakeDb } from './test-support/fake-db.mjs';

// The publish notification covers SERVICE duties too (招待 / 影音操作 / 麥克風服務 /
// 講台服務 / 聚會後打掃 / 帶頭傳道), because they are part of a person's upcoming
// schedule and the LINE 我的安排 reply already lists them. Service events are
// turned into the same { date, role } items the meeting diff uses.
//
// Deterministic clock: "today" is 2 June 2026, so every 6月 2026 date below is in
// the future and 5月 / 6月 1日 are in the past.

const NOW = new Date(2026, 5, 2);

const header = (name) => `【新屋會眾 · 聚會節目通知】\n${name}，你好！`;
const FIRST = (name, list, count) =>
  `${header(name)}\n\n以下是你目前的安排（共 ${count} 項）：\n\n${list}\n\n如有疑問請聯絡編排負責人。`;
const UPDATE = (name, body) => `${header(name)}\n\n你的安排有更新：\n${body}\n\n如有疑問請聯絡編排負責人。`;
const texts = (messages) => Object.fromEntries(messages.map((m) => [m.name, m.text]));

const 王大明 = { id: 7, congregationId: 1, name: '王大明', status: 'active', lineUserId: 'U-wang' };

// Real ServiceCategory row shape (positions drives the "（主會場）" suffix).
const categories = [
  { id: 1, congregationId: 1, key: 'attendant', name: '招待', kind: 'slots', positions: ['大門', '主會場'], sortOrder: 0 },
  { id: 2, congregationId: 1, key: 'av', name: '影音操作', kind: 'slots', positions: ['音控', '影控'], sortOrder: 1 },
];

const duty = (date, position, categoryId = 1, personId = 7) =>
  ({ id: 1, congregationId: 1, categoryId, date, position, personId });

const dutyData = (assignments, fieldMeetings = []) => ({ categories, assignments, fieldMeetings });

// A week shaped like the DB rows (see publish.test.mjs), used only to prove the
// merge with meeting items.
const week = (id, date, isoDate, parts, assignments = []) =>
  ({ id, congregationId: 1, date, isoDate, parts, assignments });
const ministryPart = () =>
  ({ partKey: 'm1', title: '初次交談', roleLabel: '學生/助手', cbsRef: '', hideHelper: false, time: '7:30', section: 'ministry' });

// ── a) Service-only person gets the full list on the first publish ────────────

test('a) 只有服務職務的人：第一次發布收到完整清單（標籤含崗位）', () => {
  const plan = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '主會場')]),
  });

  assert.deepEqual(texts(plan.messages), {
    王大明: FIRST('王大明', '▸ 6月 7日  招待（主會場）', 1),
  });
  // The merged list is what the next publish diffs against.
  assert.deepEqual(plan.nextSnapshot['王大明'], [{ date: '6月 7日', role: '招待（主會場）' }]);
});

test('a) 聚會安排與服務職務合併並依日期排序（服務在前）', () => {
  const weeks = [week(10, '6月 10日', '2026-06-10', [ministryPart()], [
    { slotId: 'mw10_m1_0', name: '王大明' },
  ])];
  const plan = buildPublishPlan({
    weeks,
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '主會場')]),
  });

  assert.equal(
    texts(plan.messages)['王大明'],
    FIRST('王大明', '▸ 6月 7日  招待（主會場）\n▸ 6月 10日  初次交談（學生）', 2),
  );
});

test('a) 帶頭傳道（fieldServiceMeeting）也列入通知', () => {
  const plan = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([], [
      { id: 1, congregationId: 1, date: '2026-06-09', time: '09:00', place: '會所', leaderId: 7, territory: '一區', note: null },
    ]),
  });

  assert.deepEqual(texts(plan.messages), {
    王大明: FIRST('王大明', '▸ 6月 9日  帶頭傳道 · 會所', 1),
  });
});

// ── b) A new service duty after a snapshot → ✚ ───────────────────────────────

test('b) 新增服務職務：收到一則 ✚（含標籤）', () => {
  const base = [duty('2026-06-07', '主會場')];
  const first = buildPublishPlan({ people: [王大明], snapshot: null, now: NOW, serviceData: dutyData(base) });
  assert.equal(first.messages.length, 1);

  const second = buildPublishPlan({
    people: [王大明],
    snapshot: first.nextSnapshot,
    now: NOW,
    serviceData: dutyData([...base, duty('2026-06-14', '大門', 1)]),
  });

  assert.deepEqual(texts(second.messages), {
    王大明: UPDATE('王大明', '\n新增：\n  ✚ 6月 14日  招待（大門）'),
  });
});

test('b) 改派崗位（同一日期、不同崗位）：✚ 新標籤 / ✖ 舊標籤', () => {
  const first = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '主會場')]),
  });
  const second = buildPublishPlan({
    people: [王大明],
    snapshot: first.nextSnapshot,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '大門')]),
  });

  assert.deepEqual(texts(second.messages), {
    王大明: UPDATE('王大明', '\n新增：\n  ✚ 6月 7日  招待（大門）\n\n取消：\n  ✖ 6月 7日  招待（主會場）'),
  });
});

// ── c) A removed service duty → ✖ ────────────────────────────────────────────

test('c) 取消服務職務：收到一則 ✖（含標籤）', () => {
  const first = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '主會場'), duty('2026-06-14', '大門')]),
  });
  const second = buildPublishPlan({
    people: [王大明],
    snapshot: first.nextSnapshot,
    now: NOW,
    serviceData: dutyData([duty('2026-06-07', '主會場')]),
  });

  assert.deepEqual(texts(second.messages), {
    王大明: UPDATE('王大明', '\n取消：\n  ✖ 6月 14日  招待（大門）'),
  });
});

// ── d) Past service dates are ignored ────────────────────────────────────────

test('d) 過去的服務職務不列入、也不寫入快照', () => {
  const plan = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-05-31', '主會場'), duty('2026-06-01', '大門')]),
  });

  assert.deepEqual(plan.messages, []);
  assert.deepEqual(plan.nextSnapshot['王大明'], []);
});

test('d) 同一人在過去與未來各有一項：只通知未來那一項', () => {
  const plan = buildPublishPlan({
    people: [王大明],
    snapshot: null,
    now: NOW,
    serviceData: dutyData([duty('2026-05-31', '主會場'), duty('2026-06-14', '主會場')]),
  });

  assert.deepEqual(texts(plan.messages), {
    王大明: FIRST('王大明', '▸ 6月 14日  招待（主會場）', 1),
  });
});

// ── e) Nothing to send ───────────────────────────────────────────────────────

test('e) 沒有任何聚會安排與服務職務：不發訊息', () => {
  const plan = buildPublishPlan({ people: [王大明], snapshot: null, now: NOW, serviceData: dutyData([]) });
  assert.deepEqual(plan.messages, []);
  assert.deepEqual(plan.nextSnapshot['王大明'], []);
});

test('e) 未提供服務資料時行為與原本完全相同（只有聚會安排）', () => {
  const weeks = [week(10, '6月 10日', '2026-06-10', [ministryPart()], [
    { slotId: 'mw10_m1_0', name: '王大明' },
  ])];
  const plan = buildPublishPlan({ weeks, people: [王大明], snapshot: null, now: NOW });

  assert.deepEqual(texts(plan.messages), {
    王大明: FIRST('王大明', '▸ 6月 10日  初次交談（學生）', 1),
  });
  assert.deepEqual(plan.nextSnapshot['王大明'], [
    { date: '6月 10日', role: '初次交談（學生）', slotId: 'mw10_m1_0' },
  ]);
});

// ── applyPublish: loads the service tables and saves the merged snapshot ─────

test('applyPublish：載入服務職務、推播並存入合併快照', async () => {
  const db = makeFakeDb({
    congregations: [{ id: 1, name: '新屋會眾', code: 'xinwu', publishedSnapshot: null }],
    people: [王大明],
    weeks: [],
    assignments: [],
    weekendRows: [],
    calendarFeeds: [{ personId: 7, congregationId: 1, token: 'tok', lastFetchedAt: new Date() }],
    serviceCategories: categories,
    serviceAssignments: [{ id: 1, congregationId: 1, categoryId: 2, date: '2026-06-12', position: '音控', personId: 7 }],
    fieldServiceMeetings: [],
  });
  const pushed = [];
  const result = await applyPublish(db, { congregationId: 1 }, {
    push: async (lineUserId, text) => { pushed.push({ lineUserId, text }); return { ok: true }; },
    now: NOW,
  });

  assert.deepEqual(result, { sent: 1, failed: 0, skipped: 0, total: 1, errors: [] });
  assert.deepEqual(pushed, [{ lineUserId: 'U-wang', text: FIRST('王大明', '▸ 6月 12日  影音操作（音控）', 1) }]);
  assert.deepEqual(db.__stores.congregations[0].publishedSnapshot['王大明'], [
    { date: '6月 12日', role: '影音操作（音控）' },
  ]);
});

test('applyPublish：下一次發布能 diff 出服務職務的取消', async () => {
  const db = makeFakeDb({
    congregations: [{ id: 1, name: '新屋會眾', code: 'xinwu', publishedSnapshot: null }],
    people: [王大明],
    weeks: [],
    assignments: [],
    weekendRows: [],
    calendarFeeds: [{ personId: 7, congregationId: 1, token: 'tok', lastFetchedAt: new Date() }],
    serviceCategories: categories,
    serviceAssignments: [{ id: 1, congregationId: 1, categoryId: 1, date: '2026-06-07', position: '主會場', personId: 7 }],
    fieldServiceMeetings: [],
  });
  const first = [];
  await applyPublish(db, { congregationId: 1 }, {
    push: async (lineUserId, text) => { first.push(text); return { ok: true }; },
    now: NOW,
  });
  assert.equal(first.length, 1);

  // The assignment is removed from the 服務 page before the next publish.
  db.__stores.serviceAssignments.length = 0;

  const second = [];
  await applyPublish(db, { congregationId: 1 }, {
    push: async (lineUserId, text) => { second.push(text); return { ok: true }; },
    now: NOW,
  });

  assert.deepEqual(second, [UPDATE('王大明', '\n取消：\n  ✖ 6月 7日  招待（主會場）')]);
});
