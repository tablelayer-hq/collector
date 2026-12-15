import { createHmac } from 'node:crypto';

// Storage Shared Key authorization (the account key). Used against Azurite in
// development and CI; an install uses the managed identity instead, and the collector
// accepts an account key only for a destination marked as an emulator on loopback.
// https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key

export interface SharedKey {
  account: string;
  /** Base64 account key. */
  key: string;
}

/** Azurite's documented development account. Not a secret: it is published with the emulator. */
export const AZURITE_ACCOUNT: SharedKey = { account: 'devstoreaccount1', key: 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==' };

/** The Authorization header value for a request; `headers` must already hold x-ms-date and x-ms-version. */
export function sharedKeyAuthorization(cred: SharedKey, method: string, url: URL, headers: Record<string, string>): string {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const length = h['content-length'];
  const stringToSign = [
    method.toUpperCase(),
    h['content-encoding'] ?? '',
    h['content-language'] ?? '',
    // Since version 2015-02-21 a zero length is signed as empty.
    length && length !== '0' ? length : '',
    h['content-md5'] ?? '',
    h['content-type'] ?? '',
    '', // Date: x-ms-date is used instead
    h['if-modified-since'] ?? '',
    h['if-match'] ?? '',
    h['if-none-match'] ?? '',
    h['if-unmodified-since'] ?? '',
    h['range'] ?? '',
    canonicalHeaders(h) + canonicalResource(cred.account, url),
  ].join('\n');
  const sig = createHmac('sha256', Buffer.from(cred.key, 'base64')).update(stringToSign, 'utf8').digest('base64');
  return `SharedKey ${cred.account}:${sig}`;
}

function canonicalHeaders(h: Record<string, string>): string {
  return Object.keys(h)
    .filter((k) => k.startsWith('x-ms-'))
    .sort()
    .map((k) => `${k}:${h[k]!.replace(/\s+/g, ' ').trim()}\n`)
    .join('');
}

function canonicalResource(account: string, url: URL): string {
  // The path as sent (encoded); an emulator's path already starts with the account name.
  let out = `/${account}${url.pathname}`;
  const params = new Map<string, string[]>();
  for (const [k, v] of url.searchParams) (params.get(k.toLowerCase()) ?? params.set(k.toLowerCase(), []).get(k.toLowerCase())!).push(v);
  for (const k of [...params.keys()].sort()) out += `\n${k}:${params.get(k)!.sort().join(',')}`;
  return out;
}
