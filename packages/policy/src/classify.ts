import type { FieldClass, LogicalType } from '@ctx/protocol';

// Field classifier. Strong signals win; two medium signals classify;
// ambiguity resolves to the sensitive class.

export interface ClassifierInput {
  name: string;
  nativeType: string;
  logicalType: LogicalType;
  avgLength?: number | null;
  distinctRatio?: number | null;
  /** Candidate values seen in memory (top values or samples); never shipped by the classifier. */
  values?: readonly unknown[];
  override?: FieldClass;
}

export interface Classification {
  class: FieldClass;
  reasons: string[];
}

const NAME_STRONG: Array<[RegExp, FieldClass]> = [
  [/(^|_)(password|passwd|pwd|secret|api_?key|access_?key|private_?key|token|salt|hash)($|_)/i, 'secret'],
  [/(^|_)(e_?mail|email_?address|phone|mobile|ssn|social_security|passport|first_?name|last_?name|full_?name|dob|date_of_birth|birth_?date|tax_?id|national_id|ip_?address|ip)($|_)/i, 'pii.direct'],
  [/(^|_)(iban|card_?number|card|pan|cvv|bank_?account|routing)($|_)/i, 'financial'],
];

const NAME_MEDIUM: Array<[RegExp, FieldClass]> = [
  [/(^|_)(address|street|city|zip|postal_?code|postcode|lat|latitude|lon|lng|longitude|gender|age|birth_?year)($|_)/i, 'pii.indirect'],
  [/(^|_)(notes?|comments?|description|body|message|text|remarks?|free_?text|feedback)($|_)/i, 'free_text'],
  [/(^|_)(salary|income|balance)($|_)/i, 'financial'],
];

const VALUE_PATTERNS: Array<[RegExp | ((s: string) => boolean), FieldClass, string]> = [
  [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'pii.direct', 'email'],
  [/^\+?[0-9][0-9 ()-]{7,17}[0-9]$/, 'pii.direct', 'phone'],
  [/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/, 'financial', 'iban'],
  [(s) => /^[0-9]{13,19}$/.test(s) && luhn(s), 'financial', 'pan'],
  [/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/, 'secret', 'jwt'],
  [/^(AKIA|ASIA)[A-Z0-9]{16}$/, 'secret', 'cloud_key'],
  [/^(\d{1,3}\.){3}\d{1,3}$/, 'pii.direct', 'ipv4'],
];

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function matchValuePattern(value: string): { class: FieldClass; pattern: string } | undefined {
  for (const [p, cls, name] of VALUE_PATTERNS) {
    if (typeof p === 'function' ? p(value) : p.test(value)) return { class: cls, pattern: name };
  }
  return undefined;
}

const SENSITIVITY: FieldClass[] = ['secret', 'pii.direct', 'financial', 'pii.indirect', 'free_text', 'none'];
const mostSensitive = (a: FieldClass, b: FieldClass): FieldClass => (SENSITIVITY.indexOf(a) <= SENSITIVITY.indexOf(b) ? a : b);

export function classifyField(input: ClassifierInput): Classification {
  if (input.override) return { class: input.override, reasons: ['policy override'] };

  for (const [re, cls] of NAME_STRONG) {
    if (re.test(input.name)) return { class: cls, reasons: [`name:${cls}`] };
  }

  const values = (input.values ?? []).filter((v): v is string | number => v !== null && v !== undefined).map(String);
  if (values.length > 0) {
    const counts = new Map<FieldClass, number>();
    for (const v of values) {
      const hit = matchValuePattern(v.trim());
      if (hit) counts.set(hit.class, (counts.get(hit.class) ?? 0) + 1);
    }
    let strong: FieldClass | undefined;
    for (const [cls, n] of counts) if (n / values.length >= 0.2) strong = strong ? mostSensitive(strong, cls) : cls;
    if (strong) return { class: strong, reasons: [`values:${strong}`] };
  }

  const medium: Array<[FieldClass, string]> = [];
  for (const [re, cls] of NAME_MEDIUM) if (re.test(input.name)) medium.push([cls, `name:${cls}`]);
  if ((input.avgLength ?? 0) > 40) medium.push(['free_text', 'length']);
  if (['json', 'binary'].includes(input.logicalType) || /^(bytea|blob|variant|json|jsonb|object)$/i.test(input.nativeType)) {
    medium.push(['free_text', 'type']);
  }

  if (medium.length === 0) return { class: 'none', reasons: [] };
  // Unknown never relaxes: any medium signal toward a sensitive class classifies it.
  const cls = medium.map(([c]) => c).reduce(mostSensitive);
  return { class: cls, reasons: medium.map(([, r]) => r) };
}
