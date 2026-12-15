import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ExcelFileWriter, buildXlsx, runSummary } from '../../src/index.ts';
import { CANARY, PIPELINE, ctx, sampleLedger, sampleResult, unzip } from './helpers.ts';

// The .xlsx builder and the local `excel` destination: a valid ZIP of SpreadsheetML
// parts, typed cells under the shared column rules, values that look like formulas kept
// as text, and files readable by the collector's user only.

describe('xlsx', () => {
  const result = sampleResult('plr_xlsxtest000001');
  const book = unzip(buildXlsx(result, runSummary(result, sampleLedger(result), PIPELINE)));

  it('has the workbook parts Excel needs', () => {
    expect([...book.keys()].sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']);
    expect(book.get('xl/workbook.xml')).toContain('<sheet name="Result"');
  });

  it('writes typed cells under the column rules', () => {
    const sheet = book.get('xl/worksheets/sheet1.xml')!;
    // Labels as the header, `(UTC)` on timestamps.
    expect(sheet).toContain('<t xml:space="preserve">Usage tier</t>');
    expect(sheet).toContain('<t xml:space="preserve">updated_at (UTC)</t>');
    expect(sheet).toContain('<c r="B2"><v>120</v></c>');
    expect(sheet).toContain('<c r="D2"><v>1200.5</v></c>');
    expect(sheet).toContain('<c r="E2" t="b"><v>1</v></c>');
    // 2026-12-01 is serial 46357; the timestamp carries its time of day.
    expect(sheet).toContain('<c r="F2" s="2"><v>46357</v></c>');
    expect(sheet).toMatch(/<c r="G2" s="3"><v>46357\.41666/);
    // Nulls are empty cells, not zeros or the word null.
    expect(sheet).not.toMatch(/r="C4"/);
  });

  it('keeps a value that looks like a formula as text', () => {
    const sheet = book.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).not.toContain('<f>');
    expect(sheet).toContain('<c r="A5" t="inlineStr"><is><t xml:space="preserve">=HYPERLINK(&quot;http://x&quot;)</t></is></c>');
  });

  it('keeps long decimals and wide integers exact as text', () => {
    const r = { ...result, columns: [{ name: 'd', type: 'DECIMAL(38,10)' }, { name: 'h', type: 'HUGEINT' }], rows: [['12345678901234567.1234567891', '123456789012345678901234']] };
    const sheet = unzip(buildXlsx(r, runSummary(r, sampleLedger(r), PIPELINE))).get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('12345678901234567.1234567891</t>');
    expect(sheet).toContain('123456789012345678901234</t>');
  });

  it('puts counts only on the Run sheet', () => {
    const run = book.get('xl/worksheets/sheet2.xml')!;
    expect(run).toContain('plr_xlsxtest000001');
    expect(run).not.toContain(CANARY);
  });

  it('writes the local file and latest.xlsx, readable by the owner only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xlsx-'));
    const receipt = await new ExcelFileWriter(dir).write(result, sampleLedger(result), ctx());
    expect(receipt).toMatchObject({ kind: 'excel', rows: 4, location: join(dir, 'support_load', '3', 'plr_xlsxtest000001.xlsx') });
    expect(statSync(receipt.location).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'support_load', '3', 'latest.xlsx'))).toEqual(readFileSync(receipt.location));
  });
});
