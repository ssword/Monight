// Generates the small scanned PDFs the OCR tests recognize with the real helper.
// Run: node scripts/generate-ocr-fixtures.mjs
// Needs Playwright's Chromium (npx playwright install chromium) and the Noto CJK and DejaVu fonts, to draw the pages.
// Output: src-tauri/tests/fixtures/ocr/. The files are committed; regenerate only together with the tests.
//
// Every page is invented text drawn here and rasterized at 200 dpi, like a scanner would. No page comes from a
// real document. JPEG output is not byte-identical between machines, so a regeneration shows as a diff.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const outputDirectory = resolve('src-tauri/tests/fixtures/ocr');
const DPI = 200;
const WIDTH = 1000; // px: a 5 inch wide page
const HEIGHT = 1333;
const POINTS_WIDTH = (WIDTH * 72) / DPI;
const POINTS_HEIGHT = (HEIGHT * 72) / DPI;

const LATIN = "'DejaVu Sans', 'Liberation Sans', sans-serif";
const HANS = "'Noto Sans CJK SC', sans-serif";
const HANT = "'Noto Sans CJK TC', sans-serif";

const STYLE = `
  html, body { margin: 0; background: #fff; }
  #sheet { position: relative; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; background: #fff; color: #111; font-family: ${LATIN}; }
  #content { position: absolute; left: 70px; top: 80px; width: 860px; transform-origin: 50% 40%; }
  h1 { font-size: 40px; margin: 0 0 30px; }
  p, div.line { font-size: 30px; line-height: 44px; margin: 0; white-space: nowrap; }
  .hans { font-family: ${HANS}; } .hant { font-family: ${HANT}; }
  table { border-collapse: collapse; width: 100%; font-size: 29px; }
  td { padding: 9px 0; } td.amount { text-align: right; width: 220px; }
  .cols { display: flex; gap: 90px; margin-top: 26px; } .cols div { width: 385px; } .cols p { white-space: normal; font-size: 28px; line-height: 40px; }
`;

/** `turn` physically turns the scanned pixels (90, 180 or 270 degrees clockwise), as a page fed in sideways is. */
async function raster(browser, body, { skew = 0, width = WIDTH, height = HEIGHT, turn = 0 } = {}) {
  const sideways = turn === 90 || turn === 270;
  const [outerWidth, outerHeight] = sideways ? [height, width] : [width, height];
  const shift = { 0: [0, 0], 90: [height, 0], 180: [width, height], 270: [0, width] }[turn];
  const page = await browser.newPage({
    viewport: { width: outerWidth, height: outerHeight },
    deviceScaleFactor: 1,
  });
  await page.setContent(
    `<style>${STYLE}</style><div id="outer" style="position:relative;overflow:hidden;width:${outerWidth}px;height:${outerHeight}px"><div id="sheet" style="position:absolute;left:0;top:0;transform-origin:0 0;transform:translate(${shift[0]}px,${shift[1]}px) rotate(${turn}deg);width:${width}px;height:${height}px"><div id="content" style="transform: rotate(${skew}deg); width:${width - 140}px">${body}</div></div></div>`,
  );
  const jpeg = await page.locator('#outer').screenshot({ type: 'jpeg', quality: 55 });
  await page.close();
  return jpeg;
}

function pdf(objects) {
  const chunks = [
    Buffer.from('%PDF-1.4\n% Monight OCR fixture; generated file, do not edit.\n', 'latin1'),
  ];
  const offsets = [];
  let length = chunks[0].length;
  for (const [index, object] of objects.entries()) {
    const head = Buffer.from(`${index + 1} 0 obj\n`, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object, 'latin1');
    offsets.push(length);
    chunks.push(head, body, tail);
    length += head.length + body.length + tail.length;
  }
  let trailer = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  trailer += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  trailer += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(trailer, 'latin1'));
  return Buffer.concat(chunks);
}

