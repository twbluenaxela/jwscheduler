// Shared plumbing for the PDF/print e2e suites.
//
// Each suite boots one `next dev`, drives the fixture route with Playwright, then
// inspects the downloaded bytes. The server lifecycle, the artifact directory and
// the tiny PDF scanner live here so the three suites cannot drift apart (a PDF
// page counter that disagrees with another test's is worse than no test).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');
export const ARTIFACTS = path.join(HERE, 'artifacts');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export async function waitForServer(url, attempts = 120) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return;
    } catch {
      // Server not up yet, or still compiling the route.
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Server did not answer 200 at ${url}`);
}

// Boots `next dev` on a free port and waits until `fixturePath` answers 200.
// Base URL can be pre-seeded with BASE_URL to test an already-running server.
// `localhost`, not 127.0.0.1: Next dev blocks cross-origin dev resources for a
// bare IP host, and the blocked HMR client leaves the page unhydrated.
export async function startDevServer(fixturePath, baseUrl = process.env.BASE_URL ?? '') {
  if (!baseUrl) {
    const port = await freePort();
    baseUrl = `http://localhost:${port}`;
    const server = spawn('npx', ['next', 'dev', '-p', String(port)], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    });
    const stop = () => {
      if (!server.pid) return;
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    };
    await waitForServer(`${baseUrl}${fixturePath}`);
    return { baseUrl, stop };
  }
  await waitForServer(`${baseUrl}${fixturePath}`);
  return { baseUrl, stop: () => {} };
}

export function ensureArtifacts() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  return ARTIFACTS;
}

/* ===================== PDF scanning ===================== */

