// Framework-free core of the EPUB re-import. The route wraps this with auth +
// a transaction; `node --test` drives it against the in-memory fake DB.
//
// Three modes. 'merge' is the app's only behaviour and the default — the owner's
// rule is "upload it again and have the gaps filled", with no choice to make:
//   * 'merge'   — an existing week KEEPS everything it has and only gains what it
//                 is missing: blank week fields (songs, reading, times, date label)
//                 are filled, parts the EPUB lists but the week does not have are
//                 created, and a part's blank title/scenario/duration/time is
//                 filled. Nothing is ever overwritten or deleted — type/label/
//                 isoDate/date/weekStart/weekdayPill, roleLabel, hideHelper, cats,
//                 assignments and user-added `x_…` parts are all left alone.
//   * 'keep'    — legacy/compatibility: existing weeks are left as they are
//                 except the songs/reading a re-import could never fill before
//                 (#65). Parts are untouched.
//   * 'replace' — legacy/compatibility: an existing week is overwritten by the
//                 EPUB: parts the EPUB no longer lists (including user-added `x_…`
//                 parts) are removed together with their assignments, parts the
//                 EPUB still lists are upserted (titles/durations/roleLabels/times
//                 reset), and assignments on surviving parts are kept. Orphan
//                 assignment rows (part gone) are deleted, each logged via
//                 logChange first.
//
// `applyImport` is the framework-free entry point: it resolves create/merge/
// keep/replace per week inside the supplied transaction and returns
// { ids, results } where results[i] = { isoDate, action, filled, addedParts,
// filledParts, clearedSlotIds } ('filled' = week field names).
import { describeMidweekSlot, logChange } from './changelog.mjs';
import { parseMidweekSlotId } from './slotId.mjs';

export const ADDED_PART_PREFIX = 'x_';

export function isAddedPartKey(partKey) {
  return typeof partKey === 'string' && partKey.startsWith(ADDED_PART_PREFIX);
}

// The songs/reading a legacy 'keep' re-import may still fill (#65).
export const SONG_READING_FIELDS = ['openSong', 'midSong', 'closeSong', 'reading'];

// Everything a 'merge' re-import may FILL IN on an existing week. Only ever
// blank → value: a non-empty value belongs to the admin (or to an earlier, better
// import) and is never overwritten. Deliberately excludes type, label, isoDate,
// date, weekStart and weekdayPill — those are decisions, not gaps.
export const FILLABLE_WEEK_FIELDS = [
  ...SONG_READING_FIELDS,
  'dateLabel', 'weekStartIso',
  'openSongTime', 'midSongTime', 'closeSongTime', 'openIntroTime', 'closingTime', 'closingDur',
];

// Part fields merge may fill in — again blank → value only. Never roleLabel,
// hideHelper, cat or partNum.
export const FILLABLE_PART_FIELDS = ['title', 'scenario', 'cbsRef', 'time', 'dur'];

const isBlank = (value) => value == null || String(value).trim() === '';

// { filled: ['openSong', …], data: { openSong: '21', … } } for the fields that
// are blank in the DB row and present in the incoming one.
export function blankFieldsToFill(existing, incoming, fields = FILLABLE_WEEK_FIELDS) {
  const filled = [];
  const data = {};
  for (const field of fields) {
    if (!isBlank(existing?.[field])) continue;
    if (isBlank(incoming?.[field])) continue;
    data[field] = incoming[field];
    filled.push(field);
  }
  return { filled, data };
}

// Merge one existing week's parts: create the ones it is missing, fill blanks on
// the ones it has. Never deletes, never overwrites.
export async function mergeImportedParts(tx, { week, incomingParts }) {
  const dbWeek = await tx.midweekWeek.findFirst({ where: { id: week.id }, include: { parts: true } });
  const byKey = new Map((dbWeek?.parts ?? []).map((part) => [part.partKey, part]));
  const addedParts = [];
  const filledParts = [];

  for (const incoming of incomingParts ?? []) {
    const current = byKey.get(incoming.partKey);
    if (!current) {
      // upsert with an empty update: creates only when the key is really missing,
      // and stays safe if a concurrent import created it first.
      await tx.part.upsert({
        where: { weekId_partKey: { weekId: week.id, partKey: incoming.partKey } },
        update: {},
        create: { ...incoming, weekId: week.id },
      });
      addedParts.push(incoming.partKey);
      continue;
    }

    const { data, filled } = blankFieldsToFill(current, incoming, FILLABLE_PART_FIELDS);
    if (!filled.length) continue;
    await tx.part.update({ where: { id: current.id }, data });
    filledParts.push(incoming.partKey);
  }

  return { addedParts, filledParts };
}

// Assignment IDs of this week whose part no longer exists after the import.
// `finalKeys` is every partKey the week will have. Chairman/prayer slots and
// anything that does not parse as a midweek slot are never touched.
export function orphanAssignments(week, assignments, finalKeys) {
  const weekId = Number(week?.id);
  const keys = finalKeys instanceof Set ? finalKeys : new Set(finalKeys ?? []);
  return (assignments ?? []).filter((assignment) => {
    const parsed = parseMidweekSlotId(assignment.slotId);
    if (!parsed || parsed.partKey === null) return false;
    return parsed.weekId === weekId && !keys.has(parsed.partKey);
  });
}

