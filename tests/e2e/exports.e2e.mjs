// End-to-end audit of EVERY export action in the app.
//
// Each block mounts a fixture route that renders the real component with
// synthetic data (no login, no database) and then presses the real menu item
// the way a person would, asserting the OUTPUT — the clipboard text, the JPEG's
// own dimensions and filename, the PNG on the clipboard, the unzipped workbook,
// the PDF's pages, the print window's markup and its print() call — plus that
// the action logged no console error and left no alert dialog unhandled.
//
// Covered here: 週中 匯出 (JPG/複製圖片/文字/Excel/PDF, read + edit mode and a
// cancelled week), 週末 匯出 (same, read + edit mode), 匯出 page (分享圖片 zip,
// PDF 版面, 下載 PDF, 匯出 Excel, 列印), 指派分布 (grid + 個人檢視), 人員 (iCal +
// 複製行事曆連結), 總覽 複製文字, 書刊 S-28 列印 + 正式表格下載, 服務 (下載 PDF / 匯出 JPG).
//
// clean image: on top of "it is the right node at the right size", every raster
// output (clipboard PNG, downloaded JPG, the JPEGs embedded in each PDF) is
// decoded and judged on its own pixels — no transparent/rounded corners, no
// border or shadow line along an edge, no dead background band at the bottom or
// right, four matching corner colours — and every capture node is checked for
// content overflowing past its right edge. These checks are SOFT: each test
// collects its failures and asserts them once at the end, so one run reports
// every unclean export instead of stopping at the first. The measured stats are
// written to tests/e2e/artifacts/exports/clean-report.json.
//
//   npm run test:e2e
//
// Set BASE_URL to test an already-running server instead of spawning `next dev`.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';

import JSZip from 'jszip';
import { chromium } from 'playwright';

import { DEFAULT_LAYOUT, normalizeLayout, paginate } from '../../app/lib/pdfLayout.mjs';
import { isMidweekSuspended } from '../../app/lib/weekType.mjs';
import { FIXTURE_WEEKS } from '../../app/test-fixtures/midweek-pdf/fixtureWeeks.mjs';
import { FIXTURE_NOW, fixtureWeekendGetAssign, weekendFixtureRows } from '../../app/test-fixtures/weekend-pdf/fixtureRows.mjs';
import {
  ARTIFACTS,
  analyzeImage,
  assertCleanImage,
  decodePng,
  ensureArtifacts,
  jpegSize,
  pdfJpegStreams,
  readPdf,
  readXlsx,
  startDevServer,
} from './helpers.mjs';

const OUT = path.join(ARTIFACTS, 'exports');
const ROUTE = '/test-fixtures/exports';
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

// The clean-image report (one entry per analysed raster, product-wide per run)
// and the writers of it live below, but the path is needed by `before`, which
// Node runs before the rest of this module's top level has finished evaluating.
const CLEAN_REPORT = path.join(OUT, 'clean-report.json');
const CLEAN_STATS = [];

let server;
let baseUrl;
let browser;
let context;
let phoneContext;

// Next's dev overlay and HMR chatter are not the export's doing.
const IGNORED_CONSOLE = [
  'Download the React DevTools',
  '[Fast Refresh]',
  'websocket',
  'net::ERR_ABORTED',
];

before(async () => {
  ensureArtifacts();
  fs.mkdirSync(OUT, { recursive: true });
  // Each run reports its own stats; a stale report from an earlier run would
  // read as if this run had analysed images it never touched.
  fs.rmSync(CLEAN_REPORT, { force: true });
  const started = await startDevServer(`${ROUTE}/midweek`);
  baseUrl = started.baseUrl;
  server = started.stop;
  browser = await chromium.launch();
  const opts = {
    permissions: ['clipboard-read', 'clipboard-write'],
    acceptDownloads: true,
  };
  context = await browser.newContext({ ...opts, viewport: DESKTOP });
  phoneContext = await browser.newContext({ ...opts, viewport: PHONE });
  // 列印 opens a popup and calls print() 250 ms later. Stub print BEFORE any
  // popup exists (a context init script also runs in every new page) so the
  // suite can prove the call happened instead of blocking on a print dialog.
  await context.addInitScript(() => {
    window.print = () => { window.__printed = (window.__printed ?? 0) + 1; };
  });
  await phoneContext.addInitScript(() => {
    window.print = () => { window.__printed = (window.__printed ?? 0) + 1; };
  });
}, { timeout: 300_000 });

after(async () => {
  await context?.close();
  await phoneContext?.close();
  await browser?.close();
  server?.();
});

/* ===================== page plumbing ===================== */

// Collects console errors, page errors and dialogs so a test can assert the
// action was silent. Dialogs are accepted so the page never hangs.
function watch(page) {
  const errors = [];
  const dialogs = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (IGNORED_CONSOLE.some((needle) => text.includes(needle))) return;
    errors.push(`console: ${text}`);
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept().catch(() => {});
  });
  return { errors, dialogs };
}