export function countPdfPages(bytes) {
  return (Buffer.from(bytes).toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

export function pdfImageSizes(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  const sizes = [];
  const re = /\/Subtype\s*\/Image\s*\/Width\s+(\d+)\s*\/Height\s+(\d+)/g;
  let match = re.exec(text);
  while (match) {
    sizes.push({ width: Number(match[1]), height: Number(match[2]) });
    match = re.exec(text);
  }
  return sizes;
}

// Reads a downloaded PDF and checks the two things that break silently: the file
// is really a PDF, and it has the expected number of pages/images.
export function readPdf(filePath, { pages, images } = {}) {
  const bytes = fs.readFileSync(filePath);
  const name = path.basename(filePath);
  assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-', `${name} is not a PDF`);
  const pageCount = countPdfPages(bytes);
  const imageSizes = pdfImageSizes(bytes);
  if (pages != null) assert.equal(pageCount, pages, `${name}: expected ${pages} page(s), got ${pageCount}`);
  if (images != null) {
    assert.equal(imageSizes.length, images, `${name}: expected ${images} embedded image(s), got ${imageSizes.length}`);
  }
  return { bytes, pageCount, images: imageSizes };
}

// Each embedded image must be a screenshot of one node, so its aspect ratio has
// to match that node's on-screen ratio (within a couple of percent).
export function assertImageRatios(imageSizes, nodeSizes, label) {
  imageSizes.forEach((img, index) => {
    const ratio = img.width / img.height;
    const closest = Math.min(...nodeSizes.map((node) => {
      const nodeRatio = node.width / node.height;
      return Math.abs(nodeRatio - ratio) / nodeRatio;
    }));
    assert.ok(
      closest <= 0.02,
      `${label}: image ${index} aspect ratio is ${(closest * 100).toFixed(1)}% off a captured node`,
    );
  });
}

// Hides Next's dev-only overlay so it is never baked into an element screenshot.
export const HIDE_DEV_CHROME = 'nextjs-portal { display: none !important; }';

/* ===================== deterministic node capture ===================== */

// Screenshots of a print node must be exactly that node's box: its own title at
// the top and nothing from the sibling below it. Playwright's element
// screenshot cannot guarantee that here. A print node is usually taller than
// the viewport, so Chromium scrolls it into view and stitches several frames;
// the page may re-lay-out between the geometry read and the stitch (the 週末
// fixture's 42 mobile cards above the stage each lose a text line box on the
// first full-page paint, shifting everything below them up 42px), and the crop
// then follows the OLD box — the title falls off the top and the next chunk's
// title appears at the bottom. That is the phone-weekend-page-0.png bug.
//
// So: pin the stage at the document origin (absolute, so it is out of the flow
// but still contributes its 960px width to the scrollable area), let the one
// lazy re-layout happen on a throwaway paint, then capture with ONE full-page
// screenshot cropped to the node's own page box. No element scrolling, no
// stitching, no clip/geometry drift.
export async function settleLayout(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    // Two frames: one for the style/layout flush, one for the paint it causes.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

// What "the capture is this node and only this node" means, checked in the page:
//   - the node's own heading starts within 40px of the node's top edge (an
//     offset capture loses the heading and shows the body's first row instead),
//   - no element of a sibling node overlaps this node's box (the same offset
//     shows the next node's heading at the bottom).
// The pixel check that goes with it is `assertCleanTopBand`.
export async function captureBoxFailures(page, { stage, title }) {
  return page.evaluate(({ stageSelector, titleSelector }) => {
    const out = [];
    const root = document.querySelector(stageSelector);
    if (!root) return [`no ${stageSelector}`];
    const nodes = [...root.querySelectorAll(':scope > *')];
    if (!nodes.length) return [`${stageSelector} has no capture nodes`];

    nodes.forEach((node, index) => {
      const where = `node ${index}`;
      const rect = node.getBoundingClientRect();
      const heading = node.querySelector(titleSelector);
      if (!heading) {
        out.push(`${where}: no ${titleSelector}`);
      } else {
        const offset = heading.getBoundingClientRect().top - rect.top;
        if (offset >= 40) out.push(`${where}: heading starts ${offset.toFixed(1)}px below its top (limit 40)`);
      }
      nodes.forEach((sibling, other) => {
        if (other === index) return;
        const siblingRect = sibling.getBoundingClientRect();
        if (siblingRect.bottom <= rect.top || siblingRect.top >= rect.bottom
          || siblingRect.right <= rect.left || siblingRect.left >= rect.right) return;
        const offenders = [...sibling.querySelectorAll('*')].filter((el) => {
          const box = el.getBoundingClientRect();
          if (!box.width && !box.height) return false;
          return box.bottom > rect.top && box.top < rect.bottom
            && box.right > rect.left && box.left < rect.right;
        });
        if (offenders.length) {
          out.push(`${where}: ${offenders.length} element(s) of node ${other} intersect its box `
            + `(${offenders.slice(0, 3).map((el) => el.className || el.tagName).join(', ')})`);
        }
      });
    });
    return out;
  }, { stageSelector: stage, titleSelector: title });
}

// Takes an off-screen stage out of the page flow and pins it at the document
// origin, then forces the first heavy paint (the one that re-lays-out the
// content above it) and throws the result away. After that it PROVES the page is
// stable: one more paint must not move a single capture node. If it does, a
// screenshot measured before that paint would be a slice of the old layout —
// exactly the 42px offset that put a table header at the top of a page.
export async function prepareStageForCapture(page, selector) {
  await page.addStyleTag({
    content: `${selector} { position: absolute !important; left: 0 !important; top: 0 !important; z-index: 2147480000 !important; pointer-events: auto !important; }`,
  });
  await page.addStyleTag({ content: HIDE_DEV_CHROME });
  await settleLayout(page);
  // Warm-up paint: this is what makes the page above settle. Discard it.
  await page.screenshot({ fullPage: true });
  await settleLayout(page);

  const boxes = await measureStageBoxes(page, selector);
  // One more paint; nothing may move.
  await page.screenshot({ fullPage: true });
  const after = await measureStageBoxes(page, selector);

  assert.equal(
    after.length,
    boxes.length,
    `${selector}: the stage gained or lost capture nodes between paints`,
  );
  boxes.forEach((box, index) => {
    const moved = Math.abs(box.y - after[index].y) > 0.5
      || Math.abs(box.height - after[index].height) > 0.5;
    assert.ok(
      !moved,
      `${selector}: node ${index} moved between paints `
        + `(top ${box.y} → ${after[index].y}, height ${box.height} → ${after[index].height}). `
        + 'A capture taken before that re-layout would be offset by exactly this much.',
    );
  });
}

async function measureStageBoxes(page, selector) {
  return page.evaluate((sel) => {
    const stage = document.querySelector(sel);
    if (!stage) return [];
    return [...stage.children].map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        y: Math.round((rect.top + window.scrollY) * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      };
    });
  }, selector);
}

// Captures `node` (a Locator or ElementHandle) and writes `filePath`. Retries
// once if the node moved while the screenshot was taken — the check the old
// element screenshot silently lacked.
export async function captureNodePng(page, node, filePath) {
  const boxOf = (element) => {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.left + window.scrollX,
      y: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
  };
  const measure = async () => {
    await settleLayout(page);
    return node.evaluate(boxOf);
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await measure();
    // eslint-disable-next-line no-await-in-loop
    const bytes = await page.screenshot({
      fullPage: true,
      clip: { x: before.x, y: before.y, width: before.width, height: before.height },
    });
    const after = await measure();

    if (Math.abs(after.y - before.y) < 1 && Math.abs(after.height - before.height) < 1) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, bytes);
      return { ...before, bytes };
    }
  }

  throw new Error(
    `${path.basename(filePath)}: the node kept moving during capture; `
      + 'the screenshot is not exactly this node\'s box',
  );
}

