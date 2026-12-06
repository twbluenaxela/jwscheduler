import JSZip from 'jszip';
import { parseIsoDate, resolveSequenceYears, toCnLabel, toIsoDate } from './cnDate.mjs';

// ── Shared line patterns ─────────────────────────────────────────────────────

// Every rule below matches TEXT, not markup. The workbooks put the same content
// in different elements depending on the issue (a song is an <h3 class="dc-icon--music">
// in the 2026 issues and a plain <p> from 2027 on; a duration is a <p> under the
// part heading, or sits on the heading itself), so tag names and class names are
// only used where the STRUCTURE genuinely matters (a P must prove it is a part).
const SONG_RE = /唱詩\s*第\s*(\d+)\s*首/;
const DUR_RE = /[（(]\s*([\d０-９]+)\s*分鐘\s*[）)]/;
const PART_NUM_RE = /^\s*(\d+)\s*[．.。]\s*(.+)/;
const DATE_RE = /(\d+)月\s*(\d+)/;
const DATE_RANGE_RE = /[－\-–—~～日]/;
const READING_RE = /[一-鿿]{1,8}\s*\d+(\s*[－\-–—]\s*\d+)?\s*章/;
const SECTION_NAMES = ['上帝話語的寶藏', '用心準備傳道工作', '基督徒的生活'];
const SECTION_KEYS = {
  '上帝話語的寶藏': 'treasures',
  '用心準備傳道工作': 'ministry',
  '基督徒的生活': 'living',
};

const isHeadingTag = (tag) => tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4';

// （N分鐘）/ (N分鐘) / （N 分鐘), half-width or full-width digits.
const fullWidthDigits = (s) => String(s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

function durationOf(text) {
  const m = String(text ?? '').match(DUR_RE);
  return m ? parseInt(fullWidthDigits(m[1]), 10) : null;
}

// The same duration form, stripped from the START of a description line
// ("（4分鐘）示範……" → "示範……"), so the role/scenario rules see only prose.
const LEADING_DUR_RE = new RegExp(`^${DUR_RE.source}\\s*`);

// ── DOM text extraction ──────────────────────────────────────────────────────

function extractItems(doc) {
  const items = [];

  const textContent = (el) => String(el.textContent ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\s　]+/g, ' ')
    .trim();

  function walk(el) {
    const tag = el.tagName?.toUpperCase() ?? '';
    if (tag === 'ASIDE' || tag === 'FOOTER') return;

    // Headings and paragraphs are just "lines" of text; what they mean is decided
    // by their content in buildWeekFromItems. Songs are the one exception: a song
    // line may also carry a duration ("唱詩第122首和禱告 | 開場白（1分鐘）") or live
    // inside a 結語 heading, so it is tagged here and never treated as a part.
    if (isHeadingTag(tag) || tag === 'P') {
      const text = textContent(el);
      if (text) items.push({ tag: SONG_RE.test(text) ? 'SONG' : tag, text });
      return; // don't recurse into a line
    }

    for (const child of el.children) walk(child);
  }

  const header = doc.querySelector('header');
  if (header) for (const child of header.children) walk(child);

  const body = doc.querySelector('.bodyTxt') || doc.body;
  if (body) for (const child of body.children) walk(child);

  return items;
}

// ── Category detection ───────────────────────────────────────────────────────

function catFromTitle(title) {
  if (title.includes('經文寶石') || title.includes('屬靈寶石')) return 'gems';
  if (title.includes('經文朗讀') || title.includes('聖經朗讀')) return 'reading';
  if (title.includes('會眾研經班')) return 'cbs';
  return null; // caller determines from section
}

// Pair-vs-single for a ministry part. The description line (durText) is the
// most reliable signal — the title alone can't always tell (e.g. 解釋自己的信仰
// can be either a 示範 or a 演講). Rules, in priority order:
//   description starts with 示範        → demonstration → 學生/助手
//   description starts with 演講 or the title mentions 演講 → talk → 學生 (no assistant)
//   description contains 節目包括討論   → discussion part (你會怎麼說？) → single, no label
//   otherwise (初次交談/再次交談/教導人成為門徒…) → 學生/助手
// The admin can still override per part with the edit-mode ＋/− toggle.
export function ministryRoleLabel(title, durText) {
  const desc = String(durText ?? '').replace(LEADING_DUR_RE, '');
  if (/^示範/.test(desc)) return '學生/助手';
  if (/^演講/.test(desc) || String(title ?? '').includes('演講')) return '學生';
  if (desc.includes('節目包括討論')) return undefined;
  return '學生/助手';
}

