import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import { outputSlug, runSummary } from './columns.ts';
import type { OutputWriter, WriteContext, WriteReceipt } from './destination.ts';
import { buildXlsx } from './xlsx.ts';

// The `excel` destination: the result as an .xlsx workbook in a directory on this
// collector (`<dir>/<pipeline>/<version>/<run>.xlsx`, plus `latest.xlsx`), readable by
// the collector's user only. For a SharePoint or OneDrive folder, see sharepoint.ts.

export class ExcelFileWriter implements OutputWriter {
  readonly kind = 'excel' as const;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  origins(): string[] {
    return [];
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const dir = join(this.dir, outputSlug(ctx.pipeline.id), String(ctx.pipeline.version));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const body = buildXlsx(result, runSummary(result, ledger, ctx.pipeline));
    const file = join(dir, `${result.run}.xlsx`);
    await writeFile(file, body, { mode: 0o600 });
    const latest = join(dir, 'latest.xlsx');
    await writeFile(`${latest}.tmp`, body, { mode: 0o600 });
    await rename(`${latest}.tmp`, latest);
    return { destination: 'excel', kind: 'excel', location: file, rows: result.rows.length };
  }
}