async function openFixture(ctx, route, { query = '', init = null } = {}) {
  const page = await ctx.newPage();
  if (init) await page.addInitScript(init, FIXTURE_NOW);
  const watched = watch(page);
  await page.goto(`${baseUrl}${ROUTE}/${route}${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="fixture-status"]')?.textContent === 'fixture ready',
    undefined,
    { timeout: 180_000 },
  );
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(200);
  return { page, ...watched };
}

// Opens the 匯出 trigger and waits for the panel to be on screen.
async function openExport(page) {
  // Scope to the fixture's main: the midweek fixture now mounts the real
  // sidebar, whose 匯入 / 匯出 nav item would otherwise match a role-name query.
  await page.locator('.menuwrap > .btn').first().click();
  await page.locator('.menu__item').first().waitFor({ state: 'visible', timeout: 30_000 });
}

async function clickItem(page, text) {
  const item = page.locator('.menu__item', { hasText: text }).first();
  await item.click();
  // The panel closes immediately; give the action a beat to start.
  await page.waitForTimeout(100);
}

async function download(page, fn) {
  const [event] = await Promise.all([page.waitForEvent('download', { timeout: 120_000 }), fn()]);
  const file = path.join(OUT, `${Date.now()}-${event.suggestedFilename()}`);
  await event.saveAs(file);
  return { file, suggested: event.suggestedFilename() };
}

const readClipboardText = (page) => page.evaluate(() => navigator.clipboard.readText());

// Reads the image/png item off the clipboard as base64 (Chromium only exposes
// the clipboard's contents to a page with clipboard-read granted).
const readClipboardPng = (page) => page.evaluate(async () => {
  const items = await navigator.clipboard.read();
  for (const item of items) {
    if (!item.types.includes('image/png')) continue;
    const blob = await item.getType('image/png');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  return null;
});

// The clipboard outlives a page: a previous test's PNG would satisfy the next
// test's read before its own capture finished. Clear it to a plain string first
// (write replaces the whole clipboard), so any PNG seen later is the new one.
async function clearClipboard(page) {
  await page.evaluate(async () => {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([''], { type: 'text/plain' }) })]);
  });
}

// 複製圖片 writes the clipboard only after the capture finishes, and a capture of
// a tall table takes seconds — polling beats a fixed sleep and removes the
// flake entirely (a slow run otherwise reads the PREVIOUS clipboard contents,
// or nothing at all).
async function waitForClipboardPng(page, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const png = await readClipboardPng(page);
    if (png) return png;
    if (Date.now() > deadline) return png;
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(250);
  }
}

// Text exports are what get pasted into a LINE group: assert the real content,
// not just "something non-empty", and assert no template hole leaked.
function assertPasteable(text, { must = [], mustNot = [], label }) {
  assert.ok(text.length > 10, `${label}: clipboard text is too short (${JSON.stringify(text)})`);
  for (const needle of must) {
    assert.ok(text.includes(needle), `${label}: text is missing ${JSON.stringify(needle)}\n---\n${text}\n---`);
  }
  for (const needle of mustNot) {
    assert.ok(!text.includes(needle), `${label}: text contains ${JSON.stringify(needle)}`);
  }
  assert.doesNotMatch(text, /\bundefined\b|\bnull\b|\[object /, `${label}: text has a template hole\n${text}`);
}

// A screenshot export must be the node's own box at html-to-image's 2× ratio.
function assertJpegOf(bytes, box, { label, filename, expect }) {
  const size = jpegSize(bytes);
  if (expect) assert.equal(size.width, expect * 2, `${label}: JPG width ${size.width} is not 2× ${expect}`);
  const drift = Math.abs(size.width / 2 - box.width) / box.width;
  assert.ok(drift <= 0.02, `${label}: JPG is ${size.width / 2}px wide, node is ${box.width.toFixed(0)}px`);
  if (box.height) {
    const hDrift = Math.abs(size.height / 2 - box.height) / box.height;
    assert.ok(hDrift <= 0.02, `${label}: JPG is ${size.height / 2}px tall, node is ${box.height.toFixed(0)}px`);
  }
  assert.ok(filename, `${label}: download has no filename`);
  return size;
}

function boxOf(page, selector) {
  return page.locator(selector).first().boundingBox();
}

function assertSilent({ errors, dialogs }, label, expectedAlerts = 0) {
  assert.deepEqual(errors, [], `${label}: console/page errors\n${errors.join('\n')}`);
  assert.equal(dialogs.length, expectedAlerts, `${label}: expected ${expectedAlerts} alert(s), got ${dialogs.join(' | ')}`);
}

/* ===================== soft "clean image" checks ===================== */

// One run reports everything: a clean-image failure is collected, not thrown, so
// the rest of the test (its size assertions and the other images) still runs and
// the whole list is asserted once at the end via `assert.deepEqual(failures, [])`.
function softCleanImage(failures, stats, opts) {
  let problems = [];
  try {
    assertCleanImage(stats, opts);
  } catch (error) {
    problems = String(error.message ?? error).split('\n');
    failures.push(...problems);
  }
  CLEAN_STATS.push({ label: opts.label, mime: opts.mime, ...stats, failures: problems });
  fs.writeFileSync(CLEAN_REPORT, `${JSON.stringify(CLEAN_STATS, null, 2)}\n`);
}

// Decode → measure → judge, never throwing: an image that cannot be decoded is a
// reported failure rather than an aborted test. Extra options (`allowBlankRight`)
// are passed straight to `assertCleanImage`.
async function cleanImage(failures, page, bytes, { label, mime = 'image/jpeg', ...opts }) {
  let stats;
  try {
    stats = await analyzeImage(page, bytes, mime);
  } catch (error) {
    failures.push(`${label}: the image could not be analysed (${error.message})`);
    return null;
  }
  softCleanImage(failures, stats, { label, mime, ...opts });
  return stats;
}

// The pages of a downloaded PDF are its embedded JPEG captures (pdfWriter writes
// them verbatim), so each one is judged exactly like a downloaded JPG.
async function cleanPdf(failures, page, bytes, label) {
  const streams = pdfJpegStreams(bytes);
  if (!streams.length) {
    failures.push(`${label}: no page image could be read out of the PDF, so it was not analysed`);
    return 0;
  }
  for (let i = 0; i < streams.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await cleanImage(failures, page, streams[i].bytes, { label: `${label} 第 ${i + 1} 頁`, mime: 'image/jpeg' });
  }
  return streams.length;
}

// Content wider than the capture node's own box is sliced off in the picture —
// this is the "names sticking out past the section bars" report. `first` keeps
// the check on the same node the test boxed (`.card` also matches the sidebar's
// vacancy card).
async function softOverflow(failures, page, selector, label, { first = false } = {}) {
  const nodes = await page.evaluate(({ sel, onlyFirst }) => {
    const found = [...document.querySelectorAll(sel)];
    return (onlyFirst ? found.slice(0, 1) : found)
      .map((node) => ({ scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }));
  }, { sel: selector, onlyFirst: first });
  nodes.forEach((node, index) => {
    if (node.scrollWidth > node.clientWidth + 1) {
      failures.push(
        `${label}: ${selector}${nodes.length > 1 ? ` #${index}` : ''} overflows its right edge — `
          + `scrollWidth ${node.scrollWidth} > clientWidth ${node.clientWidth} + 1`,
      );
    }
  });
}

/* ===================== 週中 匯出 ===================== */

test('週中 匯出 menu: 文字 / JPG / 複製圖片 / Excel / PDF produce real output', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'midweek');
  const failures = [];
  try {
    const week = FIXTURE_WEEKS[0];
    const card = await boxOf(page, '.card');

    // ── 複製文字 ──
    await openExport(page);
    await clickItem(page, '複製文字');
    await page.waitForFunction(() => document.querySelector('[data-testid="fixture-status"]') !== null);
    await page.waitForTimeout(300);
    const text = await readClipboardText(page);
    assertPasteable(text, {
      label: '週中 複製文字',
      must: [
        `📋 週中 — ${week.dateLabel}`,
        '每週閱讀經文：以賽亞書 45:1–10',
        '主席：王小明',
        '【上帝話語的寶藏】',
        '【用心準備傳道工作】',
        '【基督徒的生活】',
        // role labels: "陳大文 / 林小華" alone does not say who is the student
        '陳大文（學生） / 林小華（助手）',
        '李淑芬（主持） / 黃俊傑（朗讀）',
        '結束禱告：吳天恩',
      ],
    });
    assert.match(dialogs[0] ?? '', /已複製本週節目文字/, 'no copy confirmation alert');

    // ── 匯出 JPG ──
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    assert.equal(jpg.suggested, `${week.dateLabel}.jpg`);
    const jpgBytes = fs.readFileSync(jpg.file);
    assertJpegOf(jpgBytes, card, { label: '週中 JPG', filename: jpg.suggested });
    await cleanImage(failures, page, jpgBytes, { label: '週中 JPG' });
    await softOverflow(failures, page, '.card', '週中 JPG', { first: true });

    // ── 複製圖片到剪貼簿 ──
    await clearClipboard(page);
    await openExport(page);
    await clickItem(page, '複製圖片到剪貼簿');
    const png = await waitForClipboardPng(page);
    assert.ok(png, 'the clipboard holds no image/png after 複製圖片');
    const image = decodePng(Buffer.from(png, 'base64'));
    const pngDrift = Math.abs(image.width / 2 - card.width) / card.width;
    assert.ok(pngDrift <= 0.02, `clipboard PNG is ${image.width}px wide, card is ${card.width.toFixed(0)}px`);
    fs.writeFileSync(path.join(OUT, 'midweek-clipboard.png'), Buffer.from(png, 'base64'));
    await cleanImage(failures, page, Buffer.from(png, 'base64'), { label: '週中 複製圖片', mime: 'image/png' });

    // ── 匯出 Excel ──
    await openExport(page);
    const xlsx = await download(page, () => clickItem(page, '匯出 Excel'));
    assert.equal(xlsx.suggested, `${week.dateLabel}.xlsx`);
    const book = await readXlsx(xlsx.file);
    assert.ok(book.sheetNames.length >= 1, '週中 workbook has no sheet');
    assert.equal(book.sheetNames[0], `第1頁 ${week.dateLabel}`, `unexpected sheet name ${book.sheetNames[0]}`);
    // The sheet's date cells are the short "9/9" form (the long label lives in
    // the sheet name), so check both shapes the week really carries.
    const shortDate = week.dateLabel.match(/\d+/g).slice(0, 2).join('/');
    for (const needle of [shortDate, '王小明', '何美玲', '以賽亞書 45:1–10']) {
      assert.ok(book.text.includes(needle), `週中 xlsx is missing ${needle}`);
    }
    assert.doesNotMatch(book.text, /undefined|\[object /, '週中 xlsx has a template hole');

    // ── 下載 PDF ──
    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    assert.equal(pdf.suggested, `${week.dateLabel}.pdf`);
    // The PDF captures the off-screen stage (960px, print CSS), not the live
    // card, so compare with that node.
    const stage = await boxOf(page, '.print-stage > .card');
    const parsed = readPdf(pdf.file, { pages: 1, images: 1 });
    const pdfDrift = Math.abs(parsed.images[0].height / 2 - stage.height) / stage.height;
    assert.ok(pdfDrift <= 0.02, `PDF image is ${(parsed.images[0].height / 2).toFixed(0)}px tall, stage is ${stage.height.toFixed(0)}px`);
    assert.equal(parsed.images[0].width, 1920, `PDF image is ${parsed.images[0].width}px wide, expected the 960px stage at 2×`);
    await cleanPdf(failures, page, parsed.bytes, '週中 PDF');
    await softOverflow(failures, page, '.print-stage > .card', '週中 PDF 來源');

    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '週中 export menu', 1);
  } finally {
    await page.close();
  }
});

test('週中 dark mode: 匯出 JPG stays light and leaves no light-scope behind', { timeout: 300_000 }, async () => {
  const darkContext = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
    acceptDownloads: true,
    viewport: DESKTOP,
    colorScheme: 'dark',
  });
  try {
    const { page, errors, dialogs } = await openFixture(darkContext, 'midweek');
    try {
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
      const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const [r, g, b] = bodyBg.match(/\d+/g).map(Number);
      const bodyLuma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      assert.ok(bodyLuma < 80, `body background is not dark: ${bodyBg} (luminance ${bodyLuma.toFixed(1)})`);

      await openExport(page);
      const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
      const jpgBytes = fs.readFileSync(jpg.file);
      // Decoded exactly like analyzeImage in helpers.mjs (base64 → Blob →
      // createImageBitmap → canvas), then judged on its own pixels: a dark-mode
      // capture that forgot `.light-scope` would come out dark here.
      const meanLuma = await page.evaluate(async (b64) => {
        const binary = atob(b64);
        const raw = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) raw[i] = binary.charCodeAt(i);
        const bitmap = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }));
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close?.();
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) {
          sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        }
        return sum / (data.length / 4);
      }, jpgBytes.toString('base64'));
      assert.ok(meanLuma > 200, `週中 dark JPG mean luminance ${meanLuma.toFixed(1)} is not light (limit 200)`);

      assert.equal(
        await page.locator('.light-scope').count(),
        0,
        'the captured node still has class light-scope after the export',
      );
      assertSilent({ errors, dialogs }, '週中 dark JPG');
    } finally {
      await page.close();
    }
  } finally {
    await darkContext.close();
  }
});

test('週中 匯出 in EDIT mode captures the read-only stage, not the editable card', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'midweek', { query: '?editing=1' });
  const failures = [];
  try {
    assert.equal(await page.evaluate(() => document.body.classList.contains('editing')), true);
    // The live card carries the edit bar; the stage card does not. Different
    // heights, so a JPG matching the stage proves the edit chrome stayed out.
    const live = await boxOf(page, '.card');
    const stage = await boxOf(page, '.print-stage > .card');
    assert.ok(live.height > stage.height, 'fixture did not render an edit bar on the live card');

    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    const jpgBytes = fs.readFileSync(jpg.file);
    assertJpegOf(jpgBytes, stage, { label: '週中 edit JPG', filename: jpg.suggested });
    await cleanImage(failures, page, jpgBytes, { label: '週中 edit JPG' });
    await softOverflow(failures, page, '.print-stage > .card', '週中 edit JPG');

    await clearClipboard(page);
    await openExport(page);
    await clickItem(page, '複製圖片到剪貼簿');
    const png = await waitForClipboardPng(page);
    const image = decodePng(Buffer.from(png, 'base64'));
    const stageDrift = Math.abs(image.height / 2 - stage.height) / stage.height;
    assert.ok(stageDrift <= 0.02, `edit-mode clipboard PNG is ${image.height / 2}px tall, stage is ${stage.height.toFixed(0)}px`);
    await cleanImage(failures, page, Buffer.from(png, 'base64'), { label: '週中 edit 複製圖片', mime: 'image/png' });

    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '週中 edit JPG');
  } finally {
    await page.close();
  }
});

test('週中 cancelled week: 複製文字 is the 暫停 notice and the PDF is one page', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'midweek', { query: '?week=2' });
  const failures = [];
  try {
    const week = FIXTURE_WEEKS[2];
    assert.ok(isMidweekSuspended(week), 'fixture week 2 is not suspended');

    await openExport(page);
    await clickItem(page, '複製文字');
    await page.waitForTimeout(300);
    const text = await readClipboardText(page);
    assertPasteable(text, {
      label: '週中 暫停 複製文字',
      must: [`📋 週中 — ${week.dateLabel}`, `本週聚會暫停 — ${week.label}`],
      mustNot: ['【上帝話語的寶藏】', '主席：'],
    });

    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    const cancelledPdf = readPdf(pdf.file, { pages: 1, images: 1 });
    await cleanPdf(failures, page, cancelledPdf.bytes, '週中 暫停 PDF');

    // A suspended week still exports a JPG — of the notice card. Read mode
    // captures the live card (the one a phone is looking at), so compare with it.
    const card = await boxOf(page, '.card');
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    const jpgBytes = fs.readFileSync(jpg.file);
    assertJpegOf(jpgBytes, card, { label: '週中 暫停 JPG', filename: jpg.suggested });
    // The notice strip is ONE left-aligned line on a flat tint by design: the
    // card is as wide as the column, the text only reaches part of it, so a
    // blank right-hand band is the intended picture here and not a capture bug.
    await cleanImage(failures, page, jpgBytes, { label: '週中 暫停 JPG', allowBlankRight: true });
    await softOverflow(failures, page, '.card', '週中 暫停 JPG', { first: true });

    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '週中 cancelled week', 1);
  } finally {
    await page.close();
  }
});

test('週中 JPG on a PHONE is the stacked mobile card', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(phoneContext, 'midweek');
  const failures = [];
  try {
    const card = await boxOf(page, '.card');
    assert.ok(card.width <= 390, `phone card is ${card.width}px wide`);
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = assertJpegOf(jpgBytes, card, { label: 'phone 週中 JPG', filename: jpg.suggested });
    assert.ok(size.width < 960 * 2, 'the phone export captured the desktop stage, not the phone card');
    await cleanImage(failures, page, jpgBytes, { label: 'phone 週中 JPG' });
    await softOverflow(failures, page, '.card', 'phone 週中 JPG', { first: true });
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, 'phone 週中 JPG');
  } finally {
    await page.close();
  }
});

/* ===================== 週末 匯出 ===================== */

test('週末 匯出 menu: 文字 / JPG / 複製圖片 / Excel / PDF produce real output', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'weekend', { init: freezeClock });
  const failures = [];
  try {
    const rows = weekendFixtureRows();
    const visible = await page.evaluate(() => document.querySelectorAll('.wk-table tbody tr').length);
    assert.ok(visible > 0, 'the year/filter gate dropped every weekend row');

    await openExport(page);
    await clickItem(page, '複製文字');
    await page.waitForTimeout(300);
    const text = await readClipboardText(page);
    assertPasteable(text, {
      label: '週末 複製文字',
      must: [
        '📋 公眾演講安排表',
        `編號 ${rows[0].no}`,
        `主題：${rows[0].topic}`,
        `主席：${fixtureWeekendGetAssign('wefx-0_chair', '')}`,
        '◆ 分區大會',
        '本週沒有聚會',
      ],
    });
    assert.match(dialogs.at(-1) ?? '', /已複製週末安排文字/, 'no copy confirmation alert');

    // The live table is the capture node (read mode), so the image is that
    // node's box at 2× — on desktop the full-width table, wide enough that the
    // capture is not the 960px print stage.
    const live = await boxOf(page, '.wk-wrap');
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    assert.match(jpg.suggested, /^週末聚會_.*\.jpg$/, `unexpected name ${jpg.suggested}`);
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = assertJpegOf(jpgBytes, live, { label: '週末 JPG', filename: jpg.suggested });
    assert.ok(size.width > 1920, `週末 JPG is ${size.width}px wide — that is the print stage, not the live table`);
    await cleanImage(failures, page, jpgBytes, { label: '週末 JPG' });
    await softOverflow(failures, page, '.wk-wrap', '週末 JPG');
    await softOverflow(failures, page, '.wk-table', '週末 JPG 表格');

    await clearClipboard(page);
    await openExport(page);
    await clickItem(page, '複製圖片到剪貼簿');
    const png = await waitForClipboardPng(page);
    assert.ok(png, 'the clipboard holds no image after 週末 複製圖片');
    const image = decodePng(Buffer.from(png, 'base64'));
    const pngDrift = Math.abs(image.width / 2 - live.width) / live.width;
    assert.ok(pngDrift <= 0.02, `週末 clipboard PNG is ${image.width / 2}px wide, table is ${live.width.toFixed(0)}px`);
    await cleanImage(failures, page, Buffer.from(png, 'base64'), { label: '週末 複製圖片', mime: 'image/png' });

    await openExport(page);
    const xlsx = await download(page, () => clickItem(page, '匯出 Excel'));
    // Excel keeps the plain 週末_ label; only the image/PDF names say 聚會.
    assert.match(xlsx.suggested, /^週末_.*\.xlsx$/, `unexpected name ${xlsx.suggested}`);
    const book = await readXlsx(xlsx.file);
    assert.deepEqual(book.sheetNames, ['週末']);
    for (const needle of ['日期', '編號', '演講主題', rows[0].topic, rows[0].speaker]) {
      assert.ok(book.text.includes(needle), `週末 xlsx is missing ${needle}`);
    }
    assert.doesNotMatch(book.text, /undefined|\[object /);

    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    assert.match(pdf.suggested, /^週末聚會_.*\.pdf$/);
    const chunks = await page.evaluate(() => document.querySelectorAll('.print-stage--weekend > *').length);
    const weekendPdf = readPdf(pdf.file, { pages: chunks, images: chunks });
    await cleanPdf(failures, page, weekendPdf.bytes, '週末 PDF');
    await softOverflow(failures, page, '.print-stage--weekend > *', '週末 PDF 來源');
    assert.ok(live.width > 0);

    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '週末 export menu', 1);
  } finally {
    await page.close();
  }
});

test('週末 匯出 in EDIT mode: JPG/複製圖片 use the print stage, not the edit inputs', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'weekend', { query: '?editing=1', init: freezeClock });
  const failures = [];
  try {
    assert.ok(await page.locator('.we-edit-cell').count(), 'weekend edit mode did not render its edit inputs');
    const stageNode = await boxOf(page, '.print-stage--weekend > *');
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = jpegSize(jpgBytes);
    assert.equal(size.width, 1920);
    const drift = Math.abs(size.height / 2 - stageNode.height) / stageNode.height;
    assert.ok(drift <= 0.02, `edit JPG is ${(size.height / 2).toFixed(0)}px tall, stage chunk is ${stageNode.height.toFixed(0)}px`);
    await cleanImage(failures, page, jpgBytes, { label: '週末 edit JPG' });
    await softOverflow(failures, page, '.print-stage--weekend > *', '週末 edit JPG');

    await clearClipboard(page);
    await openExport(page);
    await clickItem(page, '複製圖片到剪貼簿');
    const png = await waitForClipboardPng(page);
    assert.ok(png, 'the clipboard holds no image after 週末 edit 複製圖片');
    const image = decodePng(Buffer.from(png, 'base64'));
    const pngDrift = Math.abs(image.height / 2 - stageNode.height) / stageNode.height;
    assert.ok(pngDrift <= 0.02, `edit clipboard PNG is ${(image.height / 2).toFixed(0)}px tall, stage chunk is ${stageNode.height.toFixed(0)}px`);
    await cleanImage(failures, page, Buffer.from(png, 'base64'), { label: '週末 edit 複製圖片', mime: 'image/png' });

    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '週末 edit JPG');
  } finally {
    await page.close();
  }
});

test('週末 JPG on a PHONE captures the live card list, not the desktop table', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(phoneContext, 'weekend', { init: freezeClock });
  const failures = [];
  try {
    const cards = await page.locator('.wk-cards .wk-card').count();
    assert.ok(cards > 0, 'phone weekend view did not render its card list');
    // Read mode keeps the live node, so a phone gets the stacked cards it is
    // looking at — never the 960px desktop table from the print stage.
    const live = await boxOf(page, '.wk-wrap');
    assert.ok(live.width <= 390, `phone .wk-wrap is ${live.width}px wide`);
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = assertJpegOf(jpgBytes, live, { label: 'phone 週末 JPG', filename: jpg.suggested });
    assert.ok(size.width < 1920, `phone 週末 JPG is ${size.width}px wide — that is the print stage`);
    await cleanImage(failures, page, jpgBytes, { label: 'phone 週末 JPG' });
    await softOverflow(failures, page, '.wk-wrap', 'phone 週末 JPG');
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, 'phone 週末 JPG');
  } finally {
    await page.close();
  }
});

/* ===================== 匯入 / 匯出 page ===================== */

test('匯出 page: 分享圖片 is a zip with one JPG per week, names aligned', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'import');
  const failures = [];
  try {
    assert.equal(await page.locator('.exp-card').count(), 5, 'the export cards did not render');
    const [event] = await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }),
      page.locator('.exp-card', { hasText: '分享圖片' }).click(),
    ]);
    const file = path.join(OUT, `import-${event.suggestedFilename()}`);
    await event.saveAs(file);
    assert.match(event.suggestedFilename(), /^週中_.*\.zip$/, `unexpected name ${event.suggestedFilename()}`);

    const zip = await JSZip.loadAsync(fs.readFileSync(file));
    // Order inside a zip is not meaningful; the SET of names is.
    const entries = Object.keys(zip.files).filter((name) => name.endsWith('.jpg'));
    assert.deepEqual(
      [...entries].sort(),
      FIXTURE_WEEKS.map((week) => `${week.dateLabel}.jpg`).sort(),
      'the zip does not hold one correctly named JPG per week',
    );
    for (const name of entries) {
      // eslint-disable-next-line no-await-in-loop
      const bytes = await zip.file(name).async('nodebuffer');
      assert.equal(bytes[0], 0xff, `${name} is not a JPEG`);
      assert.equal(bytes[1], 0xd8);
      assert.ok(jpegSize(bytes).width > 100, `${name} has no SOF size`);
      // eslint-disable-next-line no-await-in-loop
      await cleanImage(failures, page, bytes, { label: `分享圖片 zip ${name}` });
    }
    await softOverflow(failures, page, '.print-stage > *', '分享圖片 zip');
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '匯出 分享圖片');
  } finally {
    await page.close();
  }
});

test('匯出 page: PDF 版面 honours the chosen layout, 下載 PDF is one page per week', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'import');
  const failures = [];
  try {
    // ── PDF 版面 ──
    await page.locator('.exp-card', { hasText: 'PDF 版面' }).click();
    const sheet = page.locator('.sheet--pdflay');
    await sheet.waitFor({ state: 'visible', timeout: 30_000 });
    assert.match(await sheet.locator('.pdflay-steps__count').textContent(), /每頁 2 週/);
    const expectedPages = paginate(FIXTURE_WEEKS, normalizeLayout({ ...DEFAULT_LAYOUT, count: 2 }), isMidweekSuspended).length;
    assert.match(await sheet.locator('.pdflay-note').textContent(), new RegExp(`共 ${expectedPages} 頁`));

    const [gridEvent] = await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }),
      sheet.getByRole('button', { name: '下載 PDF' }).click(),
    ]);
    const gridFile = path.join(OUT, `import-layout-${gridEvent.suggestedFilename()}`);
    await gridEvent.saveAs(gridFile);
    const gridPdf = readPdf(gridFile, { pages: expectedPages });
    await cleanPdf(failures, page, gridPdf.bytes, 'PDF 版面');
    await sheet.waitFor({ state: 'hidden', timeout: 15_000 });

    // ── 下載 PDF (one per week) ──
    const [pdfEvent] = await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }),
      page.locator('.exp-card', { hasText: '下載 PDF' }).click(),
    ]);
    const pdfFile = path.join(OUT, `import-${pdfEvent.suggestedFilename()}`);
    await pdfEvent.saveAs(pdfFile);
    const weekPdf = readPdf(pdfFile, { pages: FIXTURE_WEEKS.length, images: FIXTURE_WEEKS.length });
    await cleanPdf(failures, page, weekPdf.bytes, '下載 PDF');
    await softOverflow(failures, page, '.print-stage > *', '下載 PDF 來源');
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '匯出 PDF');
  } finally {
    await page.close();
  }
});

test('匯出 page: 匯出 Excel holds every week, 列印 opens one page per week and calls print()', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'import');
  const failures = [];
  try {
    const [xlsxEvent] = await Promise.all([
      page.waitForEvent('download', { timeout: 180_000 }),
      page.locator('.exp-card', { hasText: '匯出 Excel' }).click(),
    ]);
    const xlsxFile = path.join(OUT, `import-${xlsxEvent.suggestedFilename()}`);
    await xlsxEvent.saveAs(xlsxFile);
    const book = await readXlsx(xlsxFile);
    assert.ok(book.sheetNames.length >= 2, `expected one sheet per 2 weeks, got ${book.sheetNames.join(', ')}`);
    // Every scheduled week carries its own short date (the long label lives in
    // the sheet name) and its reading.
    for (const week of FIXTURE_WEEKS.filter((w) => !isMidweekSuspended(w))) {
      const shortDate = week.dateLabel.match(/\d+/g).slice(0, 2).join('/');
      assert.ok(book.text.includes(shortDate), `xlsx is missing ${shortDate}`);
      assert.ok(book.text.includes(week.reading), `xlsx is missing the reading for ${week.dateLabel}`);
    }
    assert.ok(
      book.sheetNames.some((name) => name.includes(FIXTURE_WEEKS[0].dateLabel)),
      `no sheet is named after the first week: ${book.sheetNames.join(', ')}`,
    );
    assert.doesNotMatch(book.text, /undefined|\[object /);

    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 180_000 }),
      page.locator('.exp-card', { hasText: '直接送印表機' }).click(),
    ]);
    await popup.waitForLoadState('domcontentloaded');
    await popup.waitForFunction(() => (window.__printed ?? 0) > 0, undefined, { timeout: 30_000 });
    const pages = await popup.locator('section.page').count();
    assert.equal(pages, FIXTURE_WEEKS.length, `print window has ${pages} pages, expected ${FIXTURE_WEEKS.length}`);
    const imgs = await popup.locator('section.page img').evaluateAll((els) => els.map((el) => el.getAttribute('src')?.slice(0, 23)));
    assert.ok(imgs.every((src) => src?.startsWith('data:image/jpeg')), `print pages do not embed JPEG captures: ${imgs.join(', ')}`);
    // The printed pages ARE the raster export of the stage, so judge their
    // pixels too (from the popup, where the data URLs live).
    const pageSrcs = await popup.locator('section.page img').evaluateAll((els) => els.map((el) => el.getAttribute('src') ?? ''));
    for (let i = 0; i < pageSrcs.length; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await cleanImage(failures, popup, Buffer.from(pageSrcs[i].split(',')[1] ?? '', 'base64'), {
        label: `列印 第 ${i + 1} 頁`,
      });
    }
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '匯出 列印');
  } finally {
    await page.close();
  }
});

/* ===================== 指派分布 ===================== */

test('指派分布 總覽格線: 文字 / JPG / 複製圖片 / Excel / PDF', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'heatmap');
  const failures = [];
  try {
    const card = await page.locator('.hm-root').boundingBox();

    await openExport(page);
    await clickItem(page, '複製文字');
    await page.waitForTimeout(300);
    const text = await readClipboardText(page);
    assertPasteable(text, {
      label: '指派分布 複製文字',
      must: ['指派分布', '位', '王小明（兄）', '份'],
    });
    assert.match(dialogs.at(-1) ?? '', /已複製指派分布文字/, 'no copy confirmation alert');

    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    assert.match(jpg.suggested, /^指派分布_.*\.jpg$/, `unexpected name ${jpg.suggested}`);
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = jpegSize(jpgBytes);
    const drift = Math.abs(size.width / 2 - card.width) / card.width;
    assert.ok(drift <= 0.02, `heatmap JPG is ${size.width / 2}px wide, card is ${card.width.toFixed(0)}px`);
    await cleanImage(failures, page, jpgBytes, { label: '指派分布 總覽 JPG' });
    await softOverflow(failures, page, '.hm-root', '指派分布 總覽 JPG');

    await clearClipboard(page);
    await openExport(page);
    await clickItem(page, '複製圖片到剪貼簿');
    const png = await waitForClipboardPng(page);
    assert.ok(png, 'the clipboard holds no image after heatmap 複製圖片');
    const image = decodePng(Buffer.from(png, 'base64'));
    assert.ok(Math.abs(image.width / 2 - card.width) / card.width <= 0.02, `heatmap clipboard PNG is ${image.width}px wide`);
    await cleanImage(failures, page, Buffer.from(png, 'base64'), { label: '指派分布 總覽 複製圖片', mime: 'image/png' });

    await openExport(page);
    const xlsx = await download(page, () => clickItem(page, '匯出 Excel'));
    const book = await readXlsx(xlsx.file);
    assert.ok(book.text.includes('姓名') && book.text.includes('件數'), 'heatmap xlsx lost its header');
    assert.ok(book.text.includes('王小明'), 'heatmap xlsx is missing the roster');
    assert.doesNotMatch(book.text, /undefined|\[object /);

    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    const gridHeatPdf = readPdf(pdf.file, { pages: 1, images: 1 });
    await cleanPdf(failures, page, gridHeatPdf.bytes, '指派分布 總覽 PDF');
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '指派分布 總覽', 1);
  } finally {
    await page.close();
  }
});

test('指派分布 個人檢視: 文字 / JPG / PDF', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'heatmap');
  const failures = [];
  try {
    await page.locator('.hm-name').first().click();
    const detail = page.locator('.hm-person');
    await detail.waitFor({ state: 'visible', timeout: 30_000 });
    const name = await page.locator('.hm-person__name').textContent();

    await openExport(page);
    await clickItem(page, '複製文字');
    await page.waitForTimeout(300);
    const text = await readClipboardText(page);
    assertPasteable(text, {
      label: '個人檢視 複製文字',
      must: [name, '指派記錄：', '2026/', '份指派'],
    });
    assert.match(text, new RegExp(`${name}（(弟兄|姊妹)）`), 'the person text lost the gender label');

    const box = await detail.boundingBox();
    await openExport(page);
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    assert.match(jpg.suggested, new RegExp(`^${name}-指派分布_.*\\.jpg$`), `unexpected name ${jpg.suggested}`);
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = jpegSize(jpgBytes);
    assert.ok(Math.abs(size.width / 2 - box.width) / box.width <= 0.02, `person JPG is ${size.width / 2}px wide`);
    await cleanImage(failures, page, jpgBytes, { label: '指派分布 個人檢視 JPG' });
    await softOverflow(failures, page, '.hm-person', '指派分布 個人檢視 JPG');

    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    const personPdf = readPdf(pdf.file, { pages: 1, images: 1 });
    await cleanPdf(failures, page, personPdf.bytes, '指派分布 個人檢視 PDF');
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '指派分布 個人檢視', 1);
  } finally {
    await page.close();
  }
});

/* ===================== 人員 iCal ===================== */

test('人員 iCal downloads a real calendar file; 複製行事曆連結 copies the page URL', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'people', { init: freezePeopleClock });
  try {
    await page.locator('.person', { hasText: '王小明' }).first().click();
    const icalButton = page.getByRole('button', { name: /iCal/ });
    await icalButton.waitFor({ state: 'visible', timeout: 30_000 });
    assert.match(await icalButton.textContent(), /↓ iCal \(\d+\)/, 'the iCal button reports no upcoming assignments');

    const [event] = await Promise.all([page.waitForEvent('download'), icalButton.click()]);
    const file = path.join(OUT, `people-${event.suggestedFilename()}`);
    await event.saveAs(file);
    assert.equal(event.suggestedFilename(), '王小明-schedule.ics');
    const ics = fs.readFileSync(file, 'utf8');
    assert.match(ics, /^BEGIN:VCALENDAR/, 'not an iCalendar file');
    assert.match(ics, /VERSION:2\.0/);
    assert.match(ics, /BEGIN:VEVENT/);
    assert.match(ics, /DTSTART;TZID=Asia\/Taipei:\d{8}T\d{6}/);
    assert.match(ics, /SUMMARY:主席/);
    assert.match(ics, /UID:.*@fixture/, 'the UID lost the congregation code');
    assert.match(ics, /END:VCALENDAR$/);

    await page.getByRole('button', { name: '複製行事曆連結' }).click();
    await page.waitForTimeout(800);
    const text = await readClipboardText(page);
    assert.equal(text, 'https://example.test/cal/fixture-token');
    assert.match(dialogs.at(-1) ?? '', /已複製行事曆連結/, 'no confirmation alert for the calendar link');

    assertSilent({ errors, dialogs }, '人員 iCal', 1);
  } finally {
    await page.close();
  }
});

/* ===================== 總覽 複製文字 ===================== */

test('總覽 最近變更 複製文字 copies the change log', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'overview', { init: freezeOverviewClock });
  try {
    await page.getByRole('tab', { name: '最近變更' }).click();
    const copy = page.getByRole('button', { name: '複製文字' });
    await copy.waitFor({ state: 'visible', timeout: 30_000 });
    await copy.click();
    await page.waitForTimeout(400);
    const text = await readClipboardText(page);
    // The panel formats "M/D HH:MM | 名字 → 日期 項目 (原:舊名)".
    assert.match(text, /^9\/2 08:05 \| 王小明 → 9月 9日 主席 \(原:陳大文\)$/m, `unexpected change text:\n${text}`);
    assert.match(text, /\[清除\] 9月 16日 開始禱告/);
    assert.match(dialogs.at(-1) ?? '', /已複製到剪貼簿/, 'no copy confirmation alert');
    assertSilent({ errors, dialogs }, '總覽 複製文字', 1);
  } finally {
    await page.close();
  }
});

/* ===================== 書刊 S-28 列印 ===================== */

test('書刊 S-28 列印 opens the report and calls print(), dropping the action bar', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'countsheet');
  try {
    await page.getByRole('button', { name: '更多選項' }).click();
    await page.getByRole('menuitem', { name: 'S-28 預覽（網頁）' }).click();
    const printArea = page.locator('.lit-print-area');
    await printArea.waitFor({ state: 'visible', timeout: 30_000 });

    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 120_000 }),
      page.getByRole('button', { name: '列印' }).click(),
    ]);
    await popup.waitForFunction(() => (window.__printed ?? 0) > 0, undefined, { timeout: 30_000 });
    const body = await popup.evaluate(() => document.body.innerText);
    assert.match(body, /2026-10 存書月結記錄 S-28/);
    assert.match(body, /項目編號/);
    assert.match(body, /新世界譯本/, 'the printed report lost its rows');
    // data-print-hide must be stripped before printing.
    assert.equal(await popup.locator('.lit-report-actions').count(), 0, 'the action bar was printed');
    assertSilent({ errors, dialogs }, '書刊 S-28');
  } finally {
    await page.close();
  }
});

test('書刊 S-28 表 downloads the filled official form', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'countsheet');
  try {
    await page.getByRole('button', { name: '更多選項' }).click();
    const { file, suggested } = await download(page, () => page.getByRole('menuitem', { name: 'S-28 表' }).click());
    assert.equal(suggested, 'S-28_2026-10.pdf');
    // Field values and the two pages are pinned by app/lib/s28Pdf.test.mjs; here
    // only the browser path matters (pdf-lib writes object streams, so the byte
    // scanner in helpers.readPdf cannot see /Type /Page).
    readPdf(file);
    // A clean download must not raise any error banner.
    assert.equal(await page.locator('.imp-error').count(), 0);
    assertSilent({ errors, dialogs }, '書刊 S-28 表');
  } finally {
    await page.close();
  }
});

/* ===================== 服務 ===================== */

test('服務 匯出: 下載 PDF and 匯出 JPG produce the month sheet', { timeout: 300_000 }, async () => {
  const { page, errors, dialogs } = await openFixture(context, 'services');
  const failures = [];
  try {
    await page.waitForFunction(() => document.querySelectorAll('.service-tabs button').length > 1);
    const nodeSizes = await page.evaluate(() => [...document.querySelectorAll('.print-stage--services > *')]
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }));
    assert.equal(nodeSizes.length, 1, 'the services sheet did not render');

    await openExport(page);
    const pdf = await download(page, () => clickItem(page, '下載 PDF'));
    assert.match(pdf.suggested, /^服務_.*\.pdf$/);
    const parsed = readPdf(pdf.file, { pages: 1, images: 1 });
    assert.ok(Math.abs(parsed.images[0].width / 2 - nodeSizes[0].width) / nodeSizes[0].width <= 0.02);
    await cleanPdf(failures, page, parsed.bytes, '服務 PDF');
    await softOverflow(failures, page, '.print-stage--services > *', '服務 PDF 來源');

    await openExport(page);
    // The menu closes while the stage re-renders, so wait for the button back.
    const jpg = await download(page, () => clickItem(page, '匯出 JPG'));
    assert.match(jpg.suggested, /^服務_.*\.jpg$/);
    const jpgBytes = fs.readFileSync(jpg.file);
    const size = jpegSize(jpgBytes);
    assert.equal(size.width, 1920, `服務 JPG is ${size.width}px wide`);
    // Compared with the capture the SAME export path just put in the PDF, not
    // with the permanent fixture sheet above. 服務 shows one category at a time,
    // so 匯出 mounts its own sheet for the month the page is on — today's month —
    // while the fixture's static stage is FIXTURE_MONTH. The two are legitimately
    // different renders (November has five Sundays, December four), which is what
    // read as "1077px tall, sheet is 1152px". Both images are the same node
    // captured by the same code, so they must agree.
    const drift = Math.abs(size.height - parsed.images[0].height) / parsed.images[0].height;
    assert.ok(
      drift <= 0.01,
      `服務 JPG is ${size.height}px tall, the PDF's capture of the same sheet is ${parsed.images[0].height}px`,
    );
    await cleanImage(failures, page, jpgBytes, { label: '服務 JPG' });
    assert.deepEqual(failures, [], 'unclean exports');
    assertSilent({ errors, dialogs }, '服務 匯出');
  } finally {
    await page.close();
  }
});

/* ===================== clock freezes ===================== */

// 週末 resolves "M/D" to the nearest future date then filters by year; freezing
// inside the fixture year keeps every row visible (see weekend-pdf.e2e.mjs).
function freezeClock(iso) {
  const fixed = new Date(iso).getTime();
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }

    static now() {
      return fixed;
    }
  }
  globalThis.Date = FixedDate;
}

// The 人員 fixture's weeks are 9月 of the fixture year; stand at 2026-09-01 so
// they (and the 9月 weekend rows) count as 未來安排 — the list ↓ iCal exports.
function freezePeopleClock() {
  const fixed = new Date('2026-09-01T09:00:00').getTime();
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }

    static now() {
      return fixed;
    }
  }
  globalThis.Date = FixedDate;
}

// The 總覽 change log renders timestamps from ISO strings; freeze so the copied
// text is stable ("9/2 08:05" in Asia/Taipei). Self-contained: an init script is
// serialized into the page, so it cannot close over this module's helpers.
function freezeOverviewClock(iso) {
  const fixed = new Date(iso).getTime();
  const RealDate = Date;
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }

    static now() {
      return fixed;
    }
  }
  globalThis.Date = FixedDate;
}