/* ===================== PNG pixel checks ===================== */

// Minimal PNG reader (8-bit, non-interlaced) so a test can assert what is
// actually in the picture — e.g. that the first 40px of a page capture is the
// title band and not the table's dark header row.
export function decodePng(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, 'not a PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colorType = data[9];
      assert.equal(data[12], 0, 'interlaced PNGs are not supported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  assert.equal(depth, 8, `unsupported PNG bit depth ${depth}`);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const line = raw.subarray(cursor, cursor + stride);
    cursor += stride;
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft);
      }
      row[x] = value & 0xff;
    }
  }
  return {
    width,
    height,
    luma(x, y) {
      const i = (y * width + x) * channels;
      return 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    },
    rowMeanLuma(y) {
      let sum = 0;
      for (let x = 0; x < width; x += 1) sum += this.luma(x, y);
      return sum / width;
    },
  };
}

// The bug in one assertion: in a correct page capture the first band of the
// image is the white title block (title text is dark, but only a few strokes —
// the row MEAN stays bright). When the capture is offset by a title height the
// table's dark header row slides into the top and the row mean collapses.
// `maxDarkRows` allows one antialiasing row.
export function assertCleanTopBand(image, { band = 40, minRowMean = 140, maxDarkRows = 2 } = {}) {
  const dark = [];
  for (let y = 0; y < Math.min(band, image.height); y += 1) {
    const mean = image.rowMeanLuma(y);
    if (mean < minRowMean) dark.push(`${y}:${mean.toFixed(0)}`);
  }
  assert.ok(
    dark.length <= maxDarkRows,
    `top ${band}px of the capture is not the title band — dark rows at ${dark.join(', ')} `
      + '(the crop is offset; a header row from this or a sibling chunk leaked in)',
  );
}

// Reads the pixel size out of a JPEG's SOF marker, so a JPG export can be
// checked without an image decoder (the sheet is captured at 2× the stage
// width). The height matters as much as the width: a capture that picked the
// wrong node is usually the right width and the wrong shape.
export function jpegSize(bytes) {
  const buffer = Buffer.from(bytes);
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('not a JPEG');
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    // SOF0..SOF15, excluding DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      };
    }
    const length = buffer.readUInt16BE(offset + 2);
    offset += 2 + length;
  }
  throw new Error('no JPEG SOF marker');
}

export function jpegWidth(bytes) {
  return jpegSize(bytes).width;
}

/* ===================== image cleanliness ===================== */

// Every embedded image in the PDFs this app writes is a JPEG stream carried
// verbatim (`/Filter /DCTDecode`), so the captures inside a downloaded PDF can be
// read back out and analysed like any other raster output.
export function pdfJpegStreams(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  const out = [];
  const re = /\/Subtype\s*\/Image\s*\/Width\s+(\d+)\s*\/Height\s+(\d+)[\s\S]*?\/Filter\s*\/DCTDecode\s*\/Length\s+(\d+)\s*>>\s*stream\r?\n/g;
  let match = re.exec(text);
  while (match) {
    const start = match.index + match[0].length;
    const length = Number(match[3]);
    out.push({
      width: Number(match[1]),
      height: Number(match[2]),
      bytes: Buffer.from(bytes).subarray(start, start + length),
    });
    match = re.exec(text);
  }
  return out;
}

