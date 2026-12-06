import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as pdfLib from 'pdf-lib';
import { S28_LANGUAGE_FIELD, s28Column, s28YearText, s28FieldNames, s28Distributed, matchRow, buildS28Values, fillS28Pdf } from './s28Pdf.mjs';

const map = JSON.parse(readFileSync(new URL('./s28FormMap.json', import.meta.url), 'utf8'));
const template = readFileSync(new URL('../../public/forms/S-28_CH.pdf', import.meta.url));
const publication = (id, code, itemNumber, name = code) => ({ id, code, itemNumber, name });

test('s28Column places a month in the half-year block', () => {
  assert.deepEqual(s28Column('2026-09'), { col: 0, firstMonthOfHalf: true });
  assert.deepEqual(s28Column('2026-11'), { col: 2, firstMonthOfHalf: false });
  assert.deepEqual(s28Column('2026-12'), { col: 3, firstMonthOfHalf: false });
  // 1月/2月 belong to the block that started the previous September.
  assert.deepEqual(s28Column('2027-01'), { col: 4, firstMonthOfHalf: false });
  assert.deepEqual(s28Column('2027-03'), { col: 0, firstMonthOfHalf: true });
  assert.deepEqual(s28Column('2027-08'), { col: 5, firstMonthOfHalf: false });
  assert.throws(() => s28Column('2026-13'));
});

test('s28YearText prints the count month itself, not the block year', () => {
  assert.equal(s28YearText('2026-11'), '2026年11月');
  // The column belongs to the 2026/09 block, but the box says the count's own month.
  assert.equal(s28YearText('2027-01'), '2027年1月');
  assert.equal(s28YearText('2026-09'), '2026年9月');
  assert.throws(() => s28YearText('2026-13'));
});

test('s28FieldNames follows the form numbering', () => {
  assert.deepEqual(s28FieldNames(1, 0), {
    opening: '901_1_S28Value',
    received: '902_1_S28Value',
    onHand: '903_1_S28Value',
    calc: '904_1_S28Calc',
    prevOnHand: null,
  });
  assert.deepEqual(s28FieldNames(1, 2), {
    opening: null,
    received: '908_1_S28Value',
    onHand: '909_1_S28Value',
    calc: '910_1_S28Calc',
    prevOnHand: '906_1_S28Value',
  });
  assert.deepEqual(s28FieldNames(5, 5), {
    opening: null,
    received: '917_5_S28Value',
    onHand: '918_5_S28Value',
    calc: '919_5_S28Calc',
    prevOnHand: '915_5_S28Value',
  });
});

test('matchRow uses the 編號 first and the code second', () => {
  assert.equal(matchRow(publication(1, 'nwt', '5140'), map), 1);
  assert.equal(matchRow(publication(2, 'other-bible', '5100'), map), 3);
  assert.equal(matchRow(publication(3, 'other-brochure', '6600'), map), 67);
  // 所有其他公眾版雜誌 prints neither 編號 nor code.
  assert.equal(matchRow(publication(4, 'other-magazine', null), map), 97);
  // Never by name: 聖經 is both a 傳單 (T-30) and a row label elsewhere.
  assert.equal(matchRow(publication(5, 'T-30', '7130'), map), 12);
  // A 編號 whose row carries a different code does not win.
  assert.equal(matchRow(publication(6, 'nwtpkt', '5140'), map), 2);
  assert.equal(matchRow({ code: 'wcg', itemNumber: null, name: '鼓起勇氣' }, map), null);
  assert.equal(matchRow({ code: 'T-rlg', itemNumber: null, name: '傳單' }, map), null);
});