const rawStream = (dictionary, data) =>
  Buffer.concat([
    Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);

/**
 * A document of full-page scans. A page is { jpeg } or { jpeg, hiddenText } or { jpeg, note } or { blank: true }.
 * hiddenText is an invisible text layer as old scanners wrote it. note is a typed FreeText annotation.
 */
function scannedDocument(pages) {
  const objects = [null, null]; // catalog and page tree, filled in below
  const kids = [];
  const addObject = (object) => objects.push(object) && objects.length; // returns the new object number
  const font = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const page of pages) {
    const pageNumber = objects.length + 1;
    kids.push(`${pageNumber} 0 R`);
    const [pixelWidth, pixelHeight] = page.pixels ?? [WIDTH, HEIGHT];
    const [pointsWidth, pointsHeight] = page.points ?? [POINTS_WIDTH, POINTS_HEIGHT];
    const media = `/MediaBox [0 0 ${pointsWidth} ${pointsHeight.toFixed(2)}]${page.rotate ? ` /Rotate ${page.rotate}` : ''}`;
    if (page.blank) {
      objects.push(`<< /Type /Page /Parent 2 0 R ${media} >>`);
      continue;
    }
    const contentNumber = pageNumber + 1;
    const imageNumber = pageNumber + 2;
    let draw = `q ${pointsWidth} 0 0 ${pointsHeight.toFixed(2)} 0 0 cm /Im1 Do Q\n`;
    if (page.hiddenText) {
      draw += `BT 3 Tr /F1 12 Tf 30 400 Td (${page.hiddenText}) Tj ET\n`;
    }
    let annots = '';
    const extra = [];
    if (page.note) {
      const appearanceNumber = pageNumber + 3;
      annots = `/Annots [${pageNumber + 4} 0 R]`;
      const [x, y, w, h] = [30, 30, 300, 34];
      extra.push(
        rawStream(
          `/Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] /Resources << /Font << /F1 ${font} 0 R >> >>`,
          Buffer.from(
            `1 1 0.6 rg 0 0 ${w} ${h} re f 0 g BT /F1 16 Tf 6 11 Td (${page.note}) Tj ET`,
            'latin1',
          ),
        ),
        `<< /Type /Annot /Subtype /FreeText /Rect [${x} ${y} ${x + w} ${y + h}] /Contents (${page.note}) /DA (/Helv 16 Tf 0 g) /AP << /N ${appearanceNumber} 0 R >> /F 4 >>`,
      );
    }
    objects.push(
      `<< /Type /Page /Parent 2 0 R ${media} /Contents ${contentNumber} 0 R /Resources << /Font << /F1 ${font} 0 R >> /XObject << /Im1 ${imageNumber} 0 R >> >> ${annots} >>`,
    );
    objects.push(rawStream('', Buffer.from(draw, 'latin1')));
    objects.push(
      rawStream(
        `/Type /XObject /Subtype /Image /Width ${pixelWidth} /Height ${pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`,
        page.jpeg,
      ),
    );
    objects.push(...extra);
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  return pdf(objects);
}

const STATEMENT_ROWS = [
  ['03 Jan', 'Rope delivery', '1,250.00'],
  ['05 Jan', 'Lamp oil', '84.15'],
  ['09 Jan', 'Pier repairs', '19,275.36'],
  ['12 Jan', 'Harbour fees', '640.00'],
  ['15 Jan', 'Paint and brushes', '312.80'],
  ['21 Jan', 'Ferry timetable print', '57.25'],
  ['27 Jan', 'Net mending', '2,408.90'],
  ['30 Jan', 'Dock lighting', '7,115.45'],
];

const statementBody = `
  <h1>Harbour Account Statement</h1>
  <table>
    <tr><td><b>Date</b></td><td><b>Item</b></td><td class="amount"><b>Amount</b></td></tr>
    ${STATEMENT_ROWS.map(([date, item, amount]) => `<tr><td>${date}</td><td>${item}</td><td class="amount">${amount}</td></tr>`).join('')}
    <tr><td></td><td><b>Total due</b></td><td class="amount"><b>31,143.91</b></td></tr>
  </table>
  <div class="line" style="margin-top:40px; font-size:22px">Payment is due within thirty days of the statement date.</div>`;

const languagesBody = `
  <h1>Notice board</h1>
  <p>Monight reads scanned pages without a network.</p>
  <p class="hans">墨页阅读器可以识别扫描页面的文字。</p>
  <p class="hant">墨頁閱讀器可以識別掃描頁面的文字。</p>
  <p>Mixed line: harbour <span class="hans">港口</span> and <span class="hant">港口與燈塔</span> open today.</p>
  <p>Ferry departs at 08:30 from pier 4.</p>`;

const columnsBody = `
  <h1>Harbour Weekly</h1>
  <div class="cols">
    <div><p>The harbour master walked the east pier before dawn and counted every lantern along the wall. The night crew had trimmed the wicks and refilled the oil, so the lights burned steadily through the morning fog.</p></div>
    <div><p>Fishing boats left in a long line past the breakwater while gulls followed the nets toward open water and the tide began its slow turn against the sea wall. By noon the quay was quiet and the market stalls were closed.</p></div>
  </div>`;

const structureBody = `
  <p># Not a heading</p>
  <p>1. First item of nothing</p>
  <p>- dash line</p>
  <p>&gt; quoted line</p>
  <p>| left | right |</p>
  <p>* star line</p>
  <p>Total 12*3_4 [ref]</p>
  <p>---</p>`;

const shapesBody = `<div style="position:absolute;left:120px;top:140px;width:420px;height:420px;border-radius:210px;background:#4a6a8a"></div>
  <div style="position:absolute;left:320px;top:700px;width:450px;height:260px;background:#a67c52"></div>`;

/** Blurred loops that look a little like writing: the engine reads many characters, none surely. */
function scribbleBody() {
  let seed = 5;
  const next = (span) => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * span;
  };
  const [columns, rows, size] = [11, 6, 60];
  const paths = [];
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const x = 10 + column * (840 / columns);
      const y = 30 + row * (1040 / rows);
      const point = () => `${x + next(size)} ${y + next(size * 1.3)}`;
      for (let stroke = 0; stroke < 8; stroke += 1) {
        paths.push(`<path d="M${point()} Q${point()} ${point()}"/>`);
      }
    }
  }
  return `<svg width="860" height="1100" style="filter:blur(7px)" stroke="#111" stroke-width="6" fill="none">${paths.join('')}</svg>`;
}

