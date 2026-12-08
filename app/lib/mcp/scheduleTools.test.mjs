import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveWeek, resolvePart, scheduleTools } from './scheduleTools.mjs';
import { dispatch } from './dispatch.mjs';
import { calendarResponse } from '../calendarFeed.mjs';
import { makeFakeDb } from '../test-support/fake-db.mjs';

const week = { id: 42, congregationId: 1, date: '1月 2日', isoDate: '2027-01-02', parts: [
  { partKey: 't0', partNum: 4, title: '經文朗讀', cat: 'reading', roleLabel: '學生' },
  { partKey: 'm0', partNum: 5, title: '傳道示範', cat: 'ministry', roleLabel: '學生/助手' },
], assignments: [] };
test('週次解析使用台北日期、跨年和同週週末', () => {
  const now = new Date(2026, 11, 28);
  const rows = [{ date: '1/3', isoDate: '2027-01-03' }];
  for (const date of ['這週', '本週', '1/2', '1月2日', '2027-01-02']) assert.equal(resolveWeek(date, [week], rows, now).week.id, 42);
  assert.equal(resolveWeek('下週', [week], rows, now).week, undefined);
  assert.equal(resolveWeek('下下週', [week], rows, now).week, undefined);
  assert.equal(resolveWeek('1/2', [week], rows, now).weekend, rows[0]);
});
test('節目解析保持 slot ID 與角色，歧義時列出節目', () => {
  assert.equal(resolvePart(week, '主席').slotId, 'mw42_chairman');
  assert.equal(resolvePart(week, '4').slotId, 'mw42_t0_0');
  assert.equal(resolvePart(week, '示範', '助手').slotId, 'mw42_m0_1');
  assert.throws(() => resolvePart(week, '示範'), /請指定角色/);
  assert.throws(() => resolvePart(week, ''), /不明確/);
});

test('藏起助手的配對節目不再提供助手欄位', () => {
  const hidden = { ...week, parts: [{ ...week.parts[1], hideHelper: true }], assignments: [] };
  // No role needed: only the primary slot exists, so asking for 助手 must fail.
  assert.equal(resolvePart(hidden, '示範').slotId, 'mw42_m0_0');
  assert.throws(() => resolvePart(hidden, '示範', '助手'), /角色不明確/);
});

test('新增節目的 slot ID 不會被底線截斷', () => {
  const added = `x_${'b'.repeat(32)}`;
  const w = { ...week, parts: [...week.parts, { partKey: added, partNum: 9, title: '本地需要', cat: 'living', roleLabel: null }], assignments: [] };
  assert.equal(resolvePart(w, '本地需要').slotId, `mw42_${added}_0`);
  // A stale assignment written to the truncated key must not be read as this part's.
  const stale = { ...w, assignments: [{ slotId: 'mw42_x_0', name: '舊' }] };
  assert.equal(resolvePart(stale, '本地需要').slotId, `mw42_${added}_0`);
});