test('buildS28Values fills a counted row, an uncounted one as 0, and a missing one blank', () => {
  const publications = [
    publication(1, 'nwt', '5140', '新世界譯本'),
    publication(2, 'lff', '5445', '美好生命'),
    publication(3, 'wcg', null, '鼓起勇氣與上帝同行'),
    publication(4, 'other-magazine', null, '所有其他公眾版雜誌'),
    // In the catalogue, but no line in this count at all.
    publication(5, 'be', '5414', '課本'),
  ];
  const { values, skipped, unmatchedRows } = buildS28Values({
    month: '2026-11',
    map,
    publications,
    lines: [
      { publicationId: '1', opening: 0, received: 20, onHand: 19 },
      { publicationId: '2', opening: 4, received: 0, onHand: null },
      { publicationId: '3', opening: 0, received: 3, onHand: 3 },
      { publicationId: '4', opening: 1, received: 0, onHand: 0 },
    ],
  });
  // 2026-11 is column 2, so 原有 lands in the previous column's 現有.
  assert.equal(values['906_1_S28Value'], '0');
  assert.equal(values['908_1_S28Value'], '20');
  assert.equal(values['909_1_S28Value'], '19');
  assert.equal(values['910_1_S28Calc'], '1');
  // Uncounted is out of stock: 原有 carried over, 收 and 現有 0, 發 = 4 + 0 - 0.
  const uncounted = s28FieldNames(matchRow(publications[1], map), 2);
  assert.equal(values[uncounted.prevOnHand], '4');
  assert.equal(values[uncounted.received], '0');
  assert.equal(values[uncounted.onHand], '0');
  assert.equal(values[uncounted.calc], '4');
  // 所有其他公眾版雜誌.
  assert.equal(values['908_97_S28Value'], '0');
  assert.equal(values['909_97_S28Value'], '0');
  assert.equal(values['910_97_S28Calc'], '0');
  // The 年和月 boxes carry the count's own month.
  assert.equal(values['900_1_Text'], '2026年11月');
  assert.equal(values['900_2_Text'], '2026年11月');
  assert.equal(values[S28_LANGUAGE_FIELD], undefined, 'the language field is never touched');
  // No line at all: the row stays blank, exactly like the paper form.
  const blank = s28FieldNames(matchRow(publications[4], map), 2);
  assert.equal(values[blank.received], undefined);
  assert.equal(values[blank.prevOnHand], undefined);
  assert.equal(values[blank.onHand], undefined);
  assert.equal(values[blank.calc], undefined);
  assert.deepEqual(skipped, [{ code: 'wcg', name: '鼓起勇氣與上帝同行', reason: 'no-form-row', counted: true }]);
  assert.ok(!unmatchedRows.includes(1));
  assert.ok(!unmatchedRows.includes(97));
  assert.ok(unmatchedRows.includes(matchRow(publications[4], map)), 'a publication with no line leaves its row unmatched');
});

test('buildS28Values refuses a row claimed by two publications', () => {
  const publications = [publication(1, 'nwt', '5140', 'A'), publication(2, 'nwt', '5140', 'B')];
  const { values, skipped } = buildS28Values({
    month: '2026-09',
    map,
    publications,
    lines: [
      { publicationId: '1', opening: 0, received: 1, onHand: 1 },
      { publicationId: '2', opening: 0, received: 2, onHand: 2 },
    ],
  });
  assert.equal(values['901_1_S28Value'], undefined);
  assert.equal(values['902_1_S28Value'], undefined);
  assert.deepEqual(skipped.map((entry) => entry.reason), ['ambiguous-row', 'ambiguous-row']);
});

test('the 發 value mirrors the form script, which drops 原有 from row 93', () => {
  for (const [row, opening, received, onHand, expected] of [
    [1, 10, 5, 12, 3],
    [1, 10, 5, null, null],
    // A blank 原有 is 0 for column k>=1: the form only blanks on 收/現有.
    [1, null, 5, 12, -7],
    [92, 10, 5, 12, 3],
    [93, 10, 5, 3, 2],
    [97, 10, 5, 3, 2],
  ]) {
    assert.equal(s28Distributed({ row, col: 1, opening, received, onHand }), expected, `row ${row}`);
  }
  assert.equal(s28Distributed({ row: 92, col: 1, opening: null, received: 5, onHand: 3 }), 2);
});

test('fillS28Pdf writes the values into the real form and keeps it fillable', async () => {
  const lines = [
    { publicationId: '1', opening: 0, received: 20, onHand: 19, publication: publication(1, 'nwt', '5140', '新世界譯本') },
  ];
  const bytes = await fillS28Pdf({ templateBytes: template, month: '2026-11', lines, map, PDFLib: pdfLib });
  assert.deepEqual(bytes.missingFields, []);
  const filled = await pdfLib.PDFDocument.load(bytes);
  const text = (name) => filled.getForm().getTextField(name).getText();
  assert.equal(text('900_1_Text'), '2026年11月');
  assert.equal(text('900_2_Text'), '2026年11月');
  assert.equal(text('906_1_S28Value'), '0');
  assert.equal(text('908_1_S28Value'), '20');
  assert.equal(text('909_1_S28Value'), '19');
  assert.equal(text('910_1_S28Calc'), '1');
  assert.equal(text(S28_LANGUAGE_FIELD), '繁體中文');
  // The header keeps an appearance of its own: pdf-lib cannot draw 年月 with a
  // WinAnsi font, so the value alone would show an empty box.
  for (const name of ['900_1_Text', '900_2_Text']) {
    const widget = filled.getForm().getTextField(name).acroField.getWidgets()[0];
    assert.ok(widget.getAppearances()?.normal, `${name} has no appearance stream`);
  }
  assert.equal(filled.getPageCount(), 2);
  // Not flattened: the fields are still there, read-only calc ones included.
  assert.ok(filled.getForm().getFields().length > 1000);
});