// "Is this image clean?" measured from its own pixels, not from its size.
//
// Decoding happens inside the browser page (base64 → Blob → createImageBitmap →
// canvas → getImageData), so PNG and JPEG are both covered without pulling an
// image decoder into node. The stats that `assertCleanImage` judges:
//
//   width/height     pixel size
//   transparentPx    pixels whose alpha < 255 (a PNG of a rounded card has them,
//                    a JPEG never does)
//   cornerAlpha      alpha at the four corners, [tl, tr, bl, br]
//   cornerColors     the four corner pixel colours, [[r,g,b], ...]
//   background       the most common colour of the four corners' 8×8 blocks —
//                    "the page colour behind the card" for this image — or, when
//                    the four corner colours disagree by > 24, the pixel just
//                    inside the top edge in the middle (a rounded card's corner
//                    colour is not a backdrop and makes every edge read bad)
//   edge             fraction of the outermost 2px strip (per side) whose pixels
//                    differ from `background` by > 24 in any channel: a card
//                    border or a drop shadow shows up as a non-zero side
//   blankBottom      fully background-coloured margin at the bottom, in px at 1×
//                    (scanlines inward from the outermost row until a pixel is
//                    not background, tolerance 24; the capture is 2×, so ÷2)
//   blankRight       the same, measured from the right-most column inward
//   darkEdgeLine     a straight 1–3px line running along an edge that is darker
//                    than the background by > 24 over > 80% of that edge
//
// The capture ratio is fixed: every export goes through
// `printPdf.js#capture`, which shoots at pixelRatio 2.
export async function analyzeImage(page, bytes, mime = 'image/png') {
  const base64 = Buffer.from(bytes).toString('base64');
  return page.evaluate(async ({ b64, type }) => {
    const binary = atob(b64);
    const raw = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) raw[i] = binary.charCodeAt(i);

    const bitmap = await createImageBitmap(new Blob([raw], { type }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const { width, height } = canvas;
    bitmap.close?.();
    const data = ctx.getImageData(0, 0, width, height).data;

    const TOL = 24;
    const pixel = (x, y) => {
      const i = (y * width + x) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    };

    let transparentPx = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) transparentPx += 1;

    const corners = [
      [0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1],
    ];
    const cornerColors = corners.map(([x, y]) => pixel(x, y).slice(0, 3));
    const cornerAlpha = corners.map(([x, y]) => pixel(x, y)[3]);

    // Most common colour across the four 8×8 corner blocks (quantised to 5 bits
    // per channel so near-identical neighbours merge). This is the page/backdrop
    // colour the edges are compared against.
    const blockOrigins = [
      [0, 0], [Math.max(0, width - 8), 0], [0, Math.max(0, height - 8)],
      [Math.max(0, width - 8), Math.max(0, height - 8)],
    ];
    const buckets = new Map();
    blockOrigins.forEach(([ox, oy]) => {
      for (let y = oy; y < Math.min(oy + 8, height); y += 1) {
        for (let x = ox; x < Math.min(ox + 8, width); x += 1) {
          const [r, g, b] = pixel(x, y);
          const key = `${r >> 3},${g >> 3},${b >> 3}`;
          const bucket = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
          bucket.n += 1;
          bucket.r += r;
          bucket.g += g;
          bucket.b += b;
          buckets.set(key, bucket);
        }
      }
    });
    let best = null;
    buckets.forEach((bucket) => { if (!best || bucket.n > best.n) best = bucket; });
    const cornerGuess = best
      ? [Math.round(best.r / best.n), Math.round(best.g / best.n), Math.round(best.b / best.n)]
      : cornerColors[0];
    // Most-common-corner-colour only means "the backdrop" when the corners
    // agree. Four different corner colours are the rounded/clipped card the
    // clean-image checks exist to catch, and feeding that to the edge scan makes
    // every edge strip read as ~100% non-background. So when the corners
    // disagree, take the colour just inside the top edge, in the middle, which
    // is what the card paints there.
    let worstCorner = 0;
    for (let a = 0; a < cornerColors.length; a += 1) {
      for (let b = a + 1; b < cornerColors.length; b += 1) {
        for (let c = 0; c < 3; c += 1) {
          worstCorner = Math.max(worstCorner, Math.abs(cornerColors[a][c] - cornerColors[b][c]));
        }
      }
    }
    const background = worstCorner > TOL
      ? pixel(Math.floor(width / 2), Math.min(1, height - 1)).slice(0, 3)
      : cornerGuess;

    const differs = (px) => Math.abs(px[0] - background[0]) > TOL
      || Math.abs(px[1] - background[1]) > TOL
      || Math.abs(px[2] - background[2]) > TOL;
    const darker = (px) => (background[0] - px[0]) > TOL
      || (background[1] - px[1]) > TOL
      || (background[2] - px[2]) > TOL;

    // Fraction of a 2px edge strip whose pixels are not the background colour.
    const stripFraction = (side) => {
      let off = 0;
      let total = 0;
      if (side === 'top' || side === 'bottom') {
        const ys = side === 'top' ? [0, 1] : [height - 2, height - 1];
        ys.forEach((y) => {
          for (let x = 0; x < width; x += 1) {
            total += 1;
            if (differs(pixel(x, y))) off += 1;
          }
        });
      } else {
        const xs = side === 'left' ? [0, 1] : [width - 2, width - 1];
        xs.forEach((x) => {
          for (let y = 0; y < height; y += 1) {
            total += 1;
            if (differs(pixel(x, y))) off += 1;
          }
        });
      }
      return total ? off / total : 0;
    };

    // A straight 1–3px line of darker-than-background colour covering most of an
    // edge (a border or shadow rule, not a photo's natural edge).
    const lineAt = (side, offset) => {
      let dark = 0;
      let total = 0;
      if (side === 'top' || side === 'bottom') {
        const y = side === 'top' ? offset : height - 1 - offset;
        if (y < 0 || y >= height) return 0;
        for (let x = 0; x < width; x += 1) {
          total += 1;
          if (darker(pixel(x, y))) dark += 1;
        }
      } else {
        const x = side === 'left' ? offset : width - 1 - offset;
        if (x < 0 || x >= width) return 0;
        for (let y = 0; y < height; y += 1) {
          total += 1;
          if (darker(pixel(x, y))) dark += 1;
        }
      }
      return total ? dark / total : 0;
    };

    const sides = ['top', 'right', 'bottom', 'left'];
    const edge = Object.fromEntries(sides.map((side) => [side, stripFraction(side)]));
    let darkEdgeLine = false;
    let darkEdgeSide = null;
    sides.forEach((side) => {
      for (let offset = 0; offset < 3; offset += 1) {
        if (lineAt(side, offset) > 0.8) {
          darkEdgeLine = true;
          darkEdgeSide = darkEdgeSide ?? side;
        }
      }
    });

    // Fully background-coloured margin, counting inward from the outermost
    // row/column until a non-background pixel appears. Reported at 1× because
    // every capture is taken at 2×.
    let blankRows = 0;
    for (let y = height - 1; y >= 0; y -= 1) {
      let clean = true;
      for (let x = 0; x < width; x += 1) {
        if (differs(pixel(x, y))) { clean = false; break; }
      }
      if (!clean) break;
      blankRows += 1;
    }
    let blankCols = 0;
    for (let x = width - 1; x >= 0; x -= 1) {
      let clean = true;
      for (let y = 0; y < height; y += 1) {
        if (differs(pixel(x, y))) { clean = false; break; }
      }
      if (!clean) break;
      blankCols += 1;
    }

    return {
      width,
      height,
      transparentPx,
      cornerAlpha,
      cornerColors,
      background,
      edge,
      blankBottom: Math.round(blankRows / 2),
      blankRight: Math.round(blankCols / 2),
      darkEdgeLine,
      darkEdgeSide,
    };
  }, { b64: base64, type: mime });
}