function ministryScenario(durText) {
  return String(durText ?? '')
    .replace(LEADING_DUR_RE, '')
    .trim();
}

// ── Week builder from flat items ─────────────────────────────────────────────

function buildWeekFromItems(items) {
  let section = null;
  let pendingPart = null;
  const songs = [];
  const treasures = [], ministry = [], living = [];
  let date = '', dateLabel = '', reading = '';

  const sectionOf = (text) => SECTION_NAMES.find((n) => text.includes(n)) ?? null;

  // ── Week date label ──
  // The first line of a week page that carries a month/day range ("9月7-13日",
  // "2026年12月28日～2027年1月3日"). Today this is the <h1>; matching the text
  // instead means it survives a change of tag. Stop at the first section so no
  // body line (a scripture citation in a table page, say) can win.
  const firstSectionIdx = items.findIndex((l) => sectionOf(l.text) !== null);
  const headItems = firstSectionIdx < 0 ? items : items.slice(0, firstSectionIdx);
  const dateLine = headItems.find((l) => DATE_RE.test(l.text) && DATE_RANGE_RE.test(l.text))
    ?? headItems.find((l) => DATE_RE.test(l.text));
  if (dateLine) {
    dateLabel = dateLine.text; // e.g. "9月7-13日" — preserved for week picker
    const m = dateLine.text.match(DATE_RE);
    if (m) date = `${m[1]}月 ${m[2]}日`;
  }

  // ── Reading ──
  // "耶利米書31章" / "以賽亞書58－59章" before the first section. Falls back to
  // the old rule (first non-section heading of the header) if nothing matches.
  const readingLine = headItems.find((l) => READING_RE.test(l.text));
  reading = readingLine?.text ?? headItems.find((l) => l.tag === 'H2')?.text ?? '';

  function pushPart(p, dur, descText) {
    const title = p.title;
    const base = {
      partNum: p.partNum,
      title,
      dur,
      durMins: dur,
      ...(p.section === 'ministry' ? { scenario: ministryScenario(descText) } : {}),
    };

    if (p.section === 'treasures') {
      const c = catFromTitle(title) ?? 'treasures';
      treasures.push({ ...base, cat: c, roleLabel: c === 'reading' ? '學生' : undefined });
    } else if (p.section === 'ministry') {
      ministry.push({ ...base, cat: 'ministry', roleLabel: ministryRoleLabel(title, descText) });
    } else {
      const c = catFromTitle(title) ?? 'living';
      // For CBS, extract the book/chapter reference after the duration
      const cbsRef = c === 'cbs'
        ? descText.replace(DUR_RE, '').replace(LEADING_DUR_RE, '').trim() || undefined
        : undefined;
      living.push({ ...base, cat: c, roleLabel: c === 'cbs' ? '主持/朗讀' : undefined, ...(cbsRef ? { cbsRef } : {}) });
    }
  }

  for (let i = 0; i < items.length; i++) {
    const { tag, text } = items[i];
    if (!text) continue;

    // A song line, wherever the issue put it. Order carries the meaning, so just
    // collect the numbers; a song is never a part.
    if (tag === 'SONG') {
      const num = text.match(SONG_RE)?.[1];
      if (num) songs.push(num);
      pendingPart = null;
      continue;
    }

    // Section switch — by text. A paragraph only counts when it IS the section
    // name (the real workbooks always use a heading); body prose that merely
    // mentions 基督徒的生活 must not move the cursor.
    const secName = sectionOf(text);
    if (secName && (isHeadingTag(tag) || text === secName)) {
      section = SECTION_KEYS[secName];
      pendingPart = null;
      continue;
    }

    // 結語 is a fixed row, never a part.
    if (text.includes('結語')) {
      pendingPart = null;
      continue;
    }

    // Numbered part. A heading is trusted; a paragraph has to prove itself:
    // short, no duration of its own, and a duration line right after it.
    const partM = text.match(PART_NUM_RE);
    if (partM && section && isPartLine(items, i, tag)) {
      const inlineDur = durationOf(text);
      const title = partM[2].replace(DUR_RE, '').trim();
      if (inlineDur !== null) {
        // Duration on the part heading itself — nothing to wait for.
        pushPart({ partNum: parseInt(partM[1], 10), title, section }, inlineDur, text);
        pendingPart = null;
      } else {
        pendingPart = { partNum: parseInt(partM[1], 10), title, section };
      }
      continue;
    }

    // Duration line for the part just seen (today's shape: the <p> after the H3).
    if (pendingPart) {
      const dur = durationOf(text);
      if (dur !== null) {
        pushPart(pendingPart, dur, text);
        pendingPart = null;
      }
    }
  }

  // Songs are positional: first = opening, second = middle, last = closing.
  // (A week with only two song lines has no middle song; three is the norm.)
  const openSong = songs[0] ?? '';
  const midSong = songs.length >= 3 ? songs[1] : '';
  const closeSong = songs.length >= 2 ? songs[songs.length - 1] : '';

  if (!date || !treasures.length) return null;
  return { date, dateLabel, reading, openSong, midSong, closeSong, treasures, ministry, living };
}

