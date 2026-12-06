import test from 'node:test';
import assert from 'node:assert/strict';
import { diffWeek, formatDiffLine, diffImport } from './reimportDiff.mjs';

const mkPart = (id, title, dur, roleLabel, hideHelper, assign) => ({
  id, title, dur, roleLabel, hideHelper: !!hideHelper, assign: assign ?? [],
});

const existingWeek = {
  date: '12月 3日',
  treasures: [mkPart('t0', '上帝話語的寶藏', '10 分鐘', undefined, false, ['甲'])],
  ministry: [mkPart('m0', '初次交談', '5 分鐘', '學生/助手', false, ['乙', '丙'])],
  living: [
    mkPart('l0', '基督徒的生活', '10 分鐘', undefined, false, []),
    mkPart('x_abc', '新增節目', '3 分鐘', undefined, false, ['丁']),
    mkPart('cbs', '會眾研經班', '30 分鐘', '主持/朗讀', true, ['戊']),
  ],
};

const incomingWeek = {
  date: '12月 3日',
  treasures: [mkPart('t0', '上帝話語的寶藏', '10 分鐘')],
  ministry: [mkPart('m0', '初次交談', '7 分鐘', '學生/助手')],
  living: [
    mkPart('l0', '基督徒的生活', '10 分鐘'),
    mkPart('cbs', '會眾研經班', '30 分鐘', '主持/朗讀'),
  ],
};

test('diffWeek detects added parts', () => {
  const d = diffWeek(existingWeek, incomingWeek);
  assert.equal(d.added.length, 1);
  assert.equal(d.added[0].id, 'x_abc');
});

test('diffWeek detects deleted (EPUB-restored) parts', () => {
  const d = diffWeek(existingWeek, incomingWeek);
  // cbs exists in both → not deleted; nothing in EPUB missing from DB? Actually incoming has cbs, existing has cbs → not deleted.
  // l0/t0/m0 all present. So deleted 0.
  assert.equal(d.deleted.length, 0);
});