const smudgedBody = `<style>#content { filter: blur(2.8px) contrast(0.45); } #content p { font-size: 17px; line-height: 24px; color: #777; }</style>
  <p>Harbour Account Statement, smudged copy.</p>
  <p>Rope delivery 1,250.00 Lamp oil 84.15 Pier repairs 19,275.36</p>
  <p>Harbour fees 640.00 Paint and brushes 312.80 Net mending 2,408.90</p>
  <p>Payment is due within thirty days of the statement date.</p>`;

const sparseBody = `<p>Pier 4 closed.</p>`;

// An A4 sheet scanned at 200 dpi, covered in print of about 6.5 pt: 18 px at that resolution.
const A4_PIXELS = [1654, 2339];
const A4_POINTS = [595.28, 841.89];
const smallPrintLines = [
  ['Terms of carriage for goods landed at the harbour warehouse.', '货物入库条款及仓储费用说明。'],
  ['Storage is charged per day after the third day of arrival.', '到货三日后按日计收仓储费。'],
  [
    'Perishable cargo must be collected within twenty four hours.',
    '易腐货物须在二十四小时内提取。',
  ],
  [
    'The harbour office is open from eight until five on weekdays.',
    '港务办公室工作日八点至五点开放。',
  ],
  ['Claims for damage must be made in writing before removal.', '货物损坏须在提货前书面提出索赔。'],
  ['Lamp oil and paint are stored apart from rope and canvas.', '灯油和油漆与绳索帆布分开存放。'],
  ['Ferry timetables are posted at pier four every Monday.', '渡轮时刻表每周一张贴于四号码头。'],
  ['A receipt is issued for every payment taken at the counter.', '柜台收款均出具收据。'],
];
const smallPrintBody = `<style>#content p, #content div.line { font-size: 10px; line-height: 16px; }</style>${[
  ...smallPrintLines,
  ...smallPrintLines,
  ...smallPrintLines,
  ...smallPrintLines,
  ...smallPrintLines,
  ...smallPrintLines,
]
  .map(([english, chinese]) => `<p>${english} <span class="hans">${chinese}</span></p>`)
  .join('')}`;