test('空缺清單不把藏起的助手或已刪節目算成空缺，並依 partNum 排序', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  // Insertion order deliberately disagrees with partNum, as after an import.
  const scrambled = { id: 42, congregationId: 1, date: '1月 2日', isoDate: today, parts: [
    { partKey: 'l0', partNum: 8, title: '本地需要', cat: 'living', roleLabel: null },
    { partKey: 'm0', partNum: 5, title: '傳道示範', cat: 'ministry', roleLabel: '學生/助手', hideHelper: true },
  ], assignments: [{ slotId: 'mw42_m0_0', name: '甲' }] };
  const db = { congregation: { findUnique: async () => ({ people: [], weeks: [scrambled], weekendRows: [] }) } };
  const call = async (name, args) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { db, congregationId: 1, user: { role: 'ADMIN' } }, scheduleTools)).result;

  const vacancies = (await call('list_vacancies', { weeks: 1 })).structuredContent.data.vacancies;
  // The hidden helper is not a vacancy...
  assert.ok(!vacancies.some((v) => v.includes('傳道示範')), JSON.stringify(vacancies));
  assert.ok(vacancies.some((v) => v.includes('本地需要')));

  const schedule = (await call('get_week_schedule', { date: today })).content[0].text;
  // ...and the printed order follows partNum, not row insertion order.
  assert.ok(schedule.indexOf('5 傳道示範') < schedule.indexOf('8 本地需要'), schedule);
});
test('權限過濾及呼叫時再次檢查', async () => {
  const lit = { name: 'lit', inputSchema: {}, handler: async () => ({ summary: '', data: {} }) };
  const tools = [lit, ...scheduleTools];
  const req = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
  const list = async (user) => (await dispatch(req('tools/list'), { user }, tools)).result.tools.map((t) => t.name);
  assert.deepEqual(await list({ role: 'VIEWER', canLiterature: true }), ['lit', 'get_my_permissions']);
  assert.ok(!(await list({ role: 'VIEWER', canLiterature: true })).includes('assign_midweek'));
  assert.ok((await list({ role: 'ADMIN' })).includes('assign_midweek'));
  assert.ok((await list({ role: 'ADMIN' })).includes('check_pairs'));
  assert.ok(!(await list({ role: 'VIEWER', canLiterature: true })).includes('check_pairs'));
  assert.ok((await list({ role: 'ADMIN' })).includes('get_my_permissions'));
  assert.ok(!(await list({ role: 'ADMIN' })).includes('lit'));
  assert.equal((await dispatch(req('tools/call', { name: 'assign_midweek' }), { user: { role: 'VIEWER' } }, tools)).result.isError, true);
});
test('帳戶權限摘要人人可見且說明檢視權限', async () => {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_my_permissions' } };
  const viewer = (await dispatch(request, { user: { role: 'VIEWER', displayName: '王小明' } }, scheduleTools)).result;
  assert.match(viewer.content[0].text, /僅能查看/);
  assert.equal(viewer.structuredContent.data.canEditSchedule, false);
  const admin = (await dispatch(request, { user: { role: 'ADMIN', displayName: '管理員' } }, scheduleTools)).result;
  assert.match(admin.content[0].text, /可修改/);
});
test('週次摘要標示指定日期的聚會類型', async () => {
  const mid = { ...week, id: 42, isoDate: '2027-01-02', weekdayPill: '星期六 · 19:30' };
  const end = { date: '1月 3日', isoDate: '2027-01-03' };
  const ctx = { db: { congregation: { findUnique: async () => ({ weeks: [mid], weekendRows: [end], people: [] }) } }, congregationId: 1 };
  const call = async date => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_week_schedule', arguments: { date } } }, { ...ctx, user: { role: 'ADMIN' } }, scheduleTools)).result.content[0].text;
  assert.match(await call('2027-01-02'), /^1\/2是週中聚會/);
  assert.match(await call('2027-01-03'), /^1\/3是週末聚會/);
});
test('修改週中節目欄位並驗證歧義、停會及必填', async () => {
  let written;
  const db = { congregation: { findUnique: async () => ({ weeks: [{ ...week, parts: week.parts.map(p => ({ ...p, id: p.partKey === 't0' ? 8 : 10, weekId: 42 })).concat([{ id: 9, weekId: 42, partKey: 'x', partNum: 6, title: '另一個示範', scenario: '', dur: '' }]) }], weekendRows: [], people: [] }) },
    part: { update: async args => { written = args; } } };
  const ctx = { db, congregationId: 1, user: { role: 'ADMIN' } };
  const invoke = async (args, user = ctx.user) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_midweek_part', arguments: args } }, { ...ctx, user }, scheduleTools)).result;
  assert.match((await invoke({ date: '2027-01-02', part: '4' })).content[0].text, /請提供要修改/);
  assert.match((await invoke({ date: '2027-01-02', part: '示範', title: '更新' })).content[0].text, /節目不明確/);
  const success = await invoke({ date: '2027-01-02', part: '4', title: '更新' });
  assert.equal(success.isError, undefined);
  assert.equal((await invoke({ date: '2027-01-02', part: '4', title: '更新' }, { role: 'VIEWER' })).isError, true);
  assert.equal(written.data.title, '更新');
  await invoke({ date: '2027-01-02', part: '4', dur: '15' });
  assert.equal(written.data.dur, '15 分鐘');
  db.congregation.findUnique = async () => ({ weeks: [{ ...week, type: 'suspended', isoDate: '2027-01-02', parts: week.parts.map(p => ({ ...p, id: 8, weekId: 42 })) }], weekendRows: [], people: [] });
  assert.equal((await invoke({ date: '2027-01-02', part: '4', title: '更新' })).isError, true);
});
test('修改指派使用既有寫入與變更紀錄，資格不足需強制', async () => {
  const db = makeFakeDb({ weeks: [week], people: [], congregations: [{ id: 1 }] });
  const person = { id: 1, name: '王小明', status: 'active', tags: [], gender: 'M' };
  db.congregation.findUnique = async () => ({ people: [person], weeks: [{ ...week, assignments: [] }], weekendRows: [] });
  const ctx = { db, congregationId: 1, user: { role: 'ADMIN', congregationId: 1, displayName: '管理員' } };
  const invoke = async (force) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'assign_midweek', arguments: { date: '2027-01-02', part: '4', person: '王小明', force },
  } }, ctx, scheduleTools)).result;
  assert.equal((await invoke(false)).isError, true);
  assert.equal((await invoke(true)).isError, undefined);
  assert.equal(db.__stores.assignments[0].slotId, 'mw42_t0_0');
  assert.equal(db.__stores.changeLogs[0].actorName, '管理員');
});
test('重複搭檔檢查標示前後次數，沒有重複時明確說明', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const [y, m, d] = today.split('-').map(Number);
  const iso = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const laterIso = iso(new Date(y, m - 1, d + 14));
  const pair = (slotId0, slotId1, a, b) => [{ slotId: slotId0, name: a }, { slotId: slotId1, name: b }];
  const pairWeek = (id, isoDate, assignments) => ({ id, congregationId: 1, date: isoDate, isoDate,
    parts: [{ partKey: 'm0', partNum: 5, title: '傳道示範', cat: 'ministry', roleLabel: '學生/助手' }], assignments });
  let weeks = [pairWeek(1, today, pair('mw1_m0_0', 'mw1_m0_1', '甲', '乙')),
    pairWeek(2, laterIso, pair('mw2_m0_0', 'mw2_m0_1', '甲', '乙'))];
  let people = [];
  const db = { congregation: { findUnique: async () => ({ people, weeks, weekendRows: [] }) } };
  const call = async (name, args) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: args } }, { db, congregationId: 1, user: { role: 'ADMIN' } }, scheduleTools)).result;

  const repeated = await call('check_pairs', { weeks: 8 });
  const lines = repeated.content[0].text.split('\n');
  assert.match(lines[0], /5 傳道示範：甲 \+ 乙 ⚠ 14 天後搭檔過（共 1 次）/);
  assert.match(lines[1], /5 傳道示範：甲 \+ 乙 ⚠ 14 天前搭檔過（共 1 次）/);
  assert.equal(repeated.structuredContent.data.repeats.length, 2);
  assert.equal(repeated.structuredContent.data.repeats[0].slotId0, 'mw1_m0_0');
  assert.deepEqual(repeated.structuredContent.data.mixed, []);

  // Different partners: nothing repeated, and the reader is told so.
  weeks = [pairWeek(1, today, pair('mw1_m0_0', 'mw1_m0_1', '甲', '乙')),
    pairWeek(2, laterIso, pair('mw2_m0_0', 'mw2_m0_1', '乙', '丙'))];
  const fresh = await call('check_pairs', { weeks: 8 });
  assert.equal(fresh.content[0].text, '沒有重複或男女搭配的搭檔');
  assert.deepEqual(fresh.structuredContent.data.repeats, []);
  assert.deepEqual(fresh.structuredContent.data.mixed, []);

  // S-38: a brother + sister demo is flagged for confirmation even though the
  // two have never served together before.
  people = [
    { id: 1, name: '甲', status: 'active', tags: ['傳道示範'], gender: 'M' },
    { id: 2, name: '乙', status: 'active', tags: ['傳道示範'], gender: 'F' },
  ];
  weeks = [pairWeek(1, today, pair('mw1_m0_0', 'mw1_m0_1', '甲', '乙'))];
  const mixed = await call('check_pairs', { weeks: 8 });
  assert.match(mixed.content[0].text, /5 傳道示範：甲 \+ 乙 ⚠ 男女搭配，請確認是否為家人/);
  assert.equal(mixed.structuredContent.data.mixed.length, 1);
  assert.equal(mixed.structuredContent.data.mixed[0].slotId0, 'mw1_m0_0');
  assert.deepEqual(mixed.structuredContent.data.repeats, []);
});

