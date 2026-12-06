// Pure diff between an existing DB week and an incoming EPUB week.
//
// Used for the one-line summary of what a re-import will ADD (the app always
// merges: existing values win, only gaps are filled). No DB, no React — fully
// unit-testable.
//
// Shapes:
//   existing  — a mapped week from the app: { date, openSong, midSong, closeSong,
//                reading, treasures:[{id,title,dur,roleLabel,hideHelper,assign}],
//                ministry:[...], living:[...] }
//   incoming  — a parsed EPUB week: { date, openSong, midSong, closeSong, reading,
//                treasures:[{id,title,dur,roleLabel,...}], ministry:[...],
//                living:[...] } (no hideHelper field → treated as not hidden)
//
// `diffWeek(existing, incoming)` returns:
//   { added: Part[], deleted: Part[], retitled: string[], durChanged: string[],
//     helperChanged: string[], filled: string[], missingParts: Part[],
//     clearedAssignments: number, hasChanges: boolean }
// `filled` lists the blank WEEK fields the merge would fill (same rule as the
// importer: blankFieldsToFill / FILLABLE_WEEK_FIELDS), `missingParts` the EPUB
// parts the week does not have at all (merge creates them). `hasChanges` means
// "this week would actually gain something" — a title the admin edited is NOT a
// change, because merge never overwrites one.
// `formatDiffLine(date, diff)` returns the Traditional Chinese one-liner, e.g.
//   "1/7：補上詩歌、補上 1 個節目"
//   "12/10：沒有修改"
// With { mode: 'replace' } it keeps the old 捨棄 wording (新增/刪除/改了…).
// `diffImport(existingWeeks, incomingWeeks)` pairs them up and returns
//   [{ incoming, existing, isNew, diff, line }].

import { blankFieldsToFill } from './midweekImport.mjs';

const SECTIONS = ['treasures', 'ministry', 'living'];
const SONG_FIELDS = ['openSong', 'midSong', 'closeSong'];

function flatten(week) {
  const out = [];
  if (!week) return out;
  for (const section of SECTIONS) {
    for (const part of week[section] ?? []) {
      out.push({ ...part, section });
    }
  }
  return out;
}

function normDur(value) {
  return String(value ?? '').replace(/\s+/g, '').replace(/分鐘/g, '').replace(/min/gi, '').trim();
}

function isPair(part) {
  return String(part?.roleLabel ?? '').includes('/') && !part?.hideHelper;
}

function shortDate(dateStr) {
  const m = String(dateStr ?? '').match(/(\d+)月\s*(\d+)/);
  if (m) return `${Number(m[1])}/${Number(m[2])}`;
  const m2 = String(dateStr ?? '').match(/(\d+)\/(\d+)/);
  if (m2) return `${Number(m2[1])}/${Number(m2[2])}`;
  return String(dateStr ?? '').trim();
}

export function diffWeek(existing, incoming) {
  const existingParts = flatten(existing);
  const incomingParts = flatten(incoming);
  const incomingKeys = new Set(incomingParts.map((p) => p.id));
  const existingKeys = new Set(existingParts.map((p) => p.id));

  const added = existingParts.filter((p) => !incomingKeys.has(p.id));
  const deleted = incomingParts.filter((p) => !existingKeys.has(p.id));

  const retitled = [];
  const durChanged = [];
  const helperChanged = [];

  for (const ep of incomingParts) {
    const dbp = existingParts.find((p) => p.id === ep.id);
    if (!dbp) continue;
    if (String(dbp.title ?? '').trim() !== String(ep.title ?? '').trim()) retitled.push(dbp.title);
    if (normDur(dbp.dur) !== normDur(ep.dur)) durChanged.push(dbp.title);
    const dbRole = `${dbp.roleLabel ?? ''}|${dbp.hideHelper ? 1 : 0}`;
    const epRole = `${ep.roleLabel ?? ''}|${ep.hideHelper ? 1 : 0}`;
    if (dbRole !== epRole) helperChanged.push(dbp.title);
  }

  // Assignments that would be cleared under 捨棄: assignments on parts that
  // only exist in the DB (added), plus helper slots lost when a surviving part
  // goes from pair to single.
  let clearedAssignments = 0;
  for (const ap of added) {
    const slots = Array.isArray(ap.assign) ? ap.assign : [];
    clearedAssignments += slots.filter(Boolean).length;
    if (!slots.length && ap.assign == null) clearedAssignments += isPair(ap) ? 2 : 1; // best effort
  }
  for (const ep of incomingParts) {
    const dbp = existingParts.find((p) => p.id === ep.id);
    if (!dbp) continue;
    if (isPair(dbp) && !isPair(ep)) {
      const a1 = Array.isArray(dbp.assign) ? dbp.assign[1] : null;
      if (a1) clearedAssignments += 1;
    }
  }

  // Blank week fields the EPUB can fill in, and parts the week does not have at
  // all. These two are the whole of what a re-import adds; everything else the
  // merge leaves alone.
  const { filled } = blankFieldsToFill(existing, incoming);
  const missingParts = deleted; // EPUB parts absent from the DB week → merged in

  const hasChanges = filled.length > 0 || missingParts.length > 0;

  return {
    added, deleted, retitled, durChanged, helperChanged,
    filled, missingParts, clearedAssignments, hasChanges,
  };
}

