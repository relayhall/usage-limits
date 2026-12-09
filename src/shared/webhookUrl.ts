/**
 * Pure, browser-safe SSRF URL & IP syntax validation for optional per-budget
 * warning webhooks (design §6.4, N6). Kept free of Node built-in imports so
 * both the server and the browser editor share the same rules.
 */

export class WebhookUrlError extends Error {
  readonly code = 'BUDGET_INVALID_WEBHOOK';
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'WebhookUrlError';
  }
}

export const MAX_WEBHOOK_URL_LENGTH = 512;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

/** Parse strict dotted-quad IPv4 into an unsigned 32-bit integer, or null. */
export function parseIpv4Int(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function inIpv4Cidr(ip: number, network: number, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ip & mask) === (network & mask);
}

const ipv4Tuple = (a: number, b: number, c: number, d: number): number =>
  (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((c & 0xff) << 8) | (d & 0xff)) >>> 0;

const BLOCKED_IPV4_CIDRS: ReadonlyArray<[number, number]> = [
  [ipv4Tuple(0, 0, 0, 0), 8],       // 0.0.0.0/8 ("this network")
  [ipv4Tuple(10, 0, 0, 0), 8],      // 10.0.0.0/8 (RFC 1918)
  [ipv4Tuple(100, 64, 0, 0), 10],   // 100.64.0.0/10 (CGNAT RFC 6598)
  [ipv4Tuple(127, 0, 0, 0), 8],     // 127.0.0.0/8 (loopback)
  [ipv4Tuple(169, 254, 0, 0), 16],  // 169.254.0.0/16 (link-local & cloud metadata)
  [ipv4Tuple(172, 16, 0, 0), 12],   // 172.16.0.0/12 (RFC 1918)
  [ipv4Tuple(192, 0, 0, 0), 24],    // 192.0.0.0/24 (IETF protocol assignments)
  [ipv4Tuple(192, 0, 2, 0), 24],    // 192.0.2.0/24 (TEST-NET-1)
  [ipv4Tuple(192, 88, 99, 0), 24],  // 192.88.99.0/24 (6to4 relay)
  [ipv4Tuple(192, 168, 0, 0), 16],  // 192.168.0.0/16 (RFC 1918)
  [ipv4Tuple(198, 18, 0, 0), 15],   // 198.18.0.0/15 (benchmarking)
  [ipv4Tuple(198, 51, 100, 0), 24], // 198.51.100.0/24 (TEST-NET-2)
  [ipv4Tuple(203, 0, 113, 0), 24],  // 203.0.113.0/24 (TEST-NET-3)
  [ipv4Tuple(224, 0, 0, 0), 4],     // 224.0.0.0/4 (multicast)
  [ipv4Tuple(240, 0, 0, 0), 4],     // 240.0.0.0/4 (reserved / broadcast)
];

export function isBlockedIpv4Int(ip: number): boolean {
  return BLOCKED_IPV4_CIDRS.some(([net, prefix]) => inIpv4Cidr(ip, net, prefix));
}

/** Parse IPv6 address (with optional brackets and `%zone` id) into 16 bytes, or null. */
export function parseIpv6Bytes(raw: string): Uint8Array | null {
  let addr = raw.trim().replace(/^\[|\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);
  if (!addr || !addr.includes(':')) return null;

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Int(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  let hextets: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]);
    const right = parseSegmentList(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const full = parseSegmentList(addr);
    if (!full || full.length !== 8) return null;
    hextets = full;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (hextets[i] >>> 8) & 0xff;
    bytes[i * 2 + 1] = hextets[i] & 0xff;
  }
  return bytes;
}

export function isBlockedIpv6Bytes(bytes: Uint8Array): boolean {
  const allZeroPrefix10 = bytes.slice(0, 10).every((b) => b === 0);
  const allZeroPrefix12 = allZeroPrefix10 && bytes[10] === 0 && bytes[11] === 0;
  const allZeroAll = allZeroPrefix12 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0;
  const isLoopback = allZeroPrefix12 && bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 1;

  if (allZeroAll || isLoopback) return true; // ::/128, ::1/128

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (allZeroPrefix10 && bytes[10] === 0xff && bytes[11] === 0xff) {
    const v4 = ipv4Tuple(bytes[12], bytes[13], bytes[14], bytes[15]);
    return isBlockedIpv4Int(v4);
  }
  // ::/96 (deprecated IPv4-compatible IPv6)
  if (allZeroPrefix12) return true;

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    return true;
  }
  // 100::/64 (discard)
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((b) => b === 0)) {
    return true;
  }
  // 2001::/32 (Teredo), 2001:2::/48 (BMWG), 2001:db8::/32 (Documentation)
  if (bytes[0] === 0x20 && bytes[1] === 0x01) {
    if (bytes[2] === 0x00 && bytes[3] === 0x00) return true;
    if (bytes[2] === 0x00 && bytes[3] === 0x02 && bytes[4] === 0x00 && bytes[5] === 0x00) return true;
    if (bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  }
  // 2002::/16 (6to4 tunneling)
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    const embeddedV4 = ipv4Tuple(bytes[2], bytes[3], bytes[4], bytes[5]);
    return isBlockedIpv4Int(embeddedV4);
  }
  // fc00::/7 (Unique Local Address)
  if ((bytes[0] & 0xfe) === 0xfc) return true;
  // fe80::/10 (Link-local) and fec0::/10 (Site-local)
  if (bytes[0] === 0xfe && ((bytes[1] & 0xc0) === 0x80 || (bytes[1] & 0xc0) === 0xc0)) return true;
  // ff00::/8 (Multicast)
  if (bytes[0] === 0xff) return true;

  return false;
}

/** True when `ip` is a loopback, private, link-local, CGNAT, metadata, reserved, or unparseable IP. */
export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4Int(cleaned);
  if (v4 !== null) return isBlockedIpv4Int(v4);
  const v6 = parseIpv6Bytes(cleaned);
  if (v6 !== null) return isBlockedIpv6Bytes(v6);
  return true;
}

/**
 * Validate optional `webhookUrl` syntactically (must be `https://`, <= 512 chars,
 * non-localhost/internal hostname, no embedded credentials, no private/loopback/
 * link-local/CGNAT/metadata IP literals).
 */
export function validateWebhookUrlSyntax(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new WebhookUrlError('webhookUrl must be a string or null');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new WebhookUrlError(`webhookUrl must be at most ${MAX_WEBHOOK_URL_LENGTH} characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebhookUrlError('webhookUrl must be a valid HTTPS URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new WebhookUrlError('webhookUrl must use https://');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new WebhookUrlError('webhookUrl must not embed credentials');
  }
  const canonical = parsed.toString();
  if (canonical.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new WebhookUrlError(`webhookUrl must be at most ${MAX_WEBHOOK_URL_LENGTH} characters`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) {
    throw new WebhookUrlError('webhookUrl must include a hostname');
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new WebhookUrlError('webhookUrl must not target localhost or internal hostnames');
  }

  // If the hostname is an IPv4/IPv6 literal (or numeric literal normalized by URL), check CIDRs.
  if (host.includes(':') || /^\d+(\.\d+)*$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    if (isBlockedIpAddress(host)) {
      throw new WebhookUrlError('webhookUrl must not target loopback, private, link-local, CGNAT, or metadata IPs');
    }
  } else if (!host.includes('.')) {
    throw new WebhookUrlError('webhookUrl must target a public fully qualified domain name');
  }

  return canonical;
}
