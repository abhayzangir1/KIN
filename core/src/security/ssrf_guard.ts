// ============================================================================
// KIN SECURITY: SHARED SSRF, LOOPBACK & IPv4/IPv6 NORMALIZATION GUARD
// Single authoritative module for IPv4/IPv6 parsing, metadata host detection,
// loopback verification, and SSRF IP blocking across Egress, Browser, OAuth,
// and ToolGateway.
// ============================================================================

export function normalizeHostname(rawHostname: string): string {
  return (rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export function parseIpv6Hextets(raw: string): number[] | null {
  if (!raw.includes(':')) return null;
  let s = raw.toLowerCase();
  const lastColon = s.lastIndexOf(':');
  const tail = lastColon >= 0 ? s.slice(lastColon + 1) : '';
  if (tail.includes('.')) {
    const octets = tail.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
    if (octets.length !== 4 || !octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const t of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
      out.push(parseInt(t, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const groups = parseGroup(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseGroup(halves[0]);
  const right = parseGroup(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function extractEmbeddedIpv4FromIpv6(host: string): string | null {
  const hextets = parseIpv6Hextets(host);
  if (!hextets) return null;
  const isIpv4Mapped = hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
  const isIpv4Compatible = hextets.slice(0, 6).every((h) => h === 0) && (hextets[6] !== 0 || hextets[7] > 1);
  if (!isIpv4Mapped && !isIpv4Compatible) return null;
  const hi = hextets[6];
  const lo = hextets[7];
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function decodeIpv6Mapped(host: string): string {
  if (!host.startsWith('::ffff:')) return host;
  const rem = host.slice('::ffff:'.length);
  if (rem.includes('.')) return rem;
  const parts = rem.split(':');
  if (parts.length === 2) {
    const high = parseInt(parts[0], 16);
    const low = parseInt(parts[1], 16);
    if (!Number.isNaN(high) && !Number.isNaN(low) && high >= 0 && high <= 0xffff && low >= 0 && low <= 0xffff) {
      return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
    }
  }
  return rem;
}

export function isBlockedIpv4(ip: string, options?: { allowLoopback?: boolean }): boolean {
  const allowLoopback = Boolean(options?.allowLoopback);
  const parts = ip.split('.').map((p) => (p.length > 0 && /^\d+$/.test(p) ? Number(p) : NaN));
  if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return false;
  }
  if (parts[0] === 0 || parts[0] === 10 || parts[0] >= 224) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  if (!allowLoopback && parts[0] === 127) return true;
  return false;
}

export function isMetadataServiceHost(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (!host) return false;
  if (
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host === 'instance-data' ||
    host.endsWith('.metadata.google.internal') ||
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'fd00:ec2::254'
  ) {
    return true;
  }
  if (/^169\.254\./.test(host)) return true;
  if (host.includes(':')) {
    const embedded = extractEmbeddedIpv4FromIpv6(host);
    if (embedded && (/^169\.254\./.test(embedded) || embedded === '100.100.100.200')) return true;
  }
  return false;
}

export function isLoopbackHost(rawHost: string): boolean {
  let host = normalizeHostname(rawHost);
  if (!host) return false;
  // Reject IPv6 zone IDs on loopback checks
  if (host.includes('%')) return false;

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }

  if (host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0') {
    return false;
  }

  if (host.includes(':')) {
    const hextets = parseIpv6Hextets(host);
    if (!hextets) return false;
    if (hextets.every((h) => h === 0)) return false;
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
    const isIpv4Mapped = hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
    if (!isIpv4Mapped) return false;
    const embedded = extractEmbeddedIpv4FromIpv6(host);
    if (!embedded) return false;
    host = embedded;
  }

  const parts = host.split('.').map((p) => (p.length > 0 && /^\d+$/.test(p) ? Number(p) : NaN));
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return parts[0] === 127;
  }

  return false;
}

export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  let host = normalizeHostname(rawHostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host.includes(':')) {
    const hextets = parseIpv6Hextets(host);
    if (!hextets) return true;
    if (hextets.every((h) => h === 0)) return true; // ::
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true; // ::1
    if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) return true; // 64:ff9b::/96
    const embedded = extractEmbeddedIpv4FromIpv6(host);
    if (embedded) {
      host = embedded;
    } else {
      return false;
    }
  }
  if (host === '::1' || host === '::' || /^0\./.test(host) || host === '0.0.0.0') return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)) return true;
  if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(host)) return true;
  return false;
}

export function isBlockedSsrfHostOrIp(
  rawHost: string,
  options?: { allowLoopback?: boolean; rejectObfuscatedIps?: boolean }
): boolean {
  const allowLoopback = Boolean(options?.allowLoopback);
  const rejectObfuscatedIps = Boolean(options?.rejectObfuscatedIps);
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (host.includes('%')) return true;

  if (
    isMetadataServiceHost(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }

  if (!allowLoopback && (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1')) {
    return true;
  }

  if (rejectObfuscatedIps) {
    if (/^[0-9]+$/.test(host)) {
      const num = Number(host);
      if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
        const decoded = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
        if (isBlockedIpv4(decoded, { allowLoopback: false })) return true;
      }
      return true;
    }
    if (/^0x[0-9a-f]+$/i.test(host) || /^0[0-7]+\./.test(host) || /\.0[0-7]+/.test(host) || /^0[0-7]+$/.test(host)) {
      return true;
    }
  }

  if (host.includes(':')) {
    const hextets = parseIpv6Hextets(host);
    if (!hextets) {
      return true;
    }
    if (hextets.every((h) => h === 0)) return true; // ::
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return !allowLoopback; // ::1
    if ((hextets[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((hextets[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) return true; // 64:ff9b::/96
    const embedded = extractEmbeddedIpv4FromIpv6(host);
    if (embedded) {
      if (embedded === '100.100.100.200' || embedded === '169.254.169.254') return true;
      if (isBlockedIpv4(embedded, { allowLoopback })) return true;
    }
    return false;
  }

  return isBlockedIpv4(host, { allowLoopback });
}

export function isBlockedSsrfIp(ip: string): boolean {
  const clean = normalizeHostname(ip).split('%')[0];
  if (!clean) return true;
  if (clean === 'localhost' || clean === '0.0.0.0') {
    return true;
  }
  return isBlockedSsrfHostOrIp(clean, { allowLoopback: false });
}
