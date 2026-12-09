// Policy match grammar. A pattern is `source[/ns[/dataset[#field]]]`.
// `*` matches within one component (any namespace path for the namespace
// component), `?` one character. Namespace components match by segment prefix,
// so a deny on `wh/HR/*` also covers `HR.PAYROLL`. Case-insensitive unless the
// pattern starts with `=`.

export interface FieldTarget {
  source: string;
  namespace: readonly string[];
  dataset: string;
  field?: string;
}

export interface CompiledPattern {
  raw: string;
  /** 1 source, 2 namespace, 3 dataset, 4 field; 0 for a pattern that only names sources by wildcard. */
  specificity: number;
  /** Tie-break among namespace-level patterns: longer paths are more specific. */
  nsLength: number;
  matches(target: FieldTarget): boolean;
}

function globToRegExp(glob: string, caseExact: boolean): RegExp {
  let re = '';
  for (const c of glob) {
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else re += c.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, caseExact ? 'u' : 'iu');
}

const isWild = (s: string | undefined): boolean => s === undefined || s === '*';

export function compilePattern(raw: string): CompiledPattern {
  const caseExact = raw.startsWith('=');
  const body = caseExact ? raw.slice(1) : raw;
  const hashAt = body.indexOf('#');
  const path = hashAt === -1 ? body : body.slice(0, hashAt);
  const fieldPart = hashAt === -1 ? undefined : body.slice(hashAt + 1);
  const parts = path.split('/');
  if (parts.length > 3 || parts.some((p) => p === '')) throw new Error(`invalid policy pattern: ${raw}`);
  const [sourcePart, nsPart, datasetPart] = parts;
  if (fieldPart !== undefined && parts.length !== 3) throw new Error(`field pattern needs source/ns/dataset: ${raw}`);

  const source = globToRegExp(sourcePart ?? '*', caseExact);
  const nsSegments = isWild(nsPart) ? null : nsPart!.split('.').map((s) => globToRegExp(s, caseExact));
  const dataset = isWild(datasetPart) ? null : globToRegExp(datasetPart!, caseExact);
  const field = isWild(fieldPart) ? null : globToRegExp(fieldPart!, caseExact);

  let specificity = isWild(sourcePart) ? 0 : 1;
  if (nsSegments) specificity = 2;
  if (dataset) specificity = 3;
  if (field) specificity = 4;

  return {
    raw,
    specificity,
    nsLength: nsSegments?.length ?? 0,
    matches(t) {
      if (!source.test(t.source)) return false;
      if (nsSegments) {
        if (t.namespace.length < nsSegments.length) return false;
        for (let i = 0; i < nsSegments.length; i++) if (!nsSegments[i]!.test(t.namespace[i]!)) return false;
      }
      if (dataset && !dataset.test(t.dataset)) return false;
      if (field) {
        if (t.field === undefined || !field.test(t.field)) return false;
      }
      return true;
    },
  };
}
