import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeDb } from './test-support/fake-db.mjs';
import { reconcileImportedWeek, applyImport, orphanAssignments, isAddedPartKey, summarizeImportResults } from './midweekImport.mjs';

const X1 = 'x_0123456789abcdef0123456789abcdef';

const part = (id, partKey, partNum, section, title, extra = {}) => ({
  id, partKey, partNum, section, title, scenario: '', dur: '5 分鐘', cat: section,
  roleLabel: null, time: '8:00', cbsRef: null, hideHelper: false, ...extra,
});
const incoming = (list) => list.map((p) => ({ ...p }));

function existingWeek() {
  return {
    id: 7,
    congregationId: 1,
    date: '12月 10日',
    isoDate: '2026-12-10',
    weekStart: '12月 7日',
    weekStartIso: '2026-12-07',
    parts: [
      part(1, 't0', 1, 'treasures', '寶藏演講'),
      part(2, 'm0', 2, 'ministry', '初次交談', { roleLabel: '學生/助手' }),
      part(3, 'l0', 3, 'living', '本地需要'),
      part(4, X1, 4, 'living', '年度服務報告', { hideHelper: true }),
      part(5, 'cbs', 5, 'living', '會眾研經班', { cat: 'cbs', roleLabel: '主持/朗讀' }),
    ],
    assignments: [
      { id: 11, slotId: 'mw7_t0_0', weekId: 7, name: '甲' },
      { id: 12, slotId: `mw7_${X1}_0`, weekId: 7, name: '乙' },
      { id: 13, slotId: 'mw7_cbs_0', weekId: 7, name: '丙' },
      { id: 14, slotId: 'mw7_cbs_1', weekId: 7, name: '丁' },
      { id: 15, slotId: 'mw7_chairman', weekId: 7, name: '戊' },
    ],
  };
}

function seedDb(week) {
  return makeFakeDb({
    congregations: [{ id: 1, name: '測試', code: 't' }],
    weeks: [week],
    assignments: week.assignments.map((a) => ({ ...a })),
  });
}

test('isAddedPartKey recognises only the UI prefix', () => {
  assert.equal(isAddedPartKey(X1), true);
  assert.equal(isAddedPartKey('t0'), false);
  assert.equal(isAddedPartKey('cbs'), false);
  assert.equal(isAddedPartKey(null), false);
});

test('orphanAssignments finds assignments of removed parts', () => {
  const week = existingWeek();
  const finalKeys = new Set(['t0', 'm0', 'l0', 'cbs']);
  const orphans = orphanAssignments(week, week.assignments, finalKeys);
  assert.deepEqual(orphans.map((a) => a.slotId).sort(), [`mw7_${X1}_0`]);
});

test('orphanAssignments never touches chairman/prayer or another week', () => {
  const week = existingWeek();
  const assignments = [
    { id: 1, slotId: 'mw7_chairman', weekId: 7, name: '甲' },
    { id: 2, slotId: 'mw8_cbs_0', weekId: 8, name: '乙' },
    { id: 3, slotId: 'we3_speaker', weekId: 7, name: '丙' },
  ];
  assert.deepEqual(orphanAssignments(week, assignments, new Set(['t0'])), []);
});

