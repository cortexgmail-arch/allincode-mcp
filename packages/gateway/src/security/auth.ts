import {
  ERROR_CODES,
  type McpToolAnnotations,
  type ReadOnlyOverrides
} from "@allincode/shared";
import { sha256Bytes } from "../crypto/vault.js";

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex"
};

/**
 * Applies mandatory HTTP security headers to every outgoing response.
 */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export function jsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers
  });
}

/**
 * Constant-time token comparison using SHA-256 digests (normalizes length to 32 bytes)
 * and byte-by-byte XOR accumulation.
 */
export async function verifyTokenSecret(
  candidateToken: string | null | undefined,
  expectedToken: string | undefined
): Promise<boolean> {
  if (!candidateToken || !expectedToken) {
    return false;
  }
  const candidate = candidateToken.trim();
  const expected = expectedToken.trim();
  if (candidate.length === 0 || expected.length === 0) {
    return false;
  }

  const [candidateDigest, expectedDigest] = await Promise.all([
    sha256Bytes(candidate),
    sha256Bytes(expected)
  ]);

  let diff = 0;
  for (let i = 0; i < candidateDigest.byteLength; i++) {
    diff |= candidateDigest[i]! ^ expectedDigest[i]!;
  }
  return diff === 0;
}

/**
 * Constant-time `Authorization: Bearer <token>` check.
 */
export async function verifyBearerToken(
  authorizationHeader: string | null,
  expectedToken: string | undefined
): Promise<boolean> {
  if (!authorizationHeader || !expectedToken) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) {
    return false;
  }
  return verifyTokenSecret(match[1], expectedToken);
}

/**
 * Authenticates an MCP client request via `Authorization: Bearer <token>` header
 * OR `?token=<token>` query parameter (for MCP hosts such as Gemini/web clients
 * that do not expose a custom Bearer header input field).
 */
export async function verifyMcpClientAuth(
  request: Request,
  expectedToken: string | undefined
): Promise<boolean> {
  const authHeader = request.headers.get("Authorization");
  if (authHeader) {
    return verifyBearerToken(authHeader, expectedToken);
  }
  try {
    const queryToken = new URL(request.url).searchParams.get("token");
    if (queryToken) {
      return verifyTokenSecret(queryToken, expectedToken);
    }
  } catch {
    return false;
  }
  return false;
}

export type EndpointValidationResult =
  | { ok: true; url: URL }
  | { ok: false; code: typeof ERROR_CODES.SSRF_BLOCKED; reason: string };

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function isBlockedIpv4(octets: [number, number, number, number]): string | null {
  const [a, b] = octets;
  if (a === 0) return "0.0.0.0/8 (unspecified network)";
  if (a === 10) return "10.0.0.0/8 (RFC1918 private)";
  if (a === 100 && b >= 64 && b <= 127) return "100.64.0.0/10 (carrier-grade NAT)";
  if (a === 127) return "127.0.0.0/8 (loopback)";
  if (a === 169 && b === 254) return "169.254.0.0/16 (link-local / metadata)";
  if (a === 172 && b >= 16 && b <= 31) return "172.16.0.0/12 (RFC1918 private)";
  if (a === 192 && b === 168) return "192.168.0.0/16 (RFC1918 private)";
  if (a >= 224 && a <= 239) return "224.0.0.0/4 (multicast)";
  if (a >= 240) return "240.0.0.0/4 (reserved / broadcast)";
  return null;
}

function expandIpv6Hextets(rawHost: string): number[] | null {
  let host = rawHost;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two hextets.
  const lastColon = host.lastIndexOf(":");
  if (lastColon !== -1 && host.includes(".")) {
    const v4Part = host.slice(lastColon + 1);
    const v4 = parseIpv4Octets(v4Part);
    if (!v4) {
      return null;
    }
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) {
      return [];
    }
    const groups = side.split(":");
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) {
        return null;
      }
      nums.push(Number.parseInt(g, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right || left.length + right.length >= 8) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(host: string): string | null {
  const h = expandIpv6Hextets(host);
  if (!h) {
    return "unparseable IPv6 address";
  }
  const h0 = h[0]!;
  const h1 = h[1]!;
  const h2 = h[2]!;
  const h3 = h[3]!;
  const h4 = h[4]!;
  const h5 = h[5]!;
  const h6 = h[6]!;
  const h7 = h[7]!;

  const allZeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
  if (allZeroPrefix && h5 === 0 && h6 === 0 && h7 === 0) {
    return ":: (unspecified IPv6)";
  }
  if (allZeroPrefix && h5 === 0 && h6 === 0 && h7 === 1) {
    return "::1 (loopback IPv6)";
  }
  // IPv4-mapped IPv6 (::ffff:0:0/96) blocked unconditionally
  if (allZeroPrefix && h5 === 0xffff) {
    return "::ffff:0:0/96 (IPv4-mapped IPv6)";
  }
  // Link-local fe80::/10
  if ((h0 & 0xffc0) === 0xfe80) {
    return "fe80::/10 (IPv6 link-local)";
  }
  // Unique local address fc00::/7
  if ((h0 & 0xfe00) === 0xfc00) {
    return "fc00::/7 (IPv6 unique local)";
  }
  // Multicast ff00::/8
  if ((h0 & 0xff00) === 0xff00) {
    return "ff00::/8 (IPv6 multicast)";
  }
  // NAT64 well-known prefix 64:ff9b::/96 with blocked embedded IPv4
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    const embedded: [number, number, number, number] = [
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff
    ];
    const reason = isBlockedIpv4(embedded);
    if (reason) {
      return `64:ff9b::/96 NAT64 embedding ${reason}`;
    }
  }
  return null;
}

