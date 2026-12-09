import { matchValuePattern } from './classify.ts';

// Driver error strings can echo literals from the failing query or row.
// scrubLiterals removes quoted strings, long numbers and anything that looks like
// a value pattern before the message reaches a log, task result or console.
export function scrubLiterals(message: string): string {
  return message
    .replace(/'(?:[^']|'')*'/g, "'?'")
    .replace(/"(?:[^"\\]|\\.)*"/g, (m) => (/^"[A-Za-z_][A-Za-z0-9_$.]*"$/.test(m) ? m : '"?"'))
    .replace(/\b\d{5,}\b/g, '?')
    .split(/(\s+)/)
    .map((tok) => (matchValuePattern(tok.replace(/[.,;:()]+$/, '')) ? '?' : tok))
    .join('');
}
