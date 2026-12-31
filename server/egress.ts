import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net, { type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import type { ProviderType } from '../src/shared/types.js';

export type DnsLookupFn = (hostname: string) => Promise<string[]>;

export interface EgressPolicy {
  /** Allowed URL protocols (default: ['http:', 'https:']). */
  allowedProtocols?: string[];
  /** Allow loopback targets (127.0.0.0/8, ::1, localhost). Default: false. */
  allowLoopback?: boolean;
  /** Allow private/RFC1918/ULA targets (10/8, 172.16/12, 192.168/16, fc00::/7). Default: false. */
  allowPrivate?: boolean;
  /** Optional explicit host / wildcard / IP / CIDR allowlist. If set (even empty array when requireAllowlist=true), target MUST match. */
  allowlist?: string[];
  /** If true, reject when allowlist is undefined or empty. */
  requireAllowlist?: boolean;
  /** Maximum redirect hops for safeFetch (default: 5). Set to 0 to disable following redirects. */
  maxRedirects?: number;
  /** Whether safeFetch follows 3xx redirects automatically after re-validating & re-pinning each hop (default: true). */
  followRedirects?: boolean;
  /** Whether redirects to a different origin are allowed (default: false for provider/API calls). */
  allowCrossOriginRedirect?: boolean;
  /** Optional provider type whose bound credentials were attached; stripped if redirect leaves bound origins. */
  boundProvider?: ProviderType;
  /** Optional custom DNS resolver (defaults to real OS dns.lookup(..., { all: true })). */
  lookupFn?: DnsLookupFn;
}

export interface ValidatedEgressTarget {
  url: URL;
  hostname: string;
  resolvedIps: string[];
  resolvedIp: string;
}

const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-goog-api-key',
]);

export function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const normalizedIp = extractMappedIpv4(ip) ?? ip;
  const [netStr, prefixStr] = cidr.split('/');
  if (!netStr || !prefixStr) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToInt(normalizedIp);
  const netInt = ipv4ToInt(netStr);
  if (ipInt === null || netInt === null) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

/**
 * Unwraps IPv4-mapped IPv6 addresses such as `::ffff:169.254.169.254` or `::ffff:7f00:1`.
 */
export function extractMappedIpv4(rawIp: string): string | null {
  const lower = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted && net.isIPv4(dotted[1])) {
    return dotted[1];
  }
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isCloudMetadataTarget(hostOrIp: string): boolean {
  const lower = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return false;

  if (
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog' ||
    lower === 'metadata' ||
    lower === 'instance-data' ||
    lower === '169.254.169.254' ||
    lower === 'fd00:ec2::254'
  ) {
    return true;
  }

  const ipv4 = extractMappedIpv4(lower) ?? (net.isIPv4(lower) ? lower : null);
  if (ipv4) {
    // 169.254.0.0/16 link-local / cloud metadata, plus 100.100.100.200 (Alibaba metadata)
    if (ipMatchesCidr(ipv4, '169.254.0.0/16') || ipv4 === '100.100.100.200') {
      return true;
    }
  }

  // IPv6 link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/i.test(lower)) {
    return true;
  }
  return false;
}

export function isLoopbackTarget(hostOrIp: string): boolean {
  const lower = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1' || lower === '::') {
    return true;
  }
  const ipv4 = extractMappedIpv4(lower) ?? (net.isIPv4(lower) ? lower : null);
  if (ipv4) {
    return ipMatchesCidr(ipv4, '127.0.0.0/8') || ipMatchesCidr(ipv4, '0.0.0.0/8');
  }
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const lower = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (isCloudMetadataTarget(lower) || isLoopbackTarget(lower)) return true;

  const ipv4 = extractMappedIpv4(lower) ?? (net.isIPv4(lower) ? lower : null);
  if (ipv4) {
    return (
      ipMatchesCidr(ipv4, '10.0.0.0/8') ||
      ipMatchesCidr(ipv4, '172.16.0.0/12') ||
      ipMatchesCidr(ipv4, '192.168.0.0/16') ||
      ipMatchesCidr(ipv4, '100.64.0.0/10') ||
      ipMatchesCidr(ipv4, '198.18.0.0/15') ||
      ipMatchesCidr(ipv4, '224.0.0.0/4') ||
      ipMatchesCidr(ipv4, '240.0.0.0/4')
    );
  }

  if (net.isIPv6(lower)) {
    // Unique local fc00::/7, multicast ff00::/8, unspecified ::
    if (/^f[cd][0-9a-f]{2}:/i.test(lower) || /^ff[0-9a-f]{2}:/i.test(lower) || lower === '::') {
      return true;
    }
  }
  return false;
}