// Is this numbered line a real part heading? Headings always are; a paragraph
// must be short, carry no duration itself, and be followed within three lines by
// a duration line. Keeps ordinary body prose (which can start with "1.") out.
function isPartLine(items, i, tag) {
  if (isHeadingTag(tag)) return true;
  if (tag !== 'P') return false;
  if (durationOf(items[i].text) !== null) return false;
  if (items[i].text.length >= 60) return false;
  for (let j = i + 1; j <= i + 3 && j < items.length; j++) {
    if (durationOf(items[j].text) !== null) return true;
  }
  return false;
}

// ── Time calculator ──────────────────────────────────────────────────────────

function toTimeStr(totalMins) {
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  const h12 = h > 12 ? h - 12 : h;
  return `${h12}:${String(m).padStart(2, '0')}`;
}

function assignTimes(parsed) {
  let cursor = 19 * 60 + 36; // default: 7:36 PM (song+prayer+intro ≈ 6 min from 7:30)

  const treasures = parsed.treasures.map((p, i) => {
    const time = toTimeStr(cursor);
    cursor += p.durMins;
    return {
      id: `t${i}`, time, partNum: p.partNum, title: p.title,
      dur: `${p.dur} 分鐘`, cat: p.cat,
      ...(p.roleLabel ? { roleLabel: p.roleLabel } : {}),
      assign: Array(p.roleLabel ? p.roleLabel.split('/').length : 1).fill(''),
    };
  });

  const ministry = parsed.ministry.map((p, i) => {
    const time = toTimeStr(cursor);
    cursor += p.durMins;
    return {
      id: `m${i}`, time, partNum: p.partNum, title: p.title,
      dur: `${p.dur} 分鐘`, cat: 'ministry', roleLabel: p.roleLabel,
      ...(p.scenario ? { scenario: p.scenario } : {}),
      assign: Array(p.roleLabel ? p.roleLabel.split('/').length : 1).fill(''),
    };
  });

  // mid song ≈ 1 min gap + 5 min song
  const midSongTime = toTimeStr(cursor + 1);
  cursor += 6;

  const living = parsed.living.map((p, i) => {
    const isCbs = p.cat === 'cbs';
    const time = toTimeStr(cursor);
    cursor += p.durMins;
    return {
      id: isCbs ? 'cbs' : `l${i}`, time, partNum: p.partNum, title: p.title,
      dur: `${p.dur} 分鐘`, cat: p.cat,
      ...(p.roleLabel ? { roleLabel: p.roleLabel } : {}),
      assign: Array(p.roleLabel ? p.roleLabel.split('/').length : 1).fill(''),
    };
  });

  const closingTime = toTimeStr(cursor);
  cursor += 3;
  const closeSongTime = toTimeStr(cursor);

  return { ...parsed, treasures, ministry, midSongTime, living, closingTime, closeSongTime };
}

