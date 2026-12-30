import { bytesToBase64, bytesToHex, sha256Bytes, utf8ToBytes } from "../crypto/vault.js";
import type { Env } from "../types.js";

export const ADMIN_SESSION_COOKIE = "allincode_admin_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_ATTEMPTS = 5;

export const ADMIN_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
  "Cache-Control": "no-store"
};

export interface AdminSessionClaims {
  sub: string;
  csrf: string;
  iat: number;
  exp: number;
}

export interface AdminAuthResult {
  authenticated: boolean;
  authMode: "cf-access" | "password" | null;
  csrfToken: string | null;
  user: string | null;
}

export interface LoginRateLimitEntry {
  failedTimestamps: number[];
}

export function adminJsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  for (const [k, v] of Object.entries(ADMIN_SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers
  });
}

export function adminHtmlResponse(html: string, status = 200): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8"
  });
  for (const [k, v] of Object.entries(ADMIN_SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(html, { status, headers });
}

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(`${normalized}${"=".repeat(padLen)}`);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const digest = await sha256Bytes(`allincode-admin-hmac:${secret}`);
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify"
  ]);
}

export async function constantTimeStringEquals(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < da.byteLength; i++) {
    diff |= da[i]! ^ db[i]!;
  }
  return diff === 0;
}

export async function signAdminSession(
  masterKey: string,
  now: number = Date.now()
): Promise<{ cookieValue: string; claims: AdminSessionClaims }> {
  const csrfBytes = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(csrfBytes);
  const claims: AdminSessionClaims = {
    sub: "admin",
    csrf: bytesToHex(csrfBytes),
    iat: now,
    exp: now + SESSION_TTL_MS
  };
  const payloadB64 = toBase64Url(utf8ToBytes(JSON.stringify(claims)));
  const key = await importHmacKey(masterKey);
  const sigBuffer = await crypto.subtle.sign("HMAC", key, utf8ToBytes(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  return { cookieValue: `${payloadB64}.${sigB64}`, claims };
}

export async function verifyAdminSessionCookie(
  cookieHeader: string | null,
  masterKey: string,
  now: number = Date.now()
): Promise<AdminSessionClaims | null> {
  if (!cookieHeader) {
    return null;
  }
  let token: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === ADMIN_SESSION_COOKIE) {
      token = part.slice(eqIdx + 1).trim();
      break;
    }
  }
  if (!token) {
    return null;
  }

  const dotParts = token.split(".");
  if (dotParts.length !== 2) {
    return null;
  }
  const [payloadB64, sigB64] = dotParts as [string, string];

  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    sigBytes = fromBase64Url(sigB64);
  } catch {
    return null;
  }

  const key = await importHmacKey(masterKey);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, utf8ToBytes(payloadB64));
  if (!valid) {
    return null;
  }

  try {
    const jsonText = new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(payloadB64));
    const claims = JSON.parse(jsonText) as AdminSessionClaims;
    if (
      typeof claims.csrf !== "string" ||
      claims.csrf.length === 0 ||
      typeof claims.exp !== "number" ||
      claims.exp <= now
    ) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export function buildSessionCookieHeader(
  requestUrl: URL,
  cookieValue: string,
  maxAgeSeconds: number = Math.floor(SESSION_TTL_MS / 1000)
): string {
  const isDevHttpLoopback =
    requestUrl.protocol === "http:" &&
    (requestUrl.hostname === "127.0.0.1" || requestUrl.hostname === "localhost");
  const secureFlag = isDevHttpLoopback ? "" : "; Secure";
  return `${ADMIN_SESSION_COOKIE}=${cookieValue}; HttpOnly${secureFlag}; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function buildClearSessionCookieHeader(requestUrl: URL): string {
  return buildSessionCookieHeader(requestUrl, "", 0);
}

async function deriveCfAccessCsrf(masterKey: string, email: string): Promise<string> {
  const key = await importHmacKey(masterKey);
  const sig = await crypto.subtle.sign("HMAC", key, utf8ToBytes(`cf-access-csrf:${email}`));
  return bytesToHex(new Uint8Array(sig)).slice(0, 32);
}

export async function authenticateAdminRequest(
  request: Request,
  env: Env,
  now: number = Date.now()
): Promise<AdminAuthResult> {
  // 1. Cloudflare Access header (only when explicitly enabled via env)
  if (env.CF_ACCESS_ENABLED === "true") {
    const email = request.headers.get("Cf-Access-Authenticated-User-Email")?.trim();
    if (email) {
      return {
        authenticated: true,
        authMode: "cf-access",
        csrfToken: await deriveCfAccessCsrf(env.MASTER_KEY, email),
        user: email
      };
    }
  }

  // 2. Signed session cookie
  const claims = await verifyAdminSessionCookie(
    request.headers.get("Cookie"),
    env.MASTER_KEY,
    now
  );
  if (claims) {
    return {
      authenticated: true,
      authMode: "password",
      csrfToken: claims.csrf,
      user: claims.sub
    };
  }

  return {
    authenticated: false,
    authMode: null,
    csrfToken: null,
    user: null
  };
}

export async function verifyAdminCsrf(
  request: Request,
  auth: AdminAuthResult
): Promise<boolean> {
  const headerToken = request.headers.get("X-CSRF-Token")?.trim();
  if (!headerToken || !auth.csrfToken) {
    return false;
  }
  return constantTimeStringEquals(headerToken, auth.csrfToken);
}

export function getLoginClientKey(request: Request): string {
  return request.headers.get("CF-Connecting-IP")?.trim() || "default";
}

export function checkLoginRateLimit(
  rateLimits: Map<string, LoginRateLimitEntry>,
  clientKey: string,
  now: number = Date.now()
): { allowed: boolean; retryAfterSeconds: number } {
  const entry = rateLimits.get(clientKey);
  if (!entry) {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  entry.failedTimestamps = entry.failedTimestamps.filter((ts) => ts > cutoff);
  if (entry.failedTimestamps.length >= RATE_LIMIT_MAX_ATTEMPTS) {
    const oldest = entry.failedTimestamps[0]!;
    const retryMs = Math.max(1000, oldest + RATE_LIMIT_WINDOW_MS - now);
    return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1000) };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function recordFailedLogin(
  rateLimits: Map<string, LoginRateLimitEntry>,
  clientKey: string,
  now: number = Date.now()
): void {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const entry = rateLimits.get(clientKey) ?? { failedTimestamps: [] };
  entry.failedTimestamps = entry.failedTimestamps.filter((ts) => ts > cutoff);
  entry.failedTimestamps.push(now);
  rateLimits.set(clientKey, entry);
}

export function clearFailedLogins(
  rateLimits: Map<string, LoginRateLimitEntry>,
  clientKey: string
): void {
  rateLimits.delete(clientKey);
}

export function parseAdminRoute(
  pathname: string,
  adminSecretPath?: string
): { kind: "ui"; basePath: string } | { kind: "api"; basePath: string; apiPath: string } | null {
  const secret = (adminSecretPath ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (secret.length === 0 || secret.includes("..") || secret.includes("//")) {
    return null;
  }
  const basePath = `/${secret}`;
  if (pathname === `${basePath}/admin` || pathname === `${basePath}/admin/`) {
    return { kind: "ui", basePath };
  }
  const apiPrefix = `${basePath}/api`;
  if (pathname === apiPrefix || pathname.startsWith(`${apiPrefix}/`)) {
    const apiPath = pathname.slice(apiPrefix.length) || "/";
    return { kind: "api", basePath, apiPath };
  }
  return null;
}