test('修改指派在重複搭檔時加警告，force 也一樣，新搭檔與空搭檔不加', async () => {
  const db = makeFakeDb({ weeks: [week], people: [], congregations: [{ id: 1 }] });
  const people = [
    { id: 1, name: '甲', status: 'active', tags: ['傳道示範'], gender: 'F' },
    { id: 2, name: '乙', status: 'active', tags: ['傳道示範'], gender: 'F' },
    { id: 3, name: '丙', status: 'active', tags: ['傳道示範'], gender: 'F' },
  ];
  const demoPart = { partKey: 'm0', partNum: 5, title: '傳道示範', cat: 'ministry', roleLabel: '學生/助手' };
  // The same two sisters served together 62 days before the week being edited,
  // in the opposite slot order (the pairing is order-independent).
  const earlier = { id: 43, congregationId: 1, date: '11月 1日', isoDate: '2026-11-01', parts: [demoPart],
    assignments: [{ slotId: 'mw43_m0_0', name: '乙' }, { slotId: 'mw43_m0_1', name: '甲' }] };
  const target = { ...week, assignments: [{ slotId: 'mw42_m0_0', name: '甲' }] };
  db.congregation.findUnique = async () => ({ people, weeks: [target, earlier], weekendRows: [] });
  const ctx = { db, congregationId: 1, user: { role: 'ADMIN', congregationId: 1, displayName: '管理員' } };
  const invoke = async (person, role, force) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'assign_midweek', arguments: { date: '2027-01-02', part: '示範', role, person, force },
  } }, ctx, scheduleTools)).result;

  const repeat = await invoke('乙', '助手', true);
  assert.match(repeat.content[0].text, /⚠ 與 甲 在 62 天前搭檔過（共 1 次）$/);
  assert.deepEqual(repeat.structuredContent.data.pairWarning, { with: '甲', days: 62, future: false, count: 1 });
  assert.equal(repeat.isError, undefined);

  const fresh = await invoke('丙', '助手', true);
  assert.doesNotMatch(fresh.content[0].text, /⚠/);
  assert.equal('pairWarning' in fresh.structuredContent.data, false);

  // 乙+甲 IS a repeat, but the 助手 slot is empty here, so there is no partner.
  const emptyCounterpart = await invoke('乙', '學生', true);
  assert.doesNotMatch(emptyCounterpart.content[0].text, /⚠/);
  assert.equal('pairWarning' in emptyCounterpart.structuredContent.data, false);
});