// The rules for "this export is a clean picture of the card":
//   - a PNG must be fully opaque, corners included (no transparent or
//     rounded-off corners pasting as black on Edge/Windows),
//   - no edge strip may carry a border/shadow line,
//   - no more than 48px (at 1×) of dead background along the bottom or right
//     (`allowBlankRight` waives the right-hand band for a picture that IS a
//     left-aligned notice strip on a flat tint),
//   - the four corners must agree in colour (a rounded card on a different
//     backdrop reads as four different corner colours).
// Every message names the label and carries the measured numbers. All failures
// are collected so one image reports all of its problems, not just the first.
export function assertCleanImage(stats, { label, mime = 'image/jpeg', allowBlankRight = false } = {}) {
  const name = label ?? 'image';
  const problems = [];
  const pct = (value) => `${(value * 100).toFixed(1)}%`;

  if (/png/i.test(mime)) {
    if (stats.transparentPx !== 0) {
      problems.push(`${name}: PNG has ${stats.transparentPx} transparent pixel(s) (need 0)`);
    }
    if (stats.cornerAlpha.some((alpha) => alpha !== 255)) {
      problems.push(
        `${name}: PNG corner alpha is ${JSON.stringify(stats.cornerAlpha)} `
          + '(tl,tr,bl,br — need 255 at all four: the corners are rounded off or clipped)',
      );
    }
  }

  // A border or shadow is a LINE that covers the whole edge, so the edge strip
  // reads as ~100% non-background (darkEdgeLine below is the precise test for
  // it). A fraction well under that is content that legitimately reaches the
  // edge: the 週中 section-header bars (`--treasures` / `--ministry` /
  // `--living`) run edge to edge, which is 2.5–2.7% of a page-height edge, and
  // the 服務 sheet's grey table heads reach ~11%. A limit of 2% flagged every
  // one of those pages. 50% still catches any real edge line.
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const value = stats.edge?.[side] ?? 0;
    if (value >= 0.5) {
      problems.push(
        `${name}: ${side} edge strip is ${pct(value)} non-background (limit 50%) — `
          + 'a border or shadow line is in the picture',
      );
    }
  }
  if (stats.darkEdgeLine) {
    problems.push(
      `${name}: a dark 1–3px line runs along the ${stats.darkEdgeSide ?? 'edge'} `
        + `(background ${JSON.stringify(stats.background)}) — card border/shadow captured`,
    );
  }
  if (stats.blankBottom > 48) {
    problems.push(`${name}: ${stats.blankBottom}px of blank margin at the bottom at 1× (limit 48)`);
  }
  if (!allowBlankRight && stats.blankRight > 48) {
    problems.push(`${name}: ${stats.blankRight}px of blank margin at the right at 1× (limit 48)`);
  }

  const colors = stats.cornerColors ?? [];
  let worst = 0;
  for (let a = 0; a < colors.length; a += 1) {
    for (let b = a + 1; b < colors.length; b += 1) {
      for (let c = 0; c < 3; c += 1) {
        worst = Math.max(worst, Math.abs(colors[a][c] - colors[b][c]));
      }
    }
  }
  if (worst > 24) {
    problems.push(
      `${name}: the four corner colours differ by up to ${worst} (limit 24) — `
        + `${JSON.stringify(colors)}: the card sits on a different backdrop`,
    );
  }

  if (problems.length) assert.fail(problems.join('\n'));
  return stats;
}