// ── Memorial-week placeholder ────────────────────────────────────────────────
//
// The memorial issue has NO page for the week of the Memorial: that week page is
// simply absent, and a non-week page (「2027紀念聚會讀經進度表」) takes its place.
// Importing the issue as-is leaves a 14-day hole in the schedule, so that week
// cannot be labelled or suspended — and it IS a week in which the midweek is
// cancelled. When the issue mentions the Memorial AND two consecutive weeks are
// exactly 14 days apart, ONE placeholder week is inserted in the hole.
//
// Deliberately narrow: only for the Memorial, only for a 14-day gap, only one.
const MEMORIAL_RE = /紀念聚會/;
const WEEK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// Day number of an ISO date, computed in UTC so the subtraction is unaffected by
// any local DST rule (parseIsoDate is local-midnight, and a DST zone could shave
// an hour off a raw Date subtraction).
function isoDayNumber(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? '').trim());
  return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY_MS) : null;
}

// Same shapes the workbooks use: "3月15-21日" within a month, "3月29日～4月4日"
// across one.
function weekLabelFromMonday(monday) {
  const end = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  const m1 = monday.getMonth() + 1, d1 = monday.getDate();
  const m2 = end.getMonth() + 1, d2 = end.getDate();
  return m1 === m2 ? `${m1}月${d1}-${d2}日` : `${m1}月${d1}日～${m2}月${d2}日`;
}

// A week with no programme at all — the card, the Excel export and the PDF export
// all render it as the one-line 「本週聚會暫停 — 紀念聚會」 notice.
function memorialWeek(monday) {
  return {
    id: 0, // renumbered with the rest of the issue
    date: toCnLabel(monday), // the Monday, exactly like every parsed week
    dateLabel: weekLabelFromMonday(monday),
    weekdayPill: '星期三 · 19:30',
    reading: '',
    chairman: '',
    openPrayer: '',
    openSong: '',
    openIntroTime: '7:36',
    treasures: [],
    ministry: [],
    midSong: '',
    midSongTime: '',
    living: [],
    closingTime: '',
    closingDur: '不超過 3 分鐘',
    closeSongTime: '',
    closeSong: '',
    closePrayer: '',
    type: 'suspended',
    label: '紀念聚會',
    weekStartIso: toIsoDate(monday),
    _source: 'epub',
  };
}

// Insert the placeholder into the first 14-day gap, then renumber ids so they
// stay sequential (week ids are slot-id prefixes: mw{id}_…).
function insertMemorialWeek(weeks) {
  for (let i = 1; i < weeks.length; i++) {
    const prev = isoDayNumber(weeks[i - 1].weekStartIso);
    const next = isoDayNumber(weeks[i].weekStartIso);
    if (prev === null || next === null || next - prev !== 2 * WEEK_DAYS) continue;
    const monday = parseIsoDate(weeks[i - 1].weekStartIso);
    if (!monday) continue;
    monday.setDate(monday.getDate() + WEEK_DAYS);
    weeks.splice(i, 0, memorialWeek(monday));
    weeks.forEach((w, idx) => { w.id = idx; });
    return true;
  }
  return false;
}

// ── EPUB entry point ─────────────────────────────────────────────────────────

// The issue's real year. The EPUB text only ever gives month/day, so without
// this every downstream consumer has to guess the year from "now" — which only
// works for ~12 months and cannot hold two service years at once.
// Priority: the OPF title ("聚會手冊2026年9－10月刊") first, since it travels
// inside the file; then the conventional file name (mwb_CH_202609).
export function epubIssueAnchor(opfXml, fileName) {
  const t = String(opfXml ?? '').match(/<dc:title>([^<]*)<\/dc:title>/)?.[1] ?? '';
  const fromTitle = t.match(/(\d{4})\s*年\s*(\d{1,2})/);
  if (fromTitle) return { year: +fromTitle[1], month: +fromTitle[2] };
  const fromName = String(fileName ?? '').match(/(20\d{2})(0[1-9]|1[0-2])/);
  if (fromName) return { year: +fromName[1], month: +fromName[2] };
  return null;
}