// What this re-import would actually add to the week. Anything else (a title the
// admin edited, a duration the EPUB changed) is preserved, so it is NOT a change.
export function formatDiffLine(date, diff, options = {}) {
  const d = diff ?? {};
  const mode = options.mode ?? 'merge';
  const filled = d.filled ?? [];
  const missing = d.missingParts ?? d.deleted ?? [];

  if (mode === 'replace' || mode === 'keep') {
    // Legacy 捨棄/保留 wording, kept for the dev fixture and old callers.
    const legacyChanges =
      (d.added?.length ?? 0) > 0 || (d.deleted?.length ?? 0) > 0 ||
      (d.retitled?.length ?? 0) > 0 || (d.durChanged?.length ?? 0) > 0 ||
      (d.helperChanged?.length ?? 0) > 0 || filled.length > 0;
    if (!legacyChanges) return `${shortDate(date)}：沒有修改`;
    const parts = [];
    if ((d.added?.length ?? 0) > 0) parts.push(`新增 ${d.added.length} 個節目`);
    if ((d.deleted?.length ?? 0) > 0) {
      const titles = d.deleted.map((p) => `「${p.title}」`).join('');
      parts.push(`刪除${titles}`);
    }
    if ((d.retitled?.length ?? 0) > 0) parts.push(`改了 ${d.retitled.length} 個標題`);
    if ((d.durChanged?.length ?? 0) > 0) parts.push(`改了 ${d.durChanged.length} 個時長`);
    if ((d.helperChanged?.length ?? 0) > 0) parts.push(`改了 ${d.helperChanged.length} 個助手設定`);
    parts.push(...fillPhrases(filled));
    let line = `${shortDate(date)}：${parts.join('、')}`;
    if (mode === 'replace' && (d.clearedAssignments ?? 0) > 0) {
      line += `（會清除 ${d.clearedAssignments} 個指派）`;
    }
    return line;
  }

  // Merge (the app's behaviour): say only what will be ADDED.
  const parts = [...fillPhrases(filled)];
  if (missing.length > 0) parts.push(`補上 ${missing.length} 個節目`);
  if (!parts.length) return `${shortDate(date)}：沒有修改`;
  return `${shortDate(date)}：${parts.join('、')}`;
}

// Song/reading/time fills → the phrases the summary uses.
function fillPhrases(filled) {
  const parts = [];
  const isSong = (f) => SONG_FIELDS.includes(f);
  if (filled.some(isSong)) parts.push('補上詩歌');
  if (filled.includes('reading')) parts.push('補上閱讀經文');
  if (filled.some((f) => !isSong(f) && f !== 'reading')) parts.push('補上時段資料');
  return parts;
}

export function diffImport(existingWeeks, incomingWeeks) {
  const existingByDate = new Map((existingWeeks ?? []).map((w) => [String(w.date ?? '').trim(), w]));
  return (incomingWeeks ?? []).map((incoming) => {
    const existing = existingByDate.get(String(incoming.date ?? '').trim()) ?? null;
    const isNew = !existing;
    const diff = isNew ? null : diffWeek(existing, incoming);
    let line;
    if (isNew) line = `${shortDate(incoming.date)}：新的週次，將直接匯入`;
    else line = formatDiffLine(incoming.date, diff);
    return { incoming, existing, isNew, diff, line };
  });
}