test('diffWeek detects retitled and duration changes', () => {
  const a = { date: '1/1', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const b = { date: '1/1', treasures: [mkPart('t0', 'A renamed', '12 分鐘')], ministry: [], living: [] };
  const d = diffWeek(a, b);
  assert.equal(d.retitled.length, 1);
  assert.equal(d.durChanged.length, 1);
});

test('diffWeek detects helper slot change', () => {
  const a = { date: '1/1', treasures: [], ministry: [], living: [mkPart('cbs', '會眾研經班', '30 分鐘', '主持/朗讀', true)] };
  const b = { date: '1/1', treasures: [], ministry: [], living: [mkPart('cbs', '會眾研經班', '30 分鐘', '主持/朗讀', false)] };
  const d = diffWeek(a, b);
  assert.equal(d.helperChanged.length, 1);
});

test('diffWeek hasChanges false when identical', () => {
  const a = { date: '1/1', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const b = { date: '1/1', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const d = diffWeek(a, b);
  assert.equal(d.hasChanges, false);
});

test('formatDiffLine no changes', () => {
  const a = { date: '1/1', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const b = { date: '1/1', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const d = diffWeek(a, b);
  assert.equal(formatDiffLine('12月 10日', d), '12/10：沒有修改');
});

test('formatDiffLine lists changes', () => {
  const d = diffWeek(existingWeek, incomingWeek);
  // Legacy wording (only reachable by asking for a non-merge mode).
  const line = formatDiffLine('12月 3日', d, { mode: 'keep' });
  assert.ok(line.startsWith('12/3：'));
  assert.ok(line.includes('新增 1 個節目'));
  assert.ok(!line.includes('會清除'));
});

test('formatDiffLine shows cleared clause only in replace mode', () => {
  const d = diffWeek(existingWeek, incomingWeek);
  const line = formatDiffLine('12月 3日', d, { mode: 'replace' });
  assert.ok(line.includes('會清除 1 個指派'));
});

test('diffImport marks new weeks', () => {
  const existing = [existingWeek];
  const incoming = [incomingWeek, { date: '12月 17日', treasures: [], ministry: [], living: [] }];
  const res = diffImport(existing, incoming);
  assert.equal(res.length, 2);
  assert.equal(res[0].isNew, false);
  assert.equal(res[1].isNew, true);
  assert.ok(res[1].line.includes('新的週次'));
});

test('clearedAssignments counts added part assignments', () => {
  const d = diffWeek(existingWeek, incomingWeek);
  // x_abc has assign ['丁'] → 1 cleared
  assert.equal(d.clearedAssignments, 1);
});

// ── blank song/reading backfill ──────────────────────────────────────────────
// 'keep' never overwrites, but it does fill a blank — the January weeks were
// imported before the parser read the workbook's songs, so they sat at '' and a
// re-import used to say 「沒有修改」.

test('diffWeek reports blank songs/reading the EPUB can fill in', () => {
  const a = { date: '1/7', openSong: '', midSong: '', closeSong: '', reading: '', treasures: [], ministry: [], living: [] };
  const b = { date: '1/7', openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章', treasures: [], ministry: [], living: [] };
  const d = diffWeek(a, b);
  assert.deepEqual(d.filled, ['openSong', 'midSong', 'closeSong', 'reading']);
  assert.equal(d.hasChanges, true);
  assert.equal(formatDiffLine('1月 7日', d), '1/7：補上詩歌、補上閱讀經文');
});

test('formatDiffLine says 補上詩歌 for songs only', () => {
  const a = { date: '1/7', openSong: '', midSong: '', closeSong: '', treasures: [], ministry: [], living: [] };
  const b = { date: '1/7', openSong: '21', midSong: '128', closeSong: '143', treasures: [], ministry: [], living: [] };
  assert.equal(formatDiffLine('1月 7日', diffWeek(a, b)), '1/7：補上詩歌');
});

test('diffWeek offers no fill for a song or reading the week already has', () => {
  const a = { date: '1/7', openSong: '5', midSong: '128', closeSong: '143', reading: '舊的', treasures: [], ministry: [], living: [] };
  const b = { date: '1/7', openSong: '21', midSong: '99', closeSong: '7', reading: '新的', treasures: [], ministry: [], living: [] };
  const d = diffWeek(a, b);
  assert.deepEqual(d.filled, []);
  assert.equal(d.hasChanges, false);
  assert.equal(formatDiffLine('1月 7日', d), '1/7：沒有修改');
});

test('an unchanged week still says 沒有修改 when nothing is blank', () => {
  const a = { date: '1/7', openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  const b = { date: '1/7', openSong: '21', midSong: '128', closeSong: '143', reading: '以西結書11－12章', treasures: [mkPart('t0', 'A', '10 分鐘')], ministry: [], living: [] };
  assert.equal(formatDiffLine('1月 7日', diffWeek(a, b)), '1/7：沒有修改');
});

// ── merge summary: what a re-upload will actually ADD ────────────────────────

test('a missing part is summarised as 補上 N 個節目, not as a deletion', () => {
  const existing = { date: '1/7', openSong: '21', reading: 'x', treasures: [], ministry: [], living: [] };
  const incoming = {
    date: '1/7', openSong: '21', reading: 'x',
    treasures: [mkPart('t0', '寶藏演講', '10 分鐘')],
    ministry: [mkPart('m0', '初次交談', '5 分鐘')],
    living: [],
  };
  const d = diffWeek(existing, incoming);
  assert.deepEqual(d.missingParts.map((p) => p.id), ['t0', 'm0']);
  assert.equal(d.hasChanges, true);
  assert.equal(formatDiffLine('1月 7日', d), '1/7：補上 2 個節目');
});

test('songs and a missing part are both listed', () => {
  const existing = { date: '1/7', openSong: '', midSong: '', closeSong: '', reading: '', treasures: [], ministry: [], living: [] };
  const incoming = {
    date: '1/7', openSong: '21', midSong: '128', closeSong: '143', reading: '',
    treasures: [mkPart('t0', '寶藏演講', '10 分鐘')],
    ministry: [], living: [],
  };
  assert.equal(formatDiffLine('1月 7日', diffWeek(existing, incoming)), '1/7：補上詩歌、補上 1 個節目');
});

test('a week the admin edited is 沒有修改 — merge never overwrites a title', () => {
  const existing = {
    date: '1/7', openSong: '21', reading: 'x',
    treasures: [mkPart('t0', '我自己改的標題', '12 分鐘')],
    ministry: [], living: [],
  };
  const incoming = {
    date: '1/7', openSong: '21', reading: 'x',
    treasures: [mkPart('t0', 'EPUB 標題', '10 分鐘')],
    ministry: [], living: [],
  };
  const d = diffWeek(existing, incoming);
  assert.equal(d.retitled.length, 1);   // the difference is still reported…
  assert.equal(d.hasChanges, false);    // …but it is not a change merge will make
  assert.equal(formatDiffLine('1月 7日', d), '1/7：沒有修改');
});

test('a time gap is summarised as 補上時段資料', () => {
  const existing = { date: '1/7', openSong: '21', reading: 'x', openSongTime: '', treasures: [], ministry: [], living: [] };
  const incoming = { date: '1/7', openSong: '21', reading: 'x', openSongTime: '7:36', treasures: [], ministry: [], living: [] };
  assert.equal(formatDiffLine('1月 7日', diffWeek(existing, incoming)), '1/7：補上時段資料');
});