test('reconcileImportedWeek (replace) removes x_ part + its assignment with ChangeLog, restores cbs, keeps surviving assignments, resets titles', async () => {
  const week = existingWeek();
  week.parts.find((p) => p.partKey === 'l0').title = '本地需要（管理員改過）';
  const db = seedDb(week);
  const loaded = await db.midweekWeek.findFirst({ where: { id: 7, congregationId: 1 }, include: { parts: true, assignments: true } });

  const inc = incoming([
    part(1, 't0', 1, 'treasures', '寶藏演講'),
    part(2, 'm0', 2, 'ministry', '初次交談'),
    part(3, 'l0', 3, 'living', '本地需要'),
    part(5, 'cbs', 5, 'living', '會眾研經班', { cat: 'cbs', roleLabel: '主持/朗讀' }),
  ]);
  const summary = await reconcileImportedWeek(db, { week: loaded, incomingParts: inc, congregationId: 1, actorName: '管理員' });

  assert.deepEqual(summary.removedPartKeys.sort(), [X1].sort());
  assert.deepEqual(summary.clearedSlotIds.sort(), [`mw7_${X1}_0`]);

  const keys = db.__stores.weeks[0].parts.map((p) => p.partKey).sort();
  assert.deepEqual(keys, ['cbs', 'l0', 'm0', 't0'].sort());

  // cbs restored with EPUB title/dur
  const cbs = db.__stores.weeks[0].parts.find((p) => p.partKey === 'cbs');
  assert.equal(cbs.title, '會眾研經班');

  // l0 title reset to EPUB value
  const l0 = db.__stores.weeks[0].parts.find((p) => p.partKey === 'l0');
  assert.equal(l0.title, '本地需要');

  // surviving assignments on t0 and cbs kept; x_ assignment cleared
  const slots = db.__stores.assignments.map((a) => a.slotId).sort();
  assert.ok(slots.includes('mw7_t0_0'));
  assert.ok(slots.includes('mw7_chairman'));
  assert.ok(slots.includes('mw7_cbs_0'));
  assert.ok(slots.includes('mw7_cbs_1'));
  assert.ok(!slots.includes(`mw7_${X1}_0`));

  // ChangeLog row for the cleared x_ assignment
  const logs = db.__stores.changeLogs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].action, 'clear');
  assert.equal(logs[0].prevName, '乙');
});

test('reconcileImportedWeek cleans an orphan assignment whose part vanished earlier', async () => {
  const week = existingWeek();
  week.assignments.push({ id: 20, slotId: 'mw7_x_deadbeef_0', weekId: 7, name: '己' });
  const db = seedDb(week);
  const loaded = await db.midweekWeek.findFirst({ where: { id: 7, congregationId: 1 }, include: { parts: true, assignments: true } });
  const summary = await reconcileImportedWeek(db, {
    week: loaded,
    incomingParts: incoming([
      part(1, 't0', 1, 'treasures', '寶藏演講'),
      part(2, 'm0', 2, 'ministry', '初次交談'),
      part(3, 'l0', 3, 'living', '本地需要'),
      part(4, 'cbs', 4, 'living', '會眾研經班'),
    ]),
    congregationId: 1,
    actorName: '管理員',
  });
  assert.ok(summary.clearedSlotIds.includes('mw7_x_deadbeef_0'));
  assert.equal(db.__stores.assignments.some((a) => a.slotId === 'mw7_x_deadbeef_0'), false);
});

test('applyImport keep mode leaves existing week untouched incl. x_ part + assignments', async () => {
  const week = existingWeek();
  const db = seedDb(week);
  const inc = incoming([
    part(1, 't0', 1, 'treasures', '寶藏演講'),
    part(2, 'm0', 2, 'ministry', '初次交談'),
    part(3, 'l0', 3, 'living', '本地需要'),
  ]);
  const cleaned = [{ week: { ...week, parts: undefined }, parts: inc }];
  // cleanWeek-shaped: week has isoDate etc.; use existing week's fields
  cleaned[0].week = {
    date: week.date, isoDate: week.isoDate, weekStart: week.weekStart, weekStartIso: week.weekStartIso,
    weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null, dateLabel: null,
  };
  const result = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: cleaned, mode: 'keep' });
  assert.equal(result.results[0].action, 'kept');
  // x_ part still present
  assert.ok(db.__stores.weeks[0].parts.some((p) => p.partKey === X1));
  // assignment still present
  assert.ok(db.__stores.assignments.some((a) => a.slotId === `mw7_${X1}_0`));
  // no change logs
  assert.equal(db.__stores.changeLogs.length, 0);
});