test('修改指派在男女搭配時加警告、不阻擋，同性別或空搭檔則不加', async () => {
  const db = makeFakeDb({ weeks: [week], people: [], congregations: [{ id: 1 }] });
  const people = [
    { id: 1, name: '甲', status: 'active', tags: ['傳道示範'], gender: 'F' },
    { id: 2, name: '乙', status: 'active', tags: ['傳道示範'], gender: 'M' },
    { id: 3, name: '丙', status: 'active', tags: ['傳道示範'], gender: 'F' },
  ];
  const demoPart = { partKey: 'm0', partNum: 5, title: '傳道示範', cat: 'ministry', roleLabel: '學生/助手' };
  // 甲 (sister) already holds the student slot; 乙 is a brother.
  const target = { ...week, parts: [week.parts[0], demoPart], assignments: [{ slotId: 'mw42_m0_0', name: '甲' }] };
  db.congregation.findUnique = async () => ({ people, weeks: [target], weekendRows: [] });
  const ctx = { db, congregationId: 1, user: { role: 'ADMIN', congregationId: 1, displayName: '管理員' } };
  const invoke = async (person, role) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'assign_midweek', arguments: { date: '2027-01-02', part: '示範', role, person },
  } }, ctx, scheduleTools)).result;

  // S-38: a brother assisting a sister is a warning only — it must not block a
  // write even without `force`.
  const mixed = await invoke('乙', '助手');
  assert.equal(mixed.isError, undefined);
  assert.match(mixed.content[0].text, /⚠ 與 甲 性別不同（姊妹），請確認是否為家人$/);
  assert.deepEqual(mixed.structuredContent.data.mixedGender, { with: '甲' });
  assert.equal('pairWarning' in mixed.structuredContent.data, false);

  // Same gender → silent.
  const same = await invoke('丙', '助手');
  assert.doesNotMatch(same.content[0].text, /⚠/);
  assert.equal('mixedGender' in same.structuredContent.data, false);

  // Empty counterpart → silent.
  const empty = await invoke('乙', '學生');
  assert.doesNotMatch(empty.content[0].text, /⚠/);
  assert.equal('mixedGender' in empty.structuredContent.data, false);
});

