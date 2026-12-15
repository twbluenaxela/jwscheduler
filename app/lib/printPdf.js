'use client';

// THE one place that turns rendered DOM into images and images into a
// downloaded PDF. Nothing else in the app may import `html-to-image` or write
// PDF bytes — `printPdf.guard.test.mjs` fails the build if it does.
//
// Every visual export is a screenshot of REAL markup placed on paper, so the
// print output always matches what the component draws. This module owns the
// capture settings, the capture→bytes conversion and the download; the geometry
// lives in `pdfLayout.mjs` (`planCapturePages` / `paginate` / `placeCells`, pure
// and unit-tested) and the file bytes in `pdfWriter.mjs` (`writePdf`). Those two
// are low-level helpers: only this module imports `writePdf`/`singleImagePages`.

import { planCapturePages } from './pdfLayout.mjs';
import { dataUrlToUint8, singleImagePages, writePdf } from './pdfWriter.mjs';

/**
 * The off-screen container every PDF capture must come from. Defined here (and
 * not only in the React component) so the guard below can be used from plain
 * modules; `PrintStage.js` renders the matching element.
 */
export const PRINT_STAGE_SELECTOR = '.print-stage';

/* ===================== capture ===================== */

// Pin html-to-image to the element's real rendered box so the capture has no
// extra whitespace on the right (mobile screenshots were padded out otherwise).
export function captureBox(node) {
  const rect = node.getBoundingClientRect();
  return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
}

// How much CSS zoom the node's ancestors apply to it (the 週中 card on an iPad /
// tablet width sits inside `FitToScreen`, which zooms the wrapper to fill the
// screen). Its on-screen box is its layout box × that zoom.
//
// It has to be recovered here because html-to-image copies EVERY element's
// computed — i.e. UNZOOMED — width/height into the clone: the clone paints the
// card at its layout size, 1/zoom short of the box it was measured at. That was
// the 週中 live card capture: a 1160px-wide box painted 999px of card, leaving a
// 161px dead band down the right and 98px below, with the assignee chips sitting
// at the end of bars that stopped 161px short of the picture's edge. (The
// print-stage cards are never zoomed, which is why only the live capture was
// wrong.)
//
// `zoom` is not inherited as a specified value (each element reports its own),
// so the effective zoom is the product down the chain.
export function captureScale(node) {
  let scale = 1;
  for (let el = node; el; el = el.parentElement) {
    const zoom = parseFloat(getComputedStyle(el).zoom);
    if (Number.isFinite(zoom) && zoom > 0) scale *= zoom;
  }
  return scale;
}

const nextFrame = () => new Promise((resolve) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
  else setTimeout(resolve, 0);
});

// A capture has to happen on a quiet page. `document.fonts.ready` covers
// webfonts; the two frames cover the layout (and the paint) they trigger. Text
// set in a fallback face measures taller than the final face, so a capture
// taken mid-swap photographs a layout that no longer exists.
async function settle() {
  try {
    await document.fonts?.ready;
  } catch {
    // No FontFaceSet (older engines) — the frames are the only wait available.
  }
  await nextFrame();
  await nextFrame();
}

const sameBox = (a, b) => Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

// The exported picture is a piece of paper or a chat image, not the on-screen
// object. The node is a `.card` (or `.wk-wrap`): rounded corners, a 1px border
// and a drop shadow. Photographed as-is those become TRANSPARENT corners in a
// PNG (Edge/Windows then pastes a black-cornered picture) and a dark line along
// the edge in every format. The override is applied to the ROOT clone only:
//   - borderRadius 0          no hole at the corners,
//   - boxShadow none          no shadow bleeding into the edge,
//   - borderColor transparent the border keeps its 1px of layout but paints the
//                             card's own colour (background-clip is border-box),
//   - margin 0                the node's margin is not part of its box.
const FLATTEN_ROOT_STYLE = {
  borderRadius: '0',
  boxShadow: 'none',
  borderColor: 'transparent',
  margin: '0',
};

// The root-clone style for a capture of `node` at `box`: the flattening above,
// plus — when the node sits inside a zoomed wrapper — the clone laid out at the
// node's own layout size and scaled back up, so it paints exactly the measured
// box instead of a 1/zoom slice of it (see `captureScale`). A plain `transform`
// (rather than `zoom`) is used so the clone's own box stays the layout box and
// the picture cannot grow past the foreignObject.
function captureStyle(node, box) {
  const scale = captureScale(node);
  if (scale === 1) return FLATTEN_ROOT_STYLE;
  return {
    ...FLATTEN_ROOT_STYLE,
    width: `${box.width / scale}px`,
    height: `${box.height / scale}px`,
    transform: `scale(${scale})`,
    transformOrigin: '0 0',
  };
}