test('applyImport replace mode removes x_ + restores cbs + keeps surviving assignments', async () => {
  const week = existingWeek();
  const db = seedDb(week);
  const inc = incoming([
    part(1, 't0', 1, 'treasures', '寶藏演講'),
    part(2, 'm0', 2, 'ministry', '初次交談'),
    part(3, 'l0', 3, 'living', '本地需要'),
    part(5, 'cbs', 5, 'living', '會眾研經班', { cat: 'cbs', roleLabel: '主持/朗讀' }),
  ]);
  const cleaned = [{ week: {
    date: week.date, isoDate: week.isoDate, weekStart: week.weekStart, weekStartIso: week.weekStartIso,
    weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null, dateLabel: null,
  }, parts: inc }];
  const result = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: cleaned, mode: 'replace' });
  assert.equal(result.results[0].action, 'replaced');
  assert.ok(result.results[0].clearedSlotIds.includes(`mw7_${X1}_0`));
  assert.ok(!db.__stores.weeks[0].parts.some((p) => p.partKey === X1));
  assert.ok(db.__stores.weeks[0].parts.some((p) => p.partKey === 'cbs'));
  assert.ok(db.__stores.assignments.some((a) => a.slotId === 'mw7_t0_0'));
  assert.ok(!db.__stores.assignments.some((a) => a.slotId === `mw7_${X1}_0`));
});

test('applyImport creates new weeks in both modes', async () => {
  const db = makeFakeDb({ congregations: [{ id: 1, name: '測試', code: 't' }], weeks: [], assignments: [] });
  const inc = incoming([part(1, 't0', 1, 'treasures', '寶藏演講')]);
  const cleaned = [{ week: {
    date: '12月 17日', isoDate: '2026-12-17', weekStart: '12月 14日', weekStartIso: '2026-12-14',
    weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null, dateLabel: null,
  }, parts: inc }];
  for (const mode of ['keep', 'replace']) {
    const db2 = makeFakeDb({ congregations: [{ id: 1, name: '測試', code: 't' }], weeks: [], assignments: [] });
    const r = await applyImport(db2, { congregationId: 1, actorName: '管理員', weeks: cleaned, mode });
    assert.equal(r.results[0].action, 'created');
    assert.equal(db2.__stores.weeks.length, 1);
  }
});

test('applyImport creates a zero-part suspended week (Memorial placeholder) with its type and label', async () => {
  // The memorial issue has no page for the Memorial week, so the parser inserts a
  // placeholder with no parts at all. Nothing in the import may reject that: the
  // week must be created with zero parts and keep type/label, which is what makes
  // the card and every exporter render 「本週聚會暫停 — 紀念聚會」.
  const db = makeFakeDb({ congregations: [{ id: 1, name: '測試', code: 't' }], weeks: [], assignments: [] });
  const cleaned = [{ week: {
    date: '3月 22日', isoDate: '2027-03-24', weekStart: '3月 22日', weekStartIso: '2027-03-22',
    dateLabel: '3月22-28日', weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null, type: 'suspended', label: '紀念聚會',
  }, parts: [] }];

  for (const mode of ['keep', 'replace']) {
    const db2 = makeFakeDb({ congregations: [{ id: 1, name: '測試', code: 't' }], weeks: [], assignments: [] });
    const r = await applyImport(db2, { congregationId: 1, actorName: '管理員', weeks: cleaned, mode });
    assert.equal(r.results[0].action, 'created');
    const saved = db2.__stores.weeks[0];
    assert.equal(saved.type, 'suspended');
    assert.equal(saved.label, '紀念聚會');
    assert.equal(saved.isoDate, '2027-03-24');
    assert.deepEqual(saved.parts ?? [], []);
  }
});

// Cleaned-week shape as the import route's cleanWeek builds it (a plain object,
// no parts/assignments), with overrides for the fields under test.
const cleanedWeek = (base, overrides = {}) => ({
  date: base.date, isoDate: base.isoDate, weekStart: base.weekStart, weekStartIso: base.weekStartIso,
  weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
  openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
  closingTime: null, closingDur: null, dateLabel: null,
  ...overrides,
});