test('訂閱輸出含 VEVENT', async () => {
  const date = new Date();
  const isoDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const w = { ...week, isoDate, assignments: [{ slotId: 'mw42_t0_0', name: '王小明' }] };
  const feed = { id: 1, congregationId: 1, person: { name: '王小明', congregationId: 1 }, congregation: { code: 'x' } };
  const db = { calendarFeed: { findUnique: async () => feed, update: async () => {} },
    midweekWeek: { findMany: async () => [w] }, weekendRow: { findMany: async () => [] },
    serviceCategory: { findMany: async () => [] }, serviceAssignment: { findMany: async () => [] }, fieldServiceMeeting: { findMany: async () => [] } };
  const response = await calendarResponse(db, 'secret.ics');
  assert.match(await response.text(), /BEGIN:VEVENT/);
});

test('推薦先標示目前已排人員，並說明候選人從未擔任', async () => {
  const people = [
    { name: '目前人員', status: 'active', tags: ['經文朗讀'], gender: 'M' },
    { name: '新候選人', status: 'active', tags: ['經文朗讀'], gender: 'M' },
  ];
  const scheduled = { ...week, assignments: [{ slotId: 'mw42_t0_0', name: '目前人員' }] };
  const db = { congregation: { findUnique: async () => ({ people, weeks: [scheduled], weekendRows: [] }) } };
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'suggest_assignee', arguments: { date: '2027-01-02', part: '4' },
  } };
  const response = (await dispatch(request, { db, congregationId: 1, user: { role: 'ADMIN' } }, scheduleTools)).result;
  const lines = response.content[0].text.split('\n');
  assert.match(lines[0], /^目前人員（目前已排）/);
  assert.doesNotMatch(lines[0], /從未擔任/);
  assert.match(lines[1], /^新候選人：從未擔任/);
  assert.equal(response.structuredContent.data.candidates[0].current, true);
});