const plainBody = `
  <p>Fresh scanned sentence about lanterns.</p>
  <p>Second line stays below it.</p>`;

mkdirSync(outputDirectory, { recursive: true });
const browser = await chromium.launch();
try {
  // `node scripts/generate-ocr-fixtures.mjs scanned-orientations.pdf` writes only the named files, so a
  // new fixture does not rewrite the committed ones with different JPEG bytes.
  const only = process.argv.slice(2);
  const write = async (name, build) => {
    if (only.length > 0 && !only.includes(name)) return;
    const document = await build();
    writeFileSync(join(outputDirectory, name), document);
    console.log(`Wrote ${join(outputDirectory, name)} (${document.length} bytes)`);
  };
  await write('scanned-statement.pdf', async () =>
    scannedDocument([
      { jpeg: await raster(browser, statementBody) },
      { jpeg: await raster(browser, statementBody, { skew: 2 }) },
      { jpeg: await raster(browser, statementBody, { skew: 5 }) },
    ]),
  );
  await write('scanned-layouts.pdf', async () =>
    scannedDocument([
      { jpeg: await raster(browser, languagesBody) },
      { jpeg: await raster(browser, columnsBody) },
      { jpeg: await raster(browser, structureBody) },
    ]),
  );
  await write('scanned-special.pdf', async () =>
    scannedDocument([
      { blank: true },
      { jpeg: await raster(browser, shapesBody) },
      { jpeg: await raster(browser, plainBody), hiddenText: 'STALE-HIDDEN-LAYER old recognition' },
      { jpeg: await raster(browser, plainBody), note: 'TYPED-NOTE-MARKER' },
    ]),
  );
  // A scan stored at one pixel per point: a 3000 x 4000 point page box. At a fixed 200 dpi this would be
  // an 8333 x 11111 pixel bitmap.
  await write('scanned-huge-page.pdf', async () =>
    scannedDocument([
      {
        jpeg: await raster(browser, statementBody, { width: 3000, height: 4000 }),
        pixels: [3000, 4000],
        points: [3000, 4000],
      },
    ]),
  );
  // Pages 1-3 are upright scans shown turned by /Rotate; pages 4-6 are scans whose pixels are turned and
  // whose page box matches them, as a sheet fed in sideways is. Page 7 is a short line of text, turned.
  const sideways = (turn) => ({
    pixels: turn === 90 || turn === 270 ? [HEIGHT, WIDTH] : [WIDTH, HEIGHT],
    points:
      turn === 90 || turn === 270 ? [POINTS_HEIGHT, POINTS_WIDTH] : [POINTS_WIDTH, POINTS_HEIGHT],
  });
  await write('scanned-orientations.pdf', async () =>
    scannedDocument([
      { jpeg: await raster(browser, languagesBody), rotate: 90 },
      { jpeg: await raster(browser, languagesBody), rotate: 180 },
      { jpeg: await raster(browser, languagesBody), rotate: 270 },
      { jpeg: await raster(browser, statementBody, { turn: 90 }), ...sideways(90) },
      { jpeg: await raster(browser, statementBody, { turn: 180 }), ...sideways(180) },
      { jpeg: await raster(browser, statementBody, { turn: 270 }), ...sideways(270) },
      { jpeg: await raster(browser, sparseBody, { turn: 90 }), ...sideways(90) },
    ]),
  );
  // A smudged, noisy scan: it reads, but not surely enough to trust. Page 2 is clean and page 3 is blank.
  await write('scanned-doubtful.pdf', async () =>
    scannedDocument([
      { jpeg: await raster(browser, smudgedBody) },
      { jpeg: await raster(browser, statementBody) },
      { blank: true },
    ]),
  );
  await write('scanned-unreadable.pdf', async () =>
    scannedDocument([{ jpeg: await raster(browser, scribbleBody()) }]),
  );
  await write('scanned-small-print.pdf', async () =>
    scannedDocument([
      {
        jpeg: await raster(browser, smallPrintBody, { width: A4_PIXELS[0], height: A4_PIXELS[1] }),
        pixels: A4_PIXELS,
        points: A4_POINTS,
      },
    ]),
  );
} finally {
  await browser.close();
}