test('applyImport keep mode fills blank songs/reading and leaves everything else alone', async () => {
  // The real bug: January weeks were imported before the parser read the songs,
  // so openSong/midSong/closeSong were ''. 'keep' used to skip the week entirely.
  const week = {
    ...existingWeek(),
    openSong: '', midSong: '', closeSong: '', reading: '',
    type: 'special', label: '分區監督探訪', openSongTime: '7:40',
  };
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week, { reading: '以西結書11－12章', openSong: '21', midSong: '128', closeSong: '143' }),
    parts: incoming([part(1, 't0', 1, 'treasures', '寶藏演講')]),
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item], mode: 'keep' });

  assert.equal(r.results[0].action, 'kept');
  assert.deepEqual(r.results[0].filled, ['openSong', 'midSong', 'closeSong', 'reading']);
  assert.deepEqual(r.results[0].clearedSlotIds, []);

  const saved = db.__stores.weeks[0];
  assert.equal(saved.openSong, '21');
  assert.equal(saved.midSong, '128');
  assert.equal(saved.closeSong, '143');
  assert.equal(saved.reading, '以西結書11－12章');

  // Nothing else moved: not the admin's type/label, not a time, not one part or
  // assignment.
  assert.equal(saved.type, 'special');
  assert.equal(saved.label, '分區監督探訪');
  assert.equal(saved.openSongTime, '7:40');
  assert.ok(saved.parts.some((p) => p.partKey === X1));
  assert.ok(db.__stores.assignments.some((a) => a.slotId === `mw7_${X1}_0`));
  assert.equal(db.__stores.changeLogs.length, 0);
});

test('applyImport keep mode never overwrites a non-blank song or reading', async () => {
  const week = {
    ...existingWeek(),
    openSong: '5', midSong: '128', closeSong: '', reading: '舊的閱讀經文',
  };
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week, { openSong: '21', midSong: '99', closeSong: '143', reading: '新的閱讀經文' }),
    parts: [],
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item], mode: 'keep' });

  assert.deepEqual(r.results[0].filled, ['closeSong']);
  const saved = db.__stores.weeks[0];
  assert.equal(saved.openSong, '5'); // kept
  assert.equal(saved.midSong, '128'); // kept
  assert.equal(saved.reading, '舊的閱讀經文'); // kept
  assert.equal(saved.closeSong, '143'); // the only blank
});

test('applyImport keep mode writes nothing when there is nothing to fill', async () => {
  const week = {
    ...existingWeek(),
    openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章',
  };
  const db = seedDb(week);
  let writes = 0;
  const update = db.midweekWeek.update;
  db.midweekWeek.update = async (args) => { writes++; return update(args); };

  const item = {
    week: cleanedWeek(week, { openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章' }),
    parts: incoming([part(1, 't0', 1, 'treasures', '寶藏演講')]),
  };
  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item], mode: 'keep' });

  assert.equal(r.results[0].action, 'kept');
  assert.deepEqual(r.results[0].filled, []);
  assert.equal(writes, 0);
});

test('applyImport replace mode still overwrites songs with the EPUB values', async () => {
  // The fill is a 'keep'-mode rule; 捨棄 stays "the EPUB wins".
  const week = { ...existingWeek(), openSong: '5', midSong: '128', closeSong: '143', reading: '舊的' };
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week, { openSong: '21', midSong: '99', closeSong: '7', reading: '新的' }),
    parts: [],
  };
  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item], mode: 'replace' });
  assert.equal(r.results[0].action, 'replaced');
  assert.equal(db.__stores.weeks[0].openSong, '21');
  assert.equal(db.__stores.weeks[0].midSong, '99');
  assert.equal(db.__stores.weeks[0].closeSong, '7');
});

test('applyImport defaults to merge when mode omitted', async () => {
  const week = existingWeek();
  const db = seedDb(week);
  const inc = incoming([part(1, 't0', 1, 'treasures', '寶藏演講')]);
  const cleaned = [{ week: {
    date: week.date, isoDate: week.isoDate, weekStart: week.weekStart, weekStartIso: week.weekStartIso,
    weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null, dateLabel: null,
  }, parts: inc }];
  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: cleaned });
  assert.equal(r.results[0].action, 'merged');
  assert.ok(db.__stores.weeks[0].parts.some((p) => p.partKey === X1));
});

// ── merge: "upload it again and have the gaps filled" ────────────────────────