/* ===================== XLSX reading ===================== */

// Unzips a workbook and returns its sheet XML plus the plain text a spreadsheet
// cell reader would recover. Enough to prove the export contains the week /
// person it is named after, without pulling in a full xlsx parser.
export async function readXlsx(filePath) {
  const JSZip = (await import('jszip')).default;
  const bytes = fs.readFileSync(filePath);
  assert.equal(bytes.subarray(0, 2).toString('latin1'), 'PK', `${path.basename(filePath)} is not a zip/xlsx`);
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files);
  const sheetFiles = names.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort();
  assert.ok(sheetFiles.length > 0, `${path.basename(filePath)} has no worksheets`);
  const sheets = [];
  for (const name of sheetFiles) {
    // eslint-disable-next-line no-await-in-loop
    const xml = await zip.file(name).async('string');
    const text = xml
      .replace(/<[^>]+>/g, '\n')
      .split('\n')
      .map((line) => line.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"))
      .filter((line) => line.trim())
      .join('\n');
    sheets.push({ name, xml, text });
  }
  const workbook = await zip.file('xl/workbook.xml').async('string');
  const sheetNames = [...workbook.matchAll(/<sheet[^>]*name="([^"]*)"/g)].map((m) => m[1]);
  return { names, sheets, sheetNames, text: sheets.map((sheet) => sheet.text).join('\n') };
}
