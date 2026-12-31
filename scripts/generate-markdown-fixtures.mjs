// Generates the small PDFs the Markdown Rendition tests convert with the real helper.
// Run: node scripts/generate-markdown-fixtures.mjs
// Output: src-tauri/tests/fixtures/markdown/. The files are committed; regenerate only together with the tests.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const outputDirectory = resolve('src-tauri/tests/fixtures/markdown');

function pdf(objects) {
  const offsets = [];
  let contents = '%PDF-1.4\n% Monight Markdown fixture; generated file, do not edit.\n';
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(contents, 'latin1'));
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(contents, 'latin1');
  contents += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  contents += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  contents += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(contents, 'latin1');
}

function stream(contents, extra = '') {
  return `<< /Length ${Buffer.byteLength(contents, 'latin1')}${extra} >>\nstream\n${contents}\nendstream`;
}

const text = (font, size, x, y, value) => `BT /${font} ${size} Tf ${x} ${y} Td (${value}) Tj ET\n`;

// Page 1: header, heading, paragraph, list, footer and page number.
const page1 =
  text('F1', 9, 72, 760, 'Quarterly Report Confidential header') +
  text('F2', 24, 72, 700, 'Harbour Overview') +
  text(
    'F1',
    11,
    72,
    660,
    'The harbour handled steady traffic through the quarter and the crews finished the survey early.',
  ) +
  text('F1', 11, 72, 620, '- Dredging finished on schedule') +
  text('F1', 11, 72, 600, '- Lighting was replaced on the east pier') +
  text('F1', 11, 72, 580, '- Ferry timetables were published') +
  text('F1', 9, 72, 40, 'Confidential footer') +
  text('F1', 9, 300, 24, '1');

// Page 2: a ruled table.
const rows = [
  ['Item', 'Units', 'Amount'],
  ['Rope', '12', '36.00'],
  ['Lamps', '4', '80.00'],
  ['Paint', '9', '54.50'],
];
let page2 = text('F2', 18, 72, 720, 'Cost Summary');
rows.forEach((row, r) => {
  const y = 670 - r * 24;
  [72, 230, 330].forEach((x, c) => {
    page2 += text(r === 0 ? 'F2' : 'F1', 11, x + 6, y, row[c]);
  });
});
for (let r = 0; r <= rows.length; r += 1) page2 += `72 ${682 - r * 24} m 430 ${682 - r * 24} l S\n`;
for (const x of [72, 230, 330, 430]) page2 += `${x} 682 m ${x} ${682 - rows.length * 24} l S\n`;
page2 += text('F1', 9, 300, 24, '2');

// Page 3: text with an annotation and a picture. Neither may reach the Markdown.
const page3 =
  text('F2', 18, 72, 720, 'Field Notes') +
  text('F1', 11, 72, 680, 'Tidal readings were steady at the north gauge.') +
  'q 120 0 0 120 72 520 cm /Im1 Do Q\n' +
  text('F1', 9, 300, 24, '3');

// Page 4: an image-only page, as a scanner produces. It needs OCR.
const grey = Buffer.alloc(64 * 64);
for (let i = 0; i < grey.length; i += 1) grey[i] = (i * 7) % 251;
const scan = grey.toString('latin1');
const smallGrey = Buffer.alloc(8 * 8, 0x80).toString('latin1');

const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 11 0 R /F2 12 0 R >> >> >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R /Resources << /Font << /F1 11 0 R /F2 12 0 R >> >> >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 9 0 R /Resources << /Font << /F1 11 0 R /F2 12 0 R >> /XObject << /Im1 14 0 R >> >> /Annots [13 0 R 15 0 R] >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 10 0 R /Resources << /XObject << /Im2 16 0 R >> >> >>',
  stream(page1),
  stream(page2),
  stream(page3),
  stream('q 612 0 0 792 0 0 cm /Im2 Do Q\n'),
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  '<< /Type /Annot /Subtype /Text /Rect [400 700 420 720] /Contents (Reviewer remark ANNOTATION-MARKER) /Name /Note >>',
  stream(
    smallGrey,
    ' /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8',
  ),
  '<< /Type /Annot /Subtype /FreeText /Rect [72 400 300 440] /Contents (Typed note FREETEXT-MARKER) /DA (/Helv 12 Tf 0 g) >>',
  stream(
    scan,
    ' /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8',
  ),
];

mkdirSync(outputDirectory, { recursive: true });
writeFileSync(join(outputDirectory, 'mixed-report.pdf'), pdf(objects));
console.log(`Wrote ${join(outputDirectory, 'mixed-report.pdf')}`);