export function hostMatchesAllowlistEntry(
  hostname: string,
  resolvedIps: string[],
  entry: string
): boolean {
  const cleanEntry = entry.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleanEntry) return false;

  if (cleanEntry.includes('/')) {
    return resolvedIps.length > 0 && resolvedIps.every((ip) => ipMatchesCidr(ip, cleanEntry));
  }
  if (net.isIP(cleanEntry) !== 0) {
    return (
      resolvedIps.length > 0 &&
      resolvedIps.every((ip) => {
        const mapped = extractMappedIpv4(ip) ?? ip.toLowerCase();
        return mapped === cleanEntry;
      })
    );
  }
  if (cleanEntry.startsWith('*.')) {
    const suffix = cleanEntry.slice(1);
    return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length;
  }
  return cleanHost === cleanEntry;
}

async function defaultDnsLookup(hostname: string): Promise<string[]> {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => r.address);
}

/**
 * Creates a Node `net.LookupFunction` that pins socket resolution strictly to the single
 * pre-validated IP address. Eliminates TOCTOU DNS rebinding between validation and socket connect,
 * while letting Node's `http`/`https`/`ws` stack preserve TLS SNI (`servername`), certificate
 * hostname validation, and the original `Host` header.
 */
export function createPinnedLookup(pinnedIp: string): LookupFunction {
  const cleanIp = pinnedIp.trim().replace(/^\[|\]$/g, '');
  const ipVersion = net.isIP(cleanIp);
  if (ipVersion !== 4 && ipVersion !== 6) {
    throw new Error(`Invalid pinned IP address "${pinnedIp}".`);
  }
  const family: 4 | 6 = ipVersion === 6 ? 6 : 4;

  return ((
    _hostname: string,
    optionsOrCallback:
      | number
      | { all?: boolean; family?: number }
      | ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void),
    maybeCallback?: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number
    ) => void
  ) => {
    const cb = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
    const opts = typeof optionsOrCallback === 'object' && optionsOrCallback !== null ? optionsOrCallback : undefined;
    if (!cb) return;
    if (opts?.all) {
      cb(null, [{ address: cleanIp, family }]);
    } else {
      cb(null, cleanIp, family);
    }
  }) as LookupFunction;
}

/**
 * Validates a hostname (with single server-side DNS resolution) against cloud metadata,
 * loopback/private policies, and an optional explicit host/CIDR allowlist.
 */