// Apply the reconciliation for one week in 'replace' mode (or for a brand-new
// week, where there is nothing to remove). Returns { removedPartKeys,
// clearedSlotIds }.
export async function reconcileImportedWeek(tx, { week, incomingParts, congregationId, actorName }) {
  const incomingKeys = new Set((incomingParts ?? []).map((part) => part.partKey));
  const removed = (week.parts ?? []).filter((part) => !incomingKeys.has(part.partKey));

  const orphans = orphanAssignments(week, week.assignments, incomingKeys);

  // Log while the removed parts (and their labels) are still resolvable.
  for (const assignment of orphans) {
    const slot = describeMidweekSlot(week, assignment.slotId);
    await logChange(tx, {
      congregationId,
      slotId: assignment.slotId,
      date: slot?.date ?? week.date,
      label: slot?.label ?? assignment.slotId,
      prevName: assignment.name,
      name: '',
      actorName,
    });
  }

  if (orphans.length) {
    await tx.assignment.deleteMany({ where: { id: { in: orphans.map((a) => a.id) } } });
  }
  if (removed.length) {
    await tx.part.deleteMany({ where: { weekId: week.id, partKey: { in: removed.map((p) => p.partKey) } } });
  }

  for (const part of incomingParts ?? []) {
    await tx.part.upsert({
      where: { weekId_partKey: { weekId: week.id, partKey: part.partKey } },
      update: part,
      create: { ...part, weekId: week.id },
    });
  }

  return {
    removedPartKeys: removed.map((p) => p.partKey),
    clearedSlotIds: orphans.map((a) => a.slotId),
  };
}

// Human summary of an import, for the done screen and the toast. Plain Chinese,
// built only from the server's result rows.
export function summarizeImportResults(results) {
  const rows = results ?? [];
  const isFilled = (r) => (r?.filled?.length ?? 0) + (r?.addedParts?.length ?? 0) + (r?.filledParts?.length ?? 0) > 0;
  const created = rows.filter((r) => r.action === 'created').length;
  const replaced = rows.filter((r) => r.action === 'replaced').length;
  const filled = rows.filter((r) => r.action !== 'created' && r.action !== 'replaced' && isFilled(r)).length;
  const untouched = rows.filter((r) => (r.action === 'merged' || r.action === 'kept') && !isFilled(r)).length;

  const parts = [];
  if (created) parts.push(`新增 ${created} 週`);
  if (replaced) parts.push(`更新 ${replaced} 週`);
  if (filled) parts.push(`補上 ${filled} 週的空白資料（詩歌/經文/節目）`);
  if (untouched) parts.push(`其餘 ${untouched} 週維持不變`);
  return parts.length ? `已匯入：${parts.join('、')}。` : '已匯入，沒有新的資料。';
}

// Framework-free entry point used by the route (and tests). `weeks` is the
// cleaned list ({ week, parts } per item, as produced by cleanWeek). `mode`
// is 'merge' (default), 'keep' or 'replace'.
export async function applyImport(tx, { congregationId, actorName, weeks, mode = 'merge' }) {
  const ids = [];
  const results = [];

  for (const item of weeks ?? []) {
    const existing = await tx.midweekWeek.findFirst({
      where: item.week.isoDate
        ? { congregationId, isoDate: item.week.isoDate }
        : {
            congregationId,
            OR: [
              ...(item.week.weekStart ? [{ weekStart: item.week.weekStart }] : []),
              { date: item.week.date },
            ],
          },
      orderBy: { id: 'asc' },
    });

    if (existing && mode === 'merge') {
      // The owner's rule: upload the workbook again and the gaps are filled.
      // Existing values always win; nothing is ever overwritten or deleted.
      const { filled, data } = blankFieldsToFill(existing, item.week);
      if (filled.length) {
        await tx.midweekWeek.update({ where: { id: existing.id }, data });
      }
      const { addedParts, filledParts } = await mergeImportedParts(tx, {
        week: existing,
        incomingParts: item.parts,
      });
      ids.push(existing.id);
      results.push({ isoDate: item.week.isoDate, action: 'merged', filled, addedParts, filledParts, clearedSlotIds: [] });
      continue;
    }

    if (existing && mode === 'keep') {
      // Legacy 'keep': only the songs/reading a re-import could never fill before
      // (#65). Parts are untouched.
      const { filled, data } = blankFieldsToFill(existing, item.week, SONG_READING_FIELDS);
      if (filled.length) {
        await tx.midweekWeek.update({ where: { id: existing.id }, data });
      }
      ids.push(existing.id);
      results.push({ isoDate: item.week.isoDate, action: 'kept', filled, clearedSlotIds: [] });
      continue;
    }

    let week;
    let clearedSlotIds = [];
    if (existing) {
      week = await tx.midweekWeek.update({
        where: { id: existing.id },
        data: item.week,
      });
      const loaded = await tx.midweekWeek.findFirst({
        where: { id: week.id, congregationId },
        include: { parts: true, assignments: true },
      });
      const r = await reconcileImportedWeek(tx, {
        week: loaded ?? { ...week, parts: [], assignments: [] },
        incomingParts: item.parts,
        congregationId,
        actorName,
      });
      clearedSlotIds = r.clearedSlotIds;
      ids.push(week.id);
      results.push({ isoDate: item.week.isoDate, action: 'replaced', filled: [], addedParts: [], filledParts: [], clearedSlotIds });
    } else {
      week = await tx.midweekWeek.create({
        data: { ...item.week, congregationId },
      });
      const loaded = await tx.midweekWeek.findFirst({
        where: { id: week.id, congregationId },
        include: { parts: true, assignments: true },
      });
      await reconcileImportedWeek(tx, {
        week: loaded ?? { ...week, parts: [], assignments: [] },
        incomingParts: item.parts,
        congregationId,
        actorName,
      });
      ids.push(week.id);
      results.push({ isoDate: item.week.isoDate, action: 'created', filled: [], addedParts: [], filledParts: [], clearedSlotIds: [] });
    }
  }

  return { ids, results };
}
