// Egress for result writers (rule R12). A writer sends result bodies to the origins it
// was configured with and to nothing else: its `fetch` is wrapped so that any other
// URL (a redirect target, a Location header from a long-running operation, a mistake
// in a path) is refused before a byte goes out. Token requests use the credential's
// own fetch and carry no result.

export class DestinationEgressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DestinationEgressError';
  }
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;

/** True for http(s) origins on the local machine: emulators and test fakes. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK.test(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * True when `host` is one of `forbidden` or a subdomain of one. The collector passes
 * the control plane's host and the product's own domain: no result goes there.
 */
export function hostForbidden(host: string, forbidden: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return forbidden.some((f) => {
    const d = f.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    return d !== '' && (h === d || h.endsWith(`.${d}`));
  });
}

/**
 * A `fetch` that only reaches `origins` and never follows a redirect, so a body cannot
 * be replayed to another host.
 */
export function guardedFetch(origins: readonly string[], fetchImpl: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  const allowed = new Set(origins.map((o) => new URL(o).origin));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!allowed.has(url.origin)) throw new DestinationEgressError(`refusing to send to ${url.origin}: not this destination's host`);
    if (url.protocol !== 'https:' && !isLoopbackOrigin(url.origin)) throw new DestinationEgressError(`refusing plain http to ${url.origin}`);
    const res = await fetchImpl(input, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel();
      throw new DestinationEgressError(`${url.origin} answered with a redirect; destinations do not follow redirects`);
    }
    return res;
  }) as typeof fetch;
}
