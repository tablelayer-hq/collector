import { crc32, deflateRawSync } from 'node:zlib';
import type { PipelineRunResult } from '@ctx/protocol';
import { cellValue, outputColumns, type OutputColumn, type RunSummary } from './columns.ts';

// A result as an Excel workbook (.xlsx, Office Open XML), built here without a library:
// a sheet `Result` with the labels as a bold header row and one row per result row, and
// a sheet `Run` with the run's counts. The console's download builds its workbook from
// the results store with the same column rules (columns.ts):
//
// - integer, double: numbers; a HUGEINT past 2^53 is text, so no digit is lost;
// - decimal: a number up to 15 significant digits (what a double keeps), else text;
// - boolean: TRUE/FALSE; date: a date cell (yyyy-mm-dd); timestamp: a date-time cell in
//   UTC (Excel has no zones), `(UTC)` added to the header;
// - text and json: inline strings, never formulas, so a value starting with `=` stays text.

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

// Characters XML 1.0 cannot carry are dropped; Excel keeps at most 32,767 per cell.
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g;
const esc = (s: string) => s.replace(INVALID_XML, '').slice(0, 32_767).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function colRef(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Excel's serial day number (1900 system) for an ISO date or timestamp, in UTC; null when it does not parse. */
function serial(iso: string): number | null {
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T00:00:00Z` : iso.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms / 86_400_000 + 25_569 : null;
}

// Style ids in styles.xml: 0 plain, 1 bold header, 2 date, 3 date-time.
const STYLE = { plain: 0, header: 1, date: 2, datetime: 3 } as const;

const text = (ref: string, s: string, style: number = STYLE.plain) => `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${esc(s)}</t></is></c>`;

function cell(ref: string, raw: string | number | boolean | null, col: OutputColumn): string {
  const v = cellValue(raw, col);
  if (v === null) return '';
  switch (col.type) {
    case 'integer':
    case 'double':
      return typeof v === 'number' && Number.isFinite(v) ? `<c r="${ref}"><v>${v}</v></c>` : text(ref, String(v));
    case 'decimal': {
      // A double keeps 15 significant digits; a longer decimal stays text.
      const digits = String(v).replace(/^-/, '').replace('.', '').replace(/^0+/, '').replace(/0+$/, '');
      const n = Number(v);
      return Number.isFinite(n) && digits.length <= 15 ? `<c r="${ref}"><v>${n}</v></c>` : text(ref, String(v));
    }
    case 'boolean':
      return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
    case 'date':
    case 'timestamp': {
      const d = serial(String(v));
      return d === null ? text(ref, String(v)) : `<c r="${ref}" s="${col.type === 'date' ? STYLE.date : STYLE.datetime}"><v>${d}</v></c>`;
    }
    default:
      return text(ref, String(v));
  }
}

function sheet(header: string[], rows: string[][], widths: number[]): string {
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.min(60, Math.max(8, w + 2))}" customWidth="1"/>`).join('');
  const head = `<row r="1">${header.map((h, i) => text(`${colRef(i)}1`, h, STYLE.header)).join('')}</row>`;
  const body = rows.map((cells, r) => `<row r="${r + 2}">${cells.join('')}</row>`).join('');
  return `${XML_HEADER}<worksheet xmlns="${NS}" xmlns:r="${REL_NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${head}${body}</sheetData></worksheet>`;
}

/** The workbook's bytes. `summary` fills the `Run` sheet with counts and status only. */
export function buildXlsx(result: PipelineRunResult, summary: RunSummary): Uint8Array {
  const columns = outputColumns(result);
  const header = columns.map((c) => (c.type === 'timestamp' ? `${c.title} (UTC)` : c.title));
  const rows = result.rows.map((row, r) => columns.map((c, i) => cell(`${colRef(i)}${r + 2}`, row[i] ?? null, c)));
  const widths = columns.map((c, i) => Math.max(header[i]!.length, ...result.rows.slice(0, 200).map((row) => String(row[i] ?? '').length), c.type === 'timestamp' ? 19 : 0));
  const runRows: Array<[string, string | number]> = [
    ['pipeline', summary.pipeline],
    ['version', summary.version],
    ['run', summary.run],
    ['status', summary.status],
    ['rows', summary.rows],
    ['warnings', summary.warnings],
    ['started (UTC)', summary.startedAt],
    ['finished (UTC)', summary.finishedAt],
  ];
  const runSheet = sheet(
    ['field', 'value'],
    runRows.map(([k, v], r) => [text(`A${r + 2}`, k), typeof v === 'number' ? `<c r="B${r + 2}"><v>${v}</v></c>` : text(`B${r + 2}`, v)]),
    [14, 40],
  );
  return zip([
    ['[Content_Types].xml', `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${XML_HEADER}<workbook xmlns="${NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Result" sheetId="1" r:id="rId1"/><sheet name="Run" sheetId="2" r:id="rId2"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_NS}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL_NS}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${XML_HEADER}<styleSheet xmlns="${NS}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ['xl/worksheets/sheet1.xml', sheet(header, rows, widths)],
    ['xl/worksheets/sheet2.xml', runSheet],
  ]);
}

/** A ZIP archive (deflate, fixed timestamps so the same workbook gives the same bytes). */
export function zip(entries: Array<[string, string | Uint8Array]>): Uint8Array {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // 1980-01-01 00:00, the earliest DOS date.
  const time = 0;
  const date = (0 << 9) | (1 << 5) | 1;
  for (const [name, content] of entries) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const fileName = Buffer.from(name, 'utf8');
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(fileName.length, 26);
    head.writeUInt16LE(0, 28);
    local.push(head, fileName, packed);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(date, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(packed.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(fileName.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, fileName);
    offset += head.length + fileName.length + packed.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, ...central, end]));
}