export async function validateEgressHost(
  rawHost: string,
  policy: EgressPolicy = {}
): Promise<{ hostname: string; resolvedIp: string; resolvedIps: string[] }> {
  const cleanHost = rawHost.trim().replace(/^\[|\]$/g, '');
  if (!cleanHost) {
    throw new Error('Target host is required.');
  }
  if (isCloudMetadataTarget(cleanHost)) {
    throw new Error(`Blocked cloud metadata target "${cleanHost}".`);
  }

  if (policy.requireAllowlist && (!policy.allowlist || policy.allowlist.length === 0)) {
    throw new Error(
      'Network allowlist is empty. Configure NET_CHECK_ALLOWLIST or add allowed hosts/CIDRs in Settings > MCP Tool Connector.'
    );
  }

  let resolvedIps: string[];
  if (net.isIP(cleanHost) !== 0) {
    resolvedIps = [cleanHost];
  } else {
    const lookup = policy.lookupFn ?? defaultDnsLookup;
    resolvedIps = await lookup(cleanHost);
    if (!resolvedIps || resolvedIps.length === 0) {
      throw new Error(`DNS lookup returned no addresses for "${cleanHost}".`);
    }
  }

  // Always block cloud metadata & link-local IPs regardless of allowlists or flags.
  for (const ip of resolvedIps) {
    if (isCloudMetadataTarget(ip)) {
      throw new Error(`Blocked egress: "${cleanHost}" resolved to cloud metadata/link-local IP "${ip}".`);
    }
  }

  const hasExplicitAllowlist = Array.isArray(policy.allowlist);
  const matchedByAllowlist = hasExplicitAllowlist
    ? policy.allowlist!.some((entry) => hostMatchesAllowlistEntry(cleanHost, resolvedIps, entry))
    : false;

  if (hasExplicitAllowlist && !matchedByAllowlist) {
    throw new Error(
      `Target "${cleanHost}" (${resolvedIps.join(', ')}) is not permitted by the configured allowlist.`
    );
  }

  // Enforce loopback & private/RFC1918 checks unless permitted by policy or matched explicitly by allowlist.
  for (const ip of resolvedIps) {
    if (isLoopbackTarget(ip) || isLoopbackTarget(cleanHost)) {
      if (!policy.allowLoopback && !matchedByAllowlist) {
        throw new Error(
          `Blocked egress: "${cleanHost}" resolved to loopback address "${ip}" which is disallowed by policy.`
        );
      }
      continue;
    }

    if (isPrivateOrReservedIp(ip)) {
      if (!policy.allowPrivate && !matchedByAllowlist) {
        throw new Error(
          `Blocked egress: "${cleanHost}" resolved to private/reserved address "${ip}" which is disallowed by policy.`
        );
      }
    }
  }

  return {
    hostname: cleanHost,
    resolvedIp: resolvedIps[0],
    resolvedIps,
  };
}

/**
 * Validates a full URL (protocol, no embedded credentials, DNS resolution, metadata/loopback/private guards).
 */
export async function validateEgressUrl(
  rawUrl: string,
  policy: EgressPolicy = {}
): Promise<ValidatedEgressTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  const allowedProtocols = policy.allowedProtocols ?? ['http:', 'https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Unsupported URL scheme "${parsed.protocol}". Allowed: ${allowedProtocols.join(', ')}.`
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials (user:pass@host) are not permitted.');
  }

  const { hostname, resolvedIp, resolvedIps } = await validateEgressHost(parsed.hostname, policy);
  return {
    url: parsed,
    hostname,
    resolvedIp,
    resolvedIps,
  };
}

// --- Strict Provider API Key Origin Binding ---

const DEFAULT_OPENAI_ORIGINS = ['https://api.openai.com'];
const DEFAULT_GEMINI_ORIGINS = ['https://generativelanguage.googleapis.com'];

function normalizeApprovedOrigins(defaults: string[], envVarValue: string | undefined): Set<string> {
  const origins = new Set<string>(defaults);
  for (const raw of parseCsvList(envVarValue)) {
    if (raw === '*' || raw.includes('*')) continue;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackTarget(u.hostname))) {
        continue;
      }
      origins.add(u.origin.toLowerCase());
    } catch {
      // Ignore malformed origin entries
    }
  }
  return origins;
}

export function isOriginBoundForProviderKey(
  provider: ProviderType,
  rawUrl: string
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const origin = parsed.origin.toLowerCase();

  if (provider === 'openai_compatible') {
    const allowed = normalizeApprovedOrigins(
      DEFAULT_OPENAI_ORIGINS,
      process.env.OPENAI_API_KEY_ALLOWED_ORIGINS
    );
    return allowed.has(origin);
  }

  if (provider === 'gemini_api' || provider === 'gemini_live') {
    const allowed = normalizeApprovedOrigins(
      DEFAULT_GEMINI_ORIGINS,
      process.env.GEMINI_API_ALLOWED_ORIGINS
    );
    return allowed.has(origin);
  }

  return false;
}