// One attempt, measured at the moment it is taken. html-to-image builds the
// clone at the size it is given, so that size must be the node's CURRENT box:
// pass a stale one and the image is a slice of the layout as it used to be —
// which is how a page's own title goes missing from the top while the next
// page's title appears at the bottom.
async function captureOnce(node, { format, background, quality }) {
  const box = captureBox(node);
  const opts = {
    pixelRatio: 2,
    skipFonts: false,
    ...box,
    style: captureStyle(node, box),
  };
  if (background) opts.backgroundColor = background;
  if (format === 'png') {
    const { toPng } = await import('html-to-image');
    return { dataUrl: await toPng(node, opts), box };
  }
  const { toJpeg } = await import('html-to-image');
  return { dataUrl: await toJpeg(node, { ...opts, quality }), box };
}

// The ONLY place a DOM node becomes an image, and the only set of html-to-image
// options. `background` is what gets painted behind the capture — white paper by
// default, the page colour for a chat image. White is the default because every
// export IS a piece of paper: a node whose box lands on a fraction of a pixel
// (any zoomed layout does) leaves the last row unpainted, and an unpainted row
// is a transparent hole in a PNG — it pastes as a dark line above the picture's
// edge in a chat client. Painted paper, it is just the margin.
//
// The box is re-checked AFTER each shot: if the node changed size while the
// capture ran (a font landing, an image decoding), the image no longer matches
// the node and it is taken again with the settled box.
//
// While the shot is being taken the document carries `is-exporting`. The
// picture's bottom edge IS the card's edge, so a separator that lives ON that
// edge has no business being in it: the 週末 table's last row paints its row
// rule 1px above the card's bottom, which in the flattened capture read as a
// stray dark line along the bottom of every JPEG and PDF page. globals.css drops
// that one rule for `html.is-exporting` only, so the screen is untouched.
// The node is also re-lit with the light tokens for the shot (`.light-scope`),
// on the node rather than on the page so a multi-week export does not strobe
// the whole screen.
const CAPTURE_CLASS = 'is-exporting';

async function capture(node, { format = 'jpeg', background = '#ffffff', quality = 0.95 } = {}) {
  await settle();
  const root = document.documentElement;
  root.classList.add(CAPTURE_CLASS);
  node.classList.add('light-scope');
  try {
    const first = await captureOnce(node, { format, background, quality });
    if (sameBox(first.box, captureBox(node))) return first.dataUrl;
    await settle();
    return (await captureOnce(node, { format, background, quality })).dataUrl;
  } finally {
    root.classList.remove(CAPTURE_CLASS);
    node.classList.remove('light-scope');
  }
}

export function nodeToJpegDataUrl(node, background) {
  return capture(node, { format: 'jpeg', background });
}

export function nodeToPngDataUrl(node, background) {
  return capture(node, { format: 'png', background });
}

// One node → one encoded image, ready for a download, a zip entry or the
// clipboard.
export async function nodeToImageBlob(node, opts) {
  const dataUrl = await capture(node, opts);
  return (await fetch(dataUrl)).blob();
}

export async function downloadNodeImage(node, filename, opts = {}) {
  const blob = await nodeToImageBlob(node, opts);
  triggerDownload(blob, filename);
}

export async function copyNodeImageToClipboard(node, opts = {}) {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    throw new Error('目前瀏覽器不支援圖片剪貼簿。');
  }
  const blob = await nodeToImageBlob(node, { format: 'png', ...opts });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

/* ===================== download / image reading ===================== */

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Reads a JPEG data URL into { bytes, width, height } (used for DOM screenshots
// where we don't already have the source canvas dimensions).
export async function jpegDataUrlToImage(dataUrl) {
  const bytes = dataUrlToUint8(dataUrl);
  const dims = await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('無法讀取圖片尺寸。'));
    img.src = dataUrl;
  });
  return { bytes, width: dims.width, height: dims.height };
}

/* ===================== stage guard ===================== */

// Throws unless every node is inside a PrintStage, so an export can never
// quietly screenshot the live card (the phone layout at ≤720px, carrying edit
// controls in edit mode). DOM-free callers pass nodes only; the check uses
// Element.closest.
export function ensurePrintStage(nodes) {
  const list = (nodes ?? []).filter(Boolean);
  if (!list.length) throw new Error('沒有可匯出的內容。');
  const outside = list.filter((node) => !node.closest?.(PRINT_STAGE_SELECTOR));
  if (outside.length) {
    throw new Error('PDF 匯出必須使用列印區（.print-stage）的內容。');
  }
  return list;
}

/* ===================== the PDF export ===================== */

/**
 * Captures every node and downloads them as one PDF.
 *
 * @param nodes   rendered DOM nodes to screenshot, in page order.
 * @param filename what the download is called.
 * @param perPage captures per A4 page (default 1). Each is contain-fitted inside
 *                the printable margin and never drawn larger than its natural
 *                size on paper.
 * @param pageFit 'a4' (default) fills every page to A4; 'fill' sizes each page to
 *                its capture's aspect ratio at A4 width, edge to edge with no
 *                margin (the 指派分布 export).
 * @param layout / subjects / isNotice  the 版面 grid: packs week cards N per
 *                page through `planCapturePages`, with a cancelled week riding
 *                along as a full-width notice band (`isNotice(week)`).
 */
