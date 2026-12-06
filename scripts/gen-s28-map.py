#!/usr/bin/env python3
"""Generate app/lib/s28FormMap.json from the official S-28-CH form.

The row labels are read from the form's own geometry: every widget row (row index
taken from the field name, e.g. 902_17_S28Value -> row 17) is paired with the text
lines whose vertical centre sits inside that row's widget box, inside the label zone
left of the first data column.  Per-LINE spans are used, never blocks: a block merges
the section headings (教導工具箱, 書籍, 冊子, 表格, 公眾版雜誌, 聖經) into the rows
around them, which would hand those headings to the wrong row.

    pip install pymupdf          # geometry (required)
    pip install pypdf            # optional: verifies the calc fields are read-only

    python3 scripts/gen-s28-map.py

Writes app/lib/s28FormMap.json and prints a row,itemNumber,code,name table.  Exits
non-zero when any widget row is missing its label, so a bad parse fails loudly.
"""
import json
import re
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / 'public/forms/S-28_CH.pdf'
OUT = ROOT / 'app/lib/s28FormMap.json'

ROWS = range(1, 98)
LABEL_RIGHT = 181.0  # first data column starts at x=181.5
CODE_LEFT = 140.0    # the ◌◌code◌◌ line sits at x≈150
NUMBER_RIGHT = 40.0  # the 編號 column sits at x≈21
CODE_CHARS = re.compile(r'[A-Za-z0-9][A-Za-z0-9.\-]*')


def text_lines(page):
    lines = []
    for block in page.get_text('dict')['blocks']:
        for line in block.get('lines', []):
            text = ''.join(span['text'] for span in line['spans']).strip()
            if not text:
                continue
            x0, y0, x1, y1 = line['bbox']
            lines.append({'text': text, 'x0': x0, 'x1': x1, 'y0': y0, 'y1': y1})
    return lines


def widget_rows(page):
    """{row: {'y0','y1','numbers'}} for the 19 data widgets of each row."""
    rows = {}
    for widget in page.widgets():
        match = re.match(r'^(\d{3})_(\d+)_S28(?:Value|Calc)$', widget.field_name or '')
        if not match:
            continue
        number = int(match.group(1))
        if not 901 <= number <= 919:
            continue
        row = rows.setdefault(int(match.group(2)), {'y0': [], 'y1': [], 'numbers': set()})
        row['y0'].append(widget.rect.y0)
        row['y1'].append(widget.rect.y1)
        row['numbers'].add(number)
    for row in rows.values():
        row['y0'], row['y1'] = min(row['y0']), max(row['y1'])
    return rows


def label_of(lines, box, row, problems):
    item_number = code = name = None
    for line in lines:
        centre = (line['y0'] + line['y1']) / 2
        if not box['y0'] - 0.5 <= centre <= box['y1'] + 0.5 or line['x0'] >= LABEL_RIGHT:
            continue
        if line['x1'] <= NUMBER_RIGHT and line['text'].isdigit():
            item_number = line['text']
        elif line['x0'] >= CODE_LEFT:
            found = CODE_CHARS.search(line['text'])
            if found:
                code = found.group(0)
        elif '◌' in line['text']:
            problems.append(f'row {row}: section heading inside the row box: {line["text"]!r}')
        elif name is None:
            name = line['text']
        else:
            problems.append(f'row {row}: more than one label line: {name!r} / {line["text"]!r}')
    return item_number, code, name


def main():
    if not PDF.exists():
        sys.exit(f'missing {PDF}')
    doc = pymupdf.open(PDF)
    labels, problems = {}, []
    for page in doc:
        lines = text_lines(page)
        for row, box in widget_rows(page).items():
            item_number, code, name = label_of(lines, box, row, problems)
            labels[row] = {'row': row, 'itemNumber': item_number, 'code': code, 'name': name}

    for row in ROWS:
        if row not in labels:
            problems.append(f'row {row}: no widget row found')
        elif not labels[row]['name']:
            problems.append(f'row {row}: no label line matched')
    if problems:
        print('\n'.join(problems), file=sys.stderr)
        sys.exit(f'{len(problems)} problem(s); refusing to write {OUT.name}')

    rows = [labels[row] for row in ROWS]
    OUT.write_text(json.dumps({'rows': rows}, ensure_ascii=False, indent=2) + '\n')

    print('row,itemNumber,code,name')
    for entry in rows:
        print(f'{entry["row"]},{entry["itemNumber"] or ""},{entry["code"] or ""},{entry["name"]}')
    print(f'\n{len(rows)} rows -> {OUT.relative_to(ROOT)}')
    print('periodical rows 93-97 (the calculator drops the 原有 term for row >= 93):')
    for entry in rows[92:]:
        print(f'  {entry["row"]}: {entry["code"] or "(none)"} {entry["name"]}')

    try:
        from pypdf import PdfReader
    except ImportError:
        print('\npypdf not installed, skipped the read-only check of the calc fields')
        return
    fields = {}
    pending = list(PdfReader(PDF).trailer['/Root']['/AcroForm']['/Fields'])

    def walk(nodes):
        for node in nodes:
            yield node
            yield from walk(node.get('/Kids', []))

    for field in walk(pending):
        if field.get('/T'):
            fields[str(field['/T'])] = field
    for row in ROWS:
        for number in range(904, 920, 3):
            name = f'{number}_{row}_S28Calc'
            if name not in fields:
                sys.exit(f'{name} missing from the form')
            if not int(fields[name].get('/Ff', 0)) & 1:
                sys.exit(f'{name} is not read-only; the form changed')
    print(f'calc fields are read-only for all {len(rows)} rows')


if __name__ == '__main__':
    main()