/**
 * Returns provider authentication headers ONLY when `targetUrl` matches an approved, bound origin
 * for that provider. Prevents cross-host API key leakage (e.g., never sending OPENAI_API_KEY
 * to arbitrary user-entered localServiceUrl endpoints).
 */
export function getBoundProviderHeaders(
  provider: ProviderType,
  targetUrl: string
): Record<string, string> {
  if (provider === 'openai_compatible') {
    const key = (process.env.OPENAI_API_KEY ?? '').trim();
    if (!key) return {};
    if (!isOriginBoundForProviderKey('openai_compatible', targetUrl)) {
      return {};
    }
    return { Authorization: `Bearer ${key}` };
  }

  if (provider === 'gemini_api' || provider === 'gemini_live') {
    const key = (process.env.GEMINI_API_KEY ?? '').trim();
    if (!key) return {};
    if (!isOriginBoundForProviderKey(provider, targetUrl)) {
      return {};
    }
    return { 'x-goog-api-key': key };
  }

  return {};
}

// --- DNS-Pinned HTTP/HTTPS Transport ---

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

async function serializeBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf-8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf-8');
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  return Buffer.from(String(body), 'utf-8');
}

async function pinnedHttpRequest(opts: {
  url: URL;
  hostname: string;
  pinnedIp: string;
  method: string;
  headers: Headers;
  body?: BodyInit | null;
  signal?: AbortSignal | null;
}): Promise<Response> {
  const { url, hostname, pinnedIp, method, headers, body, signal } = opts;

  if (signal?.aborted) {
    const reason = signal.reason;
    throw reason instanceof Error ? reason : new Error('Request aborted.');
  }

  const bodyBuf =
    method === 'GET' || method === 'HEAD' ? undefined : await serializeBody(body);

  const outHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    // Host is set explicitly from the validated URL so callers cannot spoof it
    if (key.toLowerCase() === 'host') return;
    outHeaders[key] = value;
  });
  outHeaders.Host = url.host;
  if (bodyBuf !== undefined && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    outHeaders['Content-Length'] = String(bodyBuf.byteLength);
  }

  const isHttps = url.protocol === 'https:';
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const pinnedLookup = createPinnedLookup(pinnedIp);
  const cleanPinnedIp = pinnedIp.trim().replace(/^\[|\]$/g, '');
  const sniHost = net.isIP(hostname) === 0 ? hostname : undefined;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;

    const reqOptions: https.RequestOptions = {
      protocol: url.protocol,
      host: cleanPinnedIp,
      hostname: cleanPinnedIp,
      port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: outHeaders,
      lookup: pinnedLookup,
      ...(isHttps
        ? {
            servername: sniHost,
            rejectUnauthorized: true,
            checkServerIdentity: sniHost
              ? (_connectHost, cert) => tls.checkServerIdentity(sniHost, cert)
              : undefined,
          }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      if (settled) return;
      settled = true;

      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else {
          respHeaders.set(k, v);
        }
      }

      const status = res.statusCode ?? 502;
      const statusText = res.statusMessage ?? '';

      const onAbortAfterHeaders = () => {
        res.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbortAfterHeaders, { once: true });
        res.once('close', () => signal.removeEventListener('abort', onAbortAfterHeaders));
        res.once('end', () => signal.removeEventListener('abort', onAbortAfterHeaders));
      }

      const responseBody =
        method === 'HEAD' || NULL_BODY_STATUSES.has(status)
          ? null
          : (Readable.toWeb(res) as unknown as BodyInit);

      if (responseBody === null) {
        res.resume();
      }

      resolve(
        new Response(responseBody, {
          status,
          statusText,
          headers: respHeaders,
        })
      );
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      const reason = signal?.reason;
      const err = reason instanceof Error ? reason : new Error('Request aborted.');
      req.destroy(err);
      reject(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      reject(err);
    });

    req.once('response', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

// --- Manual Redirect-Validated & DNS-Pinned Fetch ---

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  hostname: string;
  resolvedIp: string;
  pinnedIp: string;
  resolvedIps: string[];
  redirectCount: number;
}