export async function exportCapturesPdf(nodes, {
  filename,
  perPage = 1,
  background = '#ffffff',
  pageFit = 'a4',
  layout,
  subjects,
  isNotice,
} = {}) {
  const list = nodes ?? [];
  if (!list.some(Boolean)) throw new Error('沒有可匯出的內容。');

  const images = {};
  for (let i = 0; i < list.length; i += 1) {
    const node = list[i];
    if (!node) continue;
    // eslint-disable-next-line no-await-in-loop
    images[i] = await jpegDataUrlToImage(await nodeToJpegDataUrl(node, background));
  }

  const captured = Object.keys(images);
  if (!captured.length) throw new Error('沒有可匯出的內容。');

  let pages;
  if (pageFit === 'fill') {
    // One card per page, page height following the card (指派分布).
    pages = singleImagePages(captured.map((i) => images[i]));
  } else {
    // Original node indices are kept: `subjects` is index-aligned with `nodes`,
    // so a failed capture must leave a gap, not shift the later cards.
    const sizes = Object.fromEntries(
      captured.map((i) => [i, { width: images[i].width, height: images[i].height }]),
    );
    pages = planCapturePages(sizes, { perPage, layout, subjects, isSuspended: isNotice }).map((page) => ({
      w: page.w,
      h: page.h,
      images: page.cells
        .filter((cell) => images[cell.item])
        .map((cell) => ({ img: images[cell.item], x: cell.x, y: cell.y, w: cell.w, h: cell.h })),
    }));
  }
  if (!pages.length) throw new Error('沒有可匯出的內容。');
  // Paper white behind the images, not the app's warm background.
  const blob = new Blob([writePdf(pages, [1, 1, 1])], { type: 'application/pdf' });
  triggerDownload(blob, filename ?? 'export.pdf');
}

// The same export, refusing anything that is not in a PrintStage. The meetings
// page (週中 / 週末) and the 服務 / 書刊 sheets use this.
export async function exportStagePdf(nodes, options = {}) {
  return exportCapturesPdf(ensurePrintStage(nodes), options);
}

/* ===================== print windows (列印) ===================== */

// The ONE place a print window is opened. Callers never touch window.open.
function openPrintWindow(html) {
  // No `noopener`/`noreferrer`: those make window.open() return null, so there is
  // no handle to write the document into and the window opens blank.
  const popup = window.open('', '_blank', 'width=1000,height=900');
  if (!popup) throw new Error('瀏覽器阻擋了列印視窗。');
  popup.document.write(html);
  popup.document.close();
  popup.focus();
  return popup;
}

// One A4 page per capture, for 列印 on the 匯出 page. The capture is the stage
// card, exactly like the PDF, so the printed page and the downloaded PDF match.
export async function printCaptures(nodes) {
  const list = (nodes ?? []).filter(Boolean);
  if (!list.length) throw new Error('沒有可列印的週次。');
  const urls = [];
  for (const node of list) {
    // eslint-disable-next-line no-await-in-loop
    urls.push(await nodeToJpegDataUrl(node, '#ffffff'));
  }
  const imgs = urls.map((u) => `<section class="page"><img src="${u}" /></section>`).join('');
  return openPrintWindow(`<!doctype html><html><head><meta charset="utf-8"><title>週中</title>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      @page { size: A4 portrait; margin: 0; }
      body { background: #ecebe7; }
      .page { width: 210mm; height: 297mm; padding: 8mm; display: flex; align-items: center; justify-content: center; overflow: hidden; break-after: page; page-break-after: always; background: #fff; }
      .page:last-child { break-after: auto; page-break-after: auto; }
      img { display: block; max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; }
      @media screen { .page { margin: 12px auto; box-shadow: 0 2px 12px #0002; } }
    </style></head><body>${imgs}
    <script>setTimeout(() => print(), 250);<\/script>
    </body></html>`);
}

// Prints LIVE markup (a long table the browser should paginate itself, like the
// 書刊 S-28 sheet) in a window that reuses the app's own stylesheets, so the
// printed page looks exactly like the one on screen. Elements marked
// `data-print-hide` (toolbars, back buttons) are dropped first.
export function printNodes(nodes, { title } = {}) {
  const list = (nodes ?? []).filter(Boolean);
  if (!list.length) throw new Error('沒有可列印的內容。');
  // The popup is about:blank, so relative stylesheet hrefs have to be made
  // absolute or the app's CSS never loads and the printed page is unstyled.
  const styles = [...document.querySelectorAll('link[rel="stylesheet"], style')]
    .map((el) => (el.tagName === 'LINK'
      ? `<link rel="stylesheet" href="${new URL(el.getAttribute('href'), document.baseURI).href}">`
      : el.outerHTML))
    .join('\n');
  const markup = list.map((node) => {
    const clone = node.cloneNode(true);
    clone.querySelectorAll('[data-print-hide]').forEach((el) => el.remove());
    return clone.outerHTML;
  }).join('');
  return openPrintWindow(`<!doctype html><html><head><meta charset="utf-8">
    <title>${title ?? document.title}</title>${styles}</head>
    <body>${markup}
    <script>setTimeout(() => print(), 250);<\/script>
    </body></html>`);
}

