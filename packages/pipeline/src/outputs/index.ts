import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PipelineRunLedger, PipelineRunResult } from '@ctx/protocol';
import type { OutputWriter, WriteContext, WriteReceipt } from './destination.ts';

export * from './destination.ts';

/**
 * The `local` destination: result and ledger as JSON files under a directory in the
 * collector's state (`<dir>/<pipeline>/<version>/<run>.json`, plus `latest.json`),
 * readable by the collector's user only.
 */
export class LocalFileWriter implements OutputWriter {
  readonly kind = 'local' as const;
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  origins(): string[] {
    return [];
  }

  async write(result: PipelineRunResult, ledger: PipelineRunLedger, ctx: WriteContext): Promise<WriteReceipt> {
    const dir = join(this.dir, ctx.pipeline.id.replace(/^pl:/, ''), String(ctx.pipeline.version));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const body = `${JSON.stringify({ result, ledger }, null, 2)}\n`;
    const file = join(dir, `${result.run}.json`);
    await writeFile(file, body, { mode: 0o600 });
    const latest = join(dir, 'latest.json');
    await writeFile(`${latest}.tmp`, body, { mode: 0o600 });
    await rename(`${latest}.tmp`, latest);
    return { destination: 'local', kind: 'local', location: file, rows: result.rows.length };
  }
}

export * from './columns.ts';
export * from './guard.ts';
export * from './export.ts';
export * from './xlsx.ts';
export * from './blob.ts';
export * from './excel.ts';
export * from './sharepoint.ts';
export * from './sql-postgres.ts';
export * from './sql-sqlserver.ts';
export * from './powerbi.ts';
export * from './fabric.ts';
export * as azure from './azure/index.ts';
