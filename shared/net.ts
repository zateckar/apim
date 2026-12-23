/** IPv4 CIDR matching, used by the control plane's denied egress ranges and the data plane's
 *  trusted-proxy boundary (design sections 5.3 and 8.1). Real IPv6 literals never match — which is
 *  why `checkEgress` refuses an IPv6 literal host outright rather than admitting one past a range
 *  that could never have matched it. */

/**
 * `::ffff:10.89.1.1` is an ordinary IPv4 peer, not an IPv6 one.
 *
 * A dual-stack listener reports **every** IPv4 peer in this form, so treating it as an IPv6 literal
 * turned the whole trusted-proxy boundary off wherever a gateway sat behind a proxy — the operator
 * sets `TRUSTED_PROXY_CIDRS`, it matches nothing, and nothing says so. Found on the alpha
 * deployment: every access-log line named the proxy as the client, for real traffic, and with it
 * went `ipAllow`, `by: "ip"` rate limits and quotas, the client-certificate headers `trustedPeer`
 * gates, and the outbound `X-Forwarded-For` chain.
 *
 * Only the dotted form of RFC 4291 §2.5.5.2 is recognised. The all-hex spelling of the same address
 * (`::ffff:0a59:0101`) would need a full IPv6 parser, and no runtime in this system emits it — an
 * untested branch on a security boundary is worth less than the case it would cover.
 *
 * Out-of-range octets are left alone rather than stripped, so this never invents an address: a
 * caller that writes `::ffff:999.1.1.1` into a header gets a string that still fails to parse.
 */
export function canonicalIp(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (!mapped) return ip;
  const dotted = mapped[1]!;
  return dotted.split(".").every((octet) => Number(octet) <= 255) ? dotted : ip;
}

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // Digits only: `Number` also reads `1e1` and `0x7f`, and `1.0.0.1e1` is a name to a resolver.
    const n = /^\d{1,3}$/.test(part) ? Number(part) : 256;
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value >>> 0;
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const [network, bitsRaw] = cidr.split("/");
  // `10.0.0.0/` names no prefix length, and `Number("")` is 0: a range that holds every address.
  const bits = bitsRaw === "" ? NaN : Number(bitsRaw ?? "32");
  // The address is canonicalised and the CIDR is not: a rule is written by an operator, who writes
  // `10.89.1.0/24`, while the address arrives from a socket in whatever form the listener reports.
  const ipInt = ipv4ToInt(canonicalIp(ip));
  const netInt = ipv4ToInt(network ?? "");
  if (ipInt === null || netInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false;
  }
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

/**
 * An IPv6 address as its 16 bytes, or `null` for anything that is not one.
 *
 * Written because `denyCidrs` is IPv4-only and the egress check needs *some* verdict on an `AAAA`
 * answer: discarding those answers let `internal.example` resolve to `::1` and be reached, which is
 * the same hole `checkEgress` refuses an IPv6 literal to avoid. The parser is deliberately small —
 * it exists to answer "is this address inside one of the four ranges nothing may reach", not to be
 * a general IPv6 library.
 *
 * Accepts the `::` compressed form and the embedded-IPv4 tail (`::ffff:10.0.0.1`). A zone index
 * (`fe80::1%eth0`) is not accepted: a resolver does not emit one, and guessing at a form nothing
 * produces would be an untested branch on a security boundary.
 */
export function ipv6ToBytes(ip: string): Uint8Array | null {
  const text = ip.trim().toLowerCase();
  if (text.length === 0 || text.includes("%") || !text.includes(":")) return null;

  // An embedded IPv4 tail contributes the last four bytes; the rest is parsed as groups.
  let head = text;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const v4 = ipv4ToInt(maybeV4);
    if (v4 === null) return null;
    tail.push((v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff);
    head = text.slice(0, lastColon + 1) + "0:0";
  }

  const halves = head.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = groupsOf(halves[0] ?? "");
  const right = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  if (left === null || right === null) return null;

  const total = left.length + right.length;
  // Without `::` every group has to be written out; with it, at least one has to be elided.
  if (halves.length === 1 ? total !== 8 : total > 7) return null;
  const groups = [...left, ...new Array(8 - total).fill(0), ...right];

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = (groups[i]! >>> 8) & 0xff;
    bytes[i * 2 + 1] = groups[i]! & 0xff;
  }
  if (tail.length === 4) bytes.set(tail, 12);
  return bytes;
}

/**
 * The IPv4 host an IPv6 address only wraps, dotted: `::ffff:a.b.c.d` in either spelling, NAT64's
 * `64:ff9b::a.b.c.d` (RFC 6052), SIIT's `::ffff:0:a.b.c.d`, and the retired `::a.b.c.d`. A translator delivers the second to the
 * IPv4 address in it, so `64:ff9b::10.0.0.1` was a way past a denied `10.0.0.0/8` (review 2026-12-23,
 * slice 5). `::` and `::1` are IPv6 addresses of their own.
 */
export function mappedIpv4(bytes: Uint8Array): string | null {
  const zero = (from: number, to: number) => bytes.slice(from, to).every((byte) => byte === 0);
  const mapped = zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff;
  const nat64 = bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12);
  const translated = zero(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && zero(10, 12);
  const compatible = zero(0, 12) && !(zero(12, 15) && bytes[15]! <= 1);
  if (!mapped && !nat64 && !translated && !compatible) return null;
  return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
}

/**
 * The IPv6 ranges nothing may reach, named rather than configured.
 *
 * `denyCidrs` is the operator's IPv4 list and has no IPv6 equivalent, so these are stated here: they
 * are the ranges that are internal *by definition* rather than by one estate's topology, which is
 * what makes them safe to hard-code. Returns the range that matched, for the sentence the refusal
 * carries.
 */
export function internalIpv6Range(bytes: Uint8Array): string | null {
  const zeroes = bytes.every((byte) => byte === 0);
  if (zeroes) return "::/128 (unspecified)";
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return "::1/128 (loopback)";
  if ((bytes[0]! & 0xfe) === 0xfc) return "fc00::/7 (unique local)";
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return "fe80::/10 (link local)";
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return "fec0::/10 (site local)";
  return null;
}