test('個人與服務工具合併安排、顯示月表及修改服務', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const month = today.slice(0, 7);
  const person = { id: 7, name: '王小明', congregationId: 1, serviceGroup: 'A' };
  const categories = [
    { id: 1, key: 'microphone', name: '麥克風服務', kind: 'slots', positions: ['左邊', '右邊'] },
    { id: 2, key: 'cleaning', name: '打掃', kind: 'groups', positions: ['小組'] },
    { id: 3, key: 'field', name: '帶頭傳道', kind: 'field', positions: [] },
  ];
  const meeting = { ...week, isoDate: today, weekdayPill: '星期三 · 19:30', assignments: [{ slotId: 'mw42_t0_0', name: person.name }] };
  const assignments = [{ categoryId: 1, date: today, position: '左邊', personId: 7, person: { name: person.name } }, { categoryId: 2, date: `${month}-01`, position: '小組', text: 'A' }];
  const field = [{ date: today, time: '09:00', place: '公園', leaderId: 7, leader: { name: person.name }, territory: '第一区' },
    { date: today, time: '10:00', place: '', leaderId: null, note: '下雨改室內' }];
  let written;
  const db = {
    congregation: { findUnique: async () => ({ people: [person], weeks: [meeting], weekendRows: [] }) },
    serviceCategory: { findMany: async () => categories },
    serviceAssignment: { findMany: async () => assignments, upsert: async args => { written = args; }, deleteMany: async args => { written = args; } },
    fieldServiceMeeting: { findMany: async () => field },
    calendarFeed: { upsert: async () => ({ token: 'token' }) },
  };
  const ctx = { db, congregationId: 1, user: { role: 'ADMIN', displayName: ' 王小明 ' }, origin: 'https://example.org' };
  const call = async (name, args = {}, context = ctx) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, context, scheduleTools)).result;
  const mine = await call('get_my_assignments');
  assert.match(mine.content[0].text, /經文朗讀/);
  assert.match(mine.content[0].text, /麥克風服務（左邊）/);
  assert.match(mine.content[0].text, /帶頭傳道 · 公園/);
  assert.match(mine.content[0].text, /https:\/\/example.org\/cal\/token/);
  assert.match((await call('get_person_assignments', { person: '王小明' })).content[0].text, /聚會後打掃/);
  const schedule = await call('get_service_schedule', { month });
  assert.match(schedule.content[0].text, /左邊 → 王小明/);
  assert.match(schedule.content[0].text, /打掃\n.*A/);
  assert.match(schedule.content[0].text, /公園｜帶領：王小明｜地區：第一区/);
  assert.match(schedule.content[0].text, /10:00｜帶領：/);
  assert.match(schedule.content[0].text, /備註：下雨改室內/);
  assert.match((await call('get_service_schedule', { month, category: 'field' })).content[0].text, /帶頭傳道/);
  await call('set_service_assignment', { category: 'microphone', date: today, position: '右邊', person: '王小明' });
  assert.equal(written.create.personId, 7);
  await call('set_service_assignment', { category: 'microphone', date: today, position: '右邊', person: '' });
  assert.equal(written.where.position, '右邊');
  assert.equal((await call('set_service_assignment', { category: 'field', date: today, position: '', person: '' })).isError, true);
  assert.match((await call('get_my_assignments', {}, { ...ctx, user: { role: 'ADMIN', displayName: '未知' } })).content[0].text, /請問您是哪一位/);
  assert.equal((await call('set_service_assignment', {}, { ...ctx, user: { role: 'VIEWER' } })).isError, true);
});

test('帶頭傳道依日期與時間新增或更新，地點可留空，重複時拒絕', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const person = { id: 7, name: '王小明', congregationId: 1 };
  const meetings = [];
  const db = {
    congregation: { findUnique: async () => ({ people: [person], weeks: [], weekendRows: [] }) },
    fieldServiceMeeting: {
      findMany: async ({ where }) => meetings
        .filter((m) => m.congregationId === where.congregationId && m.date === where.date && m.time === where.time)
        .map((m) => ({ ...m, leader: m.leaderId === person.id ? { name: person.name } : null })),
      create: async ({ data }) => {
        const row = { id: meetings.length + 1, ...data };
        meetings.push(row);
        return { ...row };
      },
      update: async ({ where: { id }, data }) => {
        const row = meetings.find((m) => m.id === id);
        Object.assign(row, data);
        return { ...row };
      },
    },
  };
  const invoke = async (args, user = { role: 'ADMIN' }) => (await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'set_field_meeting', arguments: args } }, { db, congregationId: 1, user }, scheduleTools)).result;

  const created = await invoke({ date: today, time: '09:30', leader: '王小明' });
  assert.equal(created.isError, undefined);
  assert.match(created.content[0].text, /已新增 .* 09:30 帶頭傳道安排/);
  assert.equal(meetings[0].place, '');
  assert.equal(meetings[0].leaderId, 7);

  const updated = await invoke({ date: today, time: '09:30', place: '公園', note: '下雨改室內' });
  assert.equal(updated.isError, undefined);
  assert.match(updated.content[0].text, /已更新 .* 帶頭傳道安排\n帶領：王小明\n地點：公園\n備註：下雨改室內/);
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].leaderId, 7);

  meetings.push({ id: 2, congregationId: 1, date: today, time: '09:30', place: '' });
  const ambiguous = await invoke({ date: today, time: '09:30', place: '公園' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /多筆/);

  assert.equal((await invoke({ date: '2026-02-30', time: '09:30' })).isError, true);
  assert.equal((await invoke({ date: today, time: '9:30' })).isError, true);
  assert.equal((await invoke({ date: today, time: '09:30' }, { role: 'VIEWER' })).isError, true);
});