export interface EndpointValidationOptions {
  /**
   * DEV ONLY: Permits `http://127.0.0.1:*` for local integration testing against
   * the Phase 2 `mcp-proxy` pipeline. Disabled by default.
   */
  allowLoopbackDev?: boolean;
}

/**
 * Validates that an upstream connector URL is a public HTTPS endpoint (SSRF guardrail).
 */
export function validateEndpointUrl(
  rawUrl: string,
  options?: EndpointValidationOptions
): EndpointValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: ERROR_CODES.SSRF_BLOCKED,
      reason: "Endpoint URL is not a valid absolute URL."
    };
  }

  // Outbound HTTPS-443 long-poll channel (never performs outbound fetch; zero SSRF surface).
  if (
    parsed.protocol === "poll:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    /^[a-z0-9][a-z0-9._-]{0,62}$/i.test(parsed.hostname)
  ) {
    return { ok: true, url: parsed };
  }

  // Explicit dev-only opt-in strictly for http://127.0.0.1:* (no credentials, no other private hosts).
  if (
    options?.allowLoopbackDev === true &&
    parsed.protocol === "http:" &&
    parsed.hostname === "127.0.0.1" &&
    parsed.username === "" &&
    parsed.password === ""
  ) {
    return { ok: true, url: parsed };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      code: ERROR_CODES.SSRF_BLOCKED,
      reason: `Endpoint protocol '${parsed.protocol}' is blocked; HTTPS is required.`
    };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      code: ERROR_CODES.SSRF_BLOCKED,
      reason: "Embedded URL credentials are not allowed; use encrypted auth headers."
    };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const normalizedHost = rawHost.replace(/\.+$/, "");
  if (normalizedHost.length === 0) {
    return {
      ok: false,
      code: ERROR_CODES.SSRF_BLOCKED,
      reason: "Endpoint hostname is empty."
    };
  }

  if (
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost.endsWith(".local") ||
    normalizedHost === "metadata" ||
    normalizedHost === "metadata.google.internal"
  ) {
    return {
      ok: false,
      code: ERROR_CODES.SSRF_BLOCKED,
      reason: `Hostname '${normalizedHost}' is blocked.`
    };
  }

  // IPv6 literal (WHATWG URL keeps brackets around IPv6 hostnames)
  if (normalizedHost.startsWith("[") && normalizedHost.endsWith("]")) {
    const bareIpv6 = normalizedHost.slice(1, -1);
    const reason = isBlockedIpv6(bareIpv6);
    if (reason) {
      return {
        ok: false,
        code: ERROR_CODES.SSRF_BLOCKED,
        reason: `IPv6 address blocked: ${reason}.`
      };
    }
    return { ok: true, url: parsed };
  }

  if (normalizedHost.includes(":")) {
    const reason = isBlockedIpv6(normalizedHost);
    if (reason) {
      return {
        ok: false,
        code: ERROR_CODES.SSRF_BLOCKED,
        reason: `IPv6 address blocked: ${reason}.`
      };
    }
    return { ok: true, url: parsed };
  }

  const ipv4 = parseIpv4Octets(normalizedHost);
  if (ipv4) {
    const reason = isBlockedIpv4(ipv4);
    if (reason) {
      return {
        ok: false,
        code: ERROR_CODES.SSRF_BLOCKED,
        reason: `IPv4 address blocked: ${reason}.`
      };
    }
  }

  return { ok: true, url: parsed };
}

export const READ_ONLY_PREFIXES = [
  "get_",
  "list_",
  "search_",
  "read_",
  "describe_"
] as const;

export const READ_ONLY_EXACT_NAMES = new Set<string>([
  "fs_tree",
  "fs_read",
  "search_code",
  "verify_project",
  "job_logs",
  "job_list"
]);

function matchesToolPattern(toolName: string, pattern: string): boolean {
  if (pattern.endsWith("*")) {
    return toolName.startsWith(pattern.slice(0, -1));
  }
  return toolName === pattern;
}

/**
 * Deterministic Default-Deny gate for per-connector `read_only = 1` enforcement.
 * Evaluation order:
 * 1. `overrides.deny` -> false (deny always wins)
 * 2. `overrides.allow` -> true
 * 3. `annotations.readOnlyHint === true` -> true
 * 4. `annotations.readOnlyHint === false` -> false
 * 5. Explicit read-only allowlist (`get_*`, `list_*`, `search_*`, `read_*`, `describe_*`,
 *    `fs_tree`, `fs_read`, `search_code`, `verify_project`, `job_logs`) -> true
 * 6. Default -> false (deny unknown tools)
 */
export function isToolAllowedInReadOnly(
  toolName: string,
  annotations?: McpToolAnnotations,
  overrides?: ReadOnlyOverrides
): boolean {
  if (overrides?.deny?.some((pattern) => matchesToolPattern(toolName, pattern))) {
    return false;
  }
  if (overrides?.allow?.some((pattern) => matchesToolPattern(toolName, pattern))) {
    return true;
  }
  if (annotations?.readOnlyHint === true) {
    return true;
  }
  if (annotations?.readOnlyHint === false) {
    return false;
  }
  for (const prefix of READ_ONLY_PREFIXES) {
    if (toolName.startsWith(prefix)) {
      return true;
    }
  }
  if (READ_ONLY_EXACT_NAMES.has(toolName)) {
    return true;
  }
  return false;
}