export async function parseEpub(file) {
  const ab = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(ab);

  // Locate OPF via container.xml
  const containerXml = await zip.file('META-INF/container.xml')?.async('string');
  if (!containerXml) throw new Error('無效的 EPUB 檔案（找不到 container.xml）');

  const opfPath = containerXml.match(/full-path="([^"]+\.opf)"/)?.[1];
  if (!opfPath) throw new Error('無效的 EPUB 檔案（找不到 OPF）');

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opfXml = await zip.file(opfPath)?.async('string');
  if (!opfXml) throw new Error('無法讀取 OPF 檔案');

  // Build manifest id→href map
  const manifest = {};
  for (const m of opfXml.matchAll(/<item[^>]+id="([^"]+)"[^>]+href="([^"]+\.xhtml)"[^>]*/g)) {
    manifest[m[1]] = m[2];
  }

  // Spine order
  const spineFiles = [...opfXml.matchAll(/<itemref[^>]+idref="([^"]+)"/g)]
    .map(m => manifest[m[1]])
    .filter(Boolean);

  const domParser = new DOMParser();
  const weeks = [];
  // A spine page that does not become a week still says something: the memorial
  // issue replaces one week page with 「…紀念聚會讀經進度表」.
  let memorialPageSeen = false;
  const noteNonWeekPage = (xml) => {
    if (!memorialPageSeen && xml && MEMORIAL_RE.test(xml)) memorialPageSeen = true;
  };

  for (const href of spineFiles) {
    // Skip extracted scripture files and cover/nav pages
    if (href.includes('-extracted') || href.includes('toc') || href.includes('cover') || href.includes('pagenav')) {
      noteNonWeekPage(await zip.file(opfDir + href)?.async('string'));
      continue;
    }

    const xml = await zip.file(opfDir + href)?.async('string');
    if (!xml) continue;

    const doc = domParser.parseFromString(xml, 'application/xhtml+xml');
    const items = extractItems(doc);
    const parsed = buildWeekFromItems(items);
    if (!parsed) { noteNonWeekPage(xml); continue; }

    const withTimes = assignTimes(parsed);
    weeks.push({
      id: weeks.length,
      date: withTimes.date,
      dateLabel: withTimes.dateLabel,
      weekdayPill: '星期三 · 19:30',
      reading: withTimes.reading,
      chairman: '',
      openPrayer: '',
      openSong: withTimes.openSong,
      openIntroTime: '7:36',
      treasures: withTimes.treasures,
      ministry: withTimes.ministry,
      midSong: withTimes.midSong,
      midSongTime: withTimes.midSongTime,
      living: withTimes.living,
      closingTime: withTimes.closingTime,
      closingDur: '不超過 3 分鐘',
      closeSongTime: withTimes.closeSongTime,
      closeSong: withTimes.closeSong,
      closePrayer: '',
      _source: 'epub',
    });
  }

  if (!weeks.length) throw new Error('找不到聚會節目。請確認這是聚會手冊 EPUB（mwb）。');

  // Stamp each week with its REAL Monday date. `date` stays the display string;
  // `weekStartIso` is the unambiguous one that page.js shifts into `isoDate`.
  const anchor = epubIssueAnchor(opfXml, file?.name);
  if (anchor) {
    // Anchor on the first week that matches the issue's opening month, so an
    // issue whose first spine entry is out of order still lands on the right year.
    const idx = weeks.findIndex((w) => Number(w.date.match(/(\d+)月/)?.[1]) === anchor.month);
    const dates = resolveSequenceYears(weeks.map((w) => w.date), {
      anchorIndex: idx >= 0 ? idx : 0,
      anchorYear: anchor.year,
    });
    weeks.forEach((w, i) => { w.weekStartIso = toIsoDate(dates[i]); });
  }

  // Only after the real Mondays are known: the gap is measured on weekStartIso.
  if (anchor && memorialPageSeen) insertMemorialWeek(weeks);

  return weeks;
}
