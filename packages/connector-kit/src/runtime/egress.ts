import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'

/**
 * Custom and AI-built connectors call URLs a person (or a model) typed. Before
 * each request, the host must resolve only to public addresses: no loopback,
 * private, link-local (cloud metadata), CGNAT, NAT64 or multicast ranges, and
 * HTTPS only. Built-in connectors call fixed provider hosts and skip the check.
 * A check before the request still leaves a gap: the name can resolve again to
 * another address when the socket connects (DNS rebinding). `egressLookup`
 * closes it by vetting the very addresses the connection uses.
 */
export type EgressPolicy = 'public-only' | 'any'

/** Name resolution, every address; tests pass a stub to play a rebinding DNS server. */
export type EgressResolver = (hostname: string, family?: number) => Promise<Array<{ address: string; family: number }>>

const systemResolver: EgressResolver = (hostname, family = 0) => lookup(hostname, { all: true, verbatim: true, family })

export class EgressError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EgressError'
  }
}

function ipv4Blocked(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

/** The eight 16-bit groups of an IPv6 address, or null when it does not parse. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, '')
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) {
    return null
  }
  const parse = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : [])
  const head = parse(halves[0]!)
  const tail = halves.length === 2 ? parse(halves[1]!) : []
  const fill = 8 - head.length - tail.length
  if (fill < 0 || (halves.length === 1 && fill !== 0)) {
    return null
  }
  const groups = [...head, ...Array<number>(fill).fill(0), ...tail]
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null
}

function ipv6Blocked(ip: string): boolean {
  const g = ipv6Groups(ip)
  if (!g) {
    return true
  }
  const embedded = () => `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`
  const zeroUpTo = (n: number) => g.slice(0, n).every((x) => x === 0)
  // :: and ::1, IPv4-mapped (::ffff:a.b.c.d) and the old IPv4-compatible form.
  if (zeroUpTo(7) && g[7]! <= 1) {
    return true
  }
  if (zeroUpTo(5) && (g[5] === 0xffff || g[5] === 0)) {
    return ipv4Blocked(embedded())
  }
  // NAT64 (64:ff9b::/96 and the local-use 64:ff9b:1::/48): a gateway turns these into
  // IPv4 connections, so they could reach the network the host sits in.
  if (g[0] === 0x64 && g[1] === 0xff9b && (g.slice(2, 6).every((x) => x === 0) || g[2] === 1)) {
    return true
  }
  const first = g[0]!
  // Unique local fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8.
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00
}

export function isBlockedAddress(ip: string): boolean {
  return isIP(ip) === 6 ? ipv6Blocked(ip) : ipv4Blocked(ip)
}

/**
 * A `dns.lookup` replacement for sockets (an undici `Agent`'s `connect.lookup`, or
 * `http.request`'s `lookup`): it resolves the name once and hands the socket only
 * addresses that passed the policy, so the connection cannot land on an address
 * the check never saw. IP literals skip lookups, so keep `assertEgressAllowed` too.
 */
export function egressLookup(policy: EgressPolicy, resolve: EgressResolver = systemResolver): LookupFunction {
  return (hostname, options, callback) => {
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : (options.family ?? 0)
    resolve(hostname, family).then(
      (addresses) => {
        if (!addresses.length || (policy === 'public-only' && addresses.some(({ address }) => isBlockedAddress(address)))) {
          const error = new EgressError(`Host resolves to a private or reserved address: ${hostname}`)
          callback(Object.assign(error, { code: 'EGRESS_BLOCKED' }), '', 0)
          return
        }
        if (options.all) {
          callback(null, addresses)
        } else {
          callback(null, addresses[0]!.address, addresses[0]!.family)
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 0)
    )
  }
}

export async function assertEgressAllowed(url: string, policy: EgressPolicy, resolve: EgressResolver = systemResolver): Promise<void> {
  if (policy === 'any') {
    return
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new EgressError(`Not a URL: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new EgressError(`Only HTTPS URLs are allowed: ${parsed.origin}`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new EgressError(`Host not allowed: ${host}`)
  }
  const addresses = isIP(host) ? [{ address: host }] : await resolve(host)
  if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new EgressError(`Host resolves to a private or reserved address: ${host}`)
  }
}