test('merge fills blank week fields (songs, reading, times) and never overwrites', async () => {
  const week = {
    ...existingWeek(),
    openSong: '', midSong: '128', closeSong: '', reading: '',
    openSongTime: null, midSongTime: null, closeSongTime: null, openIntroTime: null,
    closingTime: null, closingDur: null,
    dateLabel: null, weekStartIso: '2026-12-07',
    type: 'special', label: '分區監督探訪', weekdayPill: '星期四 · 19:00',
  };
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week, {
      openSong: '21', midSong: '99', closeSong: '143', reading: '以西結書11－12章',
      openSongTime: '7:40', midSongTime: '8:55', closeSongTime: '9:20',
      openIntroTime: '7:36', closingTime: '9:17', closingDur: '不超過 3 分鐘',
      dateLabel: '12月7-13日',
    }),
    parts: [],
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item] });

  assert.equal(r.results[0].action, 'merged');
  assert.deepEqual(r.results[0].filled, [
    'openSong', 'closeSong', 'reading',
    'dateLabel',
    'openSongTime', 'midSongTime', 'closeSongTime', 'openIntroTime', 'closingTime', 'closingDur',
  ]);

  const saved = db.__stores.weeks[0];
  assert.equal(saved.openSong, '21');        // was blank
  assert.equal(saved.midSong, '128');        // admin/earlier value kept
  assert.equal(saved.closeSong, '143');      // was blank
  assert.equal(saved.reading, '以西結書11－12章');
  assert.equal(saved.openSongTime, '7:40');
  assert.equal(saved.dateLabel, '12月7-13日');
  // Decisions are never touched.
  assert.equal(saved.type, 'special');
  assert.equal(saved.label, '分區監督探訪');
  assert.equal(saved.isoDate, '2026-12-10');
  assert.equal(saved.date, '12月 10日');
  assert.equal(saved.weekstart ?? saved.weekStart, '12月 7日');
  assert.equal(saved.weekdayPill, '星期四 · 19:00');
});

test('merge creates a part the week is missing and keeps the user-added x_ part', async () => {
  // The DB week predates the 會眾研經班 part (or it was never imported), and has
  // an admin-added x_ part that merge must not touch.
  const week = existingWeek();
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week),
    parts: incoming([
      part(1, 't0', 1, 'treasures', '寶藏演講'),
      part(5, 'cbs', 5, 'living', '會眾研經班', { cat: 'cbs', roleLabel: '主持/朗讀', cbsRef: '利未記 第1-7章' }),
      part(6, 'l9', 9, 'living', '本地需要'),
      part(7, 'gems', 2, 'treasures', '經文寶石'),
    ]),
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item] });

  // cbs already exists → not created; l9 and gems are missing → created.
  assert.deepEqual(r.results[0].addedParts, ['l9', 'gems']);
  const keys = db.__stores.weeks[0].parts.map((p) => p.partKey);
  assert.equal(keys.filter((k) => k === 'cbs').length, 1);
  assert.ok(keys.includes('l9'));
  assert.ok(keys.includes('gems'));
  // Nothing was deleted: the x_ part and its assignment survive.
  assert.ok(keys.includes(X1));
  assert.ok(db.__stores.assignments.some((a) => a.slotId === `mw7_${X1}_0`));
  assert.equal(db.__stores.changeLogs.length, 0);
});

test('merge fills a blank part scenario/title/duration but never overwrites', async () => {
  const week = existingWeek();
  // A ministry part imported before descriptions were parsed: scenario blank,
  // title blank-ish, duration kept.
  week.parts[1] = { ...week.parts[1], title: '', scenario: '', dur: '5 分鐘', time: null, cbsRef: null };
  const db = seedDb(week);
  const item = {
    week: cleanedWeek(week),
    parts: incoming([
      part(2, 'm0', 2, 'ministry', '初次交談', { scenario: '示範', dur: '6 分鐘', time: '8:10' }),
    ]),
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item] });

  assert.deepEqual(r.results[0].filledParts, ['m0']);
  assert.deepEqual(r.results[0].addedParts, []);
  const m0 = db.__stores.weeks[0].parts.find((p) => p.partKey === 'm0');
  assert.equal(m0.title, '初次交談');   // was blank
  assert.equal(m0.scenario, '示範');
  assert.equal(m0.time, '8:10');
  assert.equal(m0.dur, '5 分鐘');       // non-blank → kept
  assert.equal(m0.roleLabel, '學生/助手'); // never touched by merge
});