/**
 * Executes an outbound HTTP(S) request with:
 * - Single server-side DNS resolution + metadata/private/loopback/allowlist checks per hop
 * - Socket-level IP pinning (`createPinnedLookup`) preserving TLS SNI and `Host` header (zero DNS rebind TOCTOU)
 * - Manual redirect handling with full re-validation & re-pinning on every redirect `Location`
 * - Automatic stripping of sensitive auth headers on cross-origin redirects & strict provider key origin binding
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  policy: EgressPolicy = {}
): Promise<SafeFetchResult> {
  const followRedirects = policy.followRedirects ?? true;
  const maxRedirects = Math.max(0, Math.min(10, policy.maxRedirects ?? 5));
  const allowCrossOriginRedirect = policy.allowCrossOriginRedirect ?? false;

  let currentUrl = rawUrl;
  let currentHeaders = new Headers(init.headers ?? {});
  let currentMethod = (init.method ?? 'GET').toUpperCase();
  let currentBody = init.body;
  let redirectCount = 0;

  // Resolve and validate the initial hop once
  let validated = await validateEgressUrl(currentUrl, policy);

  while (true) {
    // Enforce provider key binding on every hop: if target origin is not bound, strip credentials
    if (policy.boundProvider && !isOriginBoundForProviderKey(policy.boundProvider, validated.url.toString())) {
      currentHeaders.delete('authorization');
      currentHeaders.delete('x-goog-api-key');
    }

    const response = await pinnedHttpRequest({
      url: validated.url,
      hostname: validated.hostname,
      pinnedIp: validated.resolvedIp,
      method: currentMethod,
      headers: currentHeaders,
      body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
      signal: init.signal,
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return {
        response,
        finalUrl: validated.url.toString(),
        hostname: validated.hostname,
        resolvedIp: validated.resolvedIp,
        pinnedIp: validated.resolvedIp,
        resolvedIps: validated.resolvedIps,
        redirectCount,
      };
    }

    const location = response.headers.get('location');
    if (!location || !followRedirects) {
      return {
        response,
        finalUrl: validated.url.toString(),
        hostname: validated.hostname,
        resolvedIp: validated.resolvedIp,
        pinnedIp: validated.resolvedIp,
        resolvedIps: validated.resolvedIps,
        redirectCount,
      };
    }

    await response.body?.cancel().catch(() => {});

    if (redirectCount >= maxRedirects) {
      throw new Error(`Blocked egress: exceeded maximum redirect hops (${maxRedirects}).`);
    }

    let nextParsed: URL;
    try {
      nextParsed = new URL(location, validated.url);
    } catch {
      throw new Error(`Blocked egress: invalid redirect Location "${location}".`);
    }

    const originChanged = nextParsed.origin.toLowerCase() !== validated.url.origin.toLowerCase();
    if (originChanged && !allowCrossOriginRedirect) {
      throw new Error(
        `Blocked egress redirect: cross-origin redirect from ${validated.url.origin} to ${nextParsed.origin} is not permitted.`
      );
    }

    // Re-resolve, re-validate, and prepare the new pinned IP ONCE for the redirect hop
    const nextValidated = await validateEgressUrl(nextParsed.toString(), policy);

    if (originChanged) {
      const cleaned = new Headers();
      currentHeaders.forEach((value, key) => {
        if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
          cleaned.set(key, value);
        }
      });
      currentHeaders = cleaned;
    }

    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
    ) {
      currentMethod = 'GET';
      currentBody = undefined;
      currentHeaders.delete('content-length');
      currentHeaders.delete('content-type');
    }

    validated = nextValidated;
    currentUrl = nextValidated.url.toString();
    redirectCount += 1;
  }
}