test('merge writes nothing at all when the week is complete', async () => {
  const week = {
    ...existingWeek(),
    openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章',
    openSongTime: '7:40', midSongTime: '8:55', closeSongTime: '9:20',
    openIntroTime: '7:36', closingTime: '9:17', closingDur: '不超過 3 分鐘',
    dateLabel: '12月7-13日',
  };
  const db = seedDb(week);
  let writes = 0;
  const weekUpdate = db.midweekWeek.update;
  db.midweekWeek.update = async (args) => { writes++; return weekUpdate(args); };
  const partUpdate = db.part.update;
  db.part.update = async (args) => { writes++; return partUpdate(args); };
  const partUpsert = db.part.upsert;
  db.part.upsert = async (args) => { writes++; return partUpsert(args); };

  const item = {
    week: cleanedWeek(week, {
      openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章',
      openSongTime: '7:40', midSongTime: '8:55', closeSongTime: '9:20',
      openIntroTime: '7:36', closingTime: '9:17', closingDur: '不超過 3 分鐘',
      dateLabel: '12月7-13日',
    }),
    parts: incoming(week.parts.map((p) => part(p.id, p.partKey, p.partNum, p.section, p.title, {
      scenario: p.scenario, dur: p.dur, roleLabel: p.roleLabel, time: p.time,
    }))),
  };

  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item] });

  assert.equal(r.results[0].action, 'merged');
  assert.deepEqual(r.results[0].filled, []);
  assert.deepEqual(r.results[0].addedParts, []);
  assert.deepEqual(r.results[0].filledParts, []);
  assert.equal(writes, 0);
});

test('merge keeps the type/label of an existing Memorial placeholder', async () => {
  const gong = {
    id: 9, congregationId: 1, date: '3月 22日', isoDate: '2027-03-24',
    weekStart: '3月 22日', weekStartIso: '2027-03-22', dateLabel: '3月22-28日',
    weekdayPill: '星期三 · 19:30', reading: '', openSong: '', midSong: '', closeSong: '',
    type: 'suspended', label: '紀念聚會', parts: [], assignments: [],
  };
  const db = makeFakeDb({ congregations: [{ id: 1, name: '測試', code: 't' }], weeks: [gong], assignments: [] });
  const item = {
    week: { ...cleanedWeek(gong), isoDate: '2027-03-24', weekStartIso: '2027-03-22' },
    parts: [],
  };
  const r = await applyImport(db, { congregationId: 1, actorName: '管理員', weeks: [item] });
  assert.equal(r.results[0].action, 'merged');
  const saved = db.__stores.weeks[0];
  assert.equal(saved.type, 'suspended');
  assert.equal(saved.label, '紀念聚會');
  assert.deepEqual(saved.parts, []);
});

test('summarizeImportResults describes what was added, in plain Chinese', () => {
  assert.equal(
    summarizeImportResults([
      { action: 'created' },
      { action: 'created' },
      { action: 'merged', filled: ['openSong'], addedParts: [], filledParts: [] },
      { action: 'merged', filled: [], addedParts: ['cbs'], filledParts: [] },
      { action: 'merged', filled: [], addedParts: [], filledParts: [] },
      { action: 'kept', filled: [], clearedSlotIds: [] },
    ]),
    '已匯入：新增 2 週、補上 2 週的空白資料（詩歌/經文/節目）、其餘 2 週維持不變。',
  );
  assert.equal(summarizeImportResults([]), '已匯入，沒有新的資料。');
  assert.equal(
    summarizeImportResults([{ action: 'merged', filled: [], addedParts: [], filledParts: [] }]),
    '已匯入：其餘 1 週維持不變。',
  );
});
