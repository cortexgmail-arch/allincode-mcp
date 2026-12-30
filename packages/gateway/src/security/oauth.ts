import {
  checkLoginRateLimit,
  clearFailedLogins,
  getLoginClientKey,
  recordFailedLogin,
  type LoginRateLimitEntry
} from "../admin/auth.js";
import { decryptEnvelope, encryptEnvelope, sha256Bytes, utf8ToBytes } from "../crypto/vault.js";
import type { GatewayStore } from "../do/store.js";
import type { Env } from "../types.js";
import { jsonResponse, verifyTokenSecret } from "./auth.js";

export const OAUTH_CLIENT_ID_KEY = "oauth_client_id";
export const OAUTH_CLIENT_SECRET_HASH_KEY = "oauth_client_secret_hash";
export const OAUTH_CLIENT_SECRET_HINT_KEY = "oauth_client_secret_hint";
export const OAUTH_CLIENT_SECRET_ENC_KEY = "oauth_client_secret_enc";
export const OAUTH_TOKEN_EPOCH_KEY = "oauth_token_epoch";
export const OAUTH_PENDING_CODES_KEY = "oauth_pending_codes";
export const ALLOW_QUERY_TOKEN_KEY = "allow_query_token";

function savePendingAuthCode(
  store: GatewayStore,
  authCodes: Map<string, OAuthAuthCodeRecord>,
  rec: OAuthAuthCodeRecord
): void {
  const now = store.now();
  let list: OAuthAuthCodeRecord[] = [];
  const raw = store.getSetting(OAUTH_PENDING_CODES_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed.filter(
          (item): item is OAuthAuthCodeRecord =>
            Boolean(item && typeof item.code === "string" && typeof item.expiresAt === "number" && item.expiresAt > now)
        );
      }
    } catch {
      list = [];
    }
  }
  list.push(rec);
  if (list.length > 10) {
    list = list.slice(list.length - 10);
  }
  store.setSetting(OAUTH_PENDING_CODES_KEY, JSON.stringify(list));
  authCodes.set(rec.code, rec);
}

function consumePendingAuthCode(
  store: GatewayStore,
  authCodes: Map<string, OAuthAuthCodeRecord>,
  code: string
): OAuthAuthCodeRecord | null {
  const now = store.now();
  const memRec = authCodes.get(code) ?? null;
  authCodes.delete(code);

  let found: OAuthAuthCodeRecord | null = null;
  const raw = store.getSetting(OAUTH_PENDING_CODES_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const remaining: OAuthAuthCodeRecord[] = [];
        for (const item of parsed) {
          if (!item || typeof item.code !== "string" || typeof item.expiresAt !== "number") continue;
          if (item.code === code && !found) {
            found = item as OAuthAuthCodeRecord;
            continue;
          }
          if (item.expiresAt > now) {
            remaining.push(item as OAuthAuthCodeRecord);
          }
        }
        store.setSetting(OAUTH_PENDING_CODES_KEY, JSON.stringify(remaining));
      }
    } catch {
      // ignore corrupted list
    }
  }
  return found ?? memRec;
}

const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_SEC = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 days

export interface OAuthAuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  scope: string;
  expiresAt: number;
}

export interface OAuthStatusView {
  configured: boolean;
  client_id: string | null;
  client_secret_hint: string | null;
  can_copy_secret: boolean;
  token_epoch: number;
  allow_query_token: boolean;
}

export interface OAuthRotateResult {
  client_id: string;
  client_secret: string;
  client_secret_hint: string;
  token_epoch: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + pad;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function randomBase64Url(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function constantTimeEqualStr(a: string, b: string): Promise<boolean> {
  return verifyTokenSecret(a, b);
}

async function hmacSign(secretMaterial: string, message: string): Promise<string> {
  const keyBytes = await sha256Bytes(`allincode-oauth-v1:${secretMaterial}`);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, utf8ToBytes(message).buffer as ArrayBuffer)
  );
  return bytesToBase64Url(sig);
}

export function getOAuthTokenEpoch(store: GatewayStore): number {
  const raw = store.getSetting(OAUTH_TOKEN_EPOCH_KEY);
  const parsed = raw !== null ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

const OAUTH_CSRF_COOKIE = "aic_oauth_csrf";

function extractCookieValue(cookieHeader: string | null, cookieName: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === cookieName) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function buildOAuthCsrfCookieHeader(requestUrl: URL, token: string): string {
  const isDevHttpLoopback =
    requestUrl.protocol === "http:" &&
    (requestUrl.hostname === "127.0.0.1" || requestUrl.hostname === "localhost");
  const secureFlag = isDevHttpLoopback ? "" : "; Secure";
  return `${OAUTH_CSRF_COOKIE}=${token}; Path=/oauth/authorize; HttpOnly${secureFlag}; SameSite=Lax; Max-Age=600`;
}

export function isQueryTokenAllowed(store: GatewayStore): boolean {
  const raw = store.getSetting(ALLOW_QUERY_TOKEN_KEY);
  // Default OFF for security; opt in explicitly via /admin -> Settings & Security
  return raw === "1";
}

export function setQueryTokenAllowed(store: GatewayStore, allowed: boolean): void {
  store.setSetting(ALLOW_QUERY_TOKEN_KEY, allowed ? "1" : "0");
}

export function getOAuthStatus(store: GatewayStore): OAuthStatusView {
  const clientId = store.getSetting(OAUTH_CLIENT_ID_KEY);
  const secretHash = store.getSetting(OAUTH_CLIENT_SECRET_HASH_KEY);
  const secretHint = store.getSetting(OAUTH_CLIENT_SECRET_HINT_KEY);
  const secretEnc = store.getSetting(OAUTH_CLIENT_SECRET_ENC_KEY);
  return {
    configured: Boolean(clientId && secretHash),
    client_id: clientId && clientId.length > 0 ? clientId : null,
    client_secret_hint: secretHint && secretHint.length > 0 ? secretHint : null,
    can_copy_secret: Boolean(secretEnc && secretEnc.length > 0),
    token_epoch: getOAuthTokenEpoch(store),
    allow_query_token: isQueryTokenAllowed(store)
  };
}

export async function rotateOAuthCredentials(
  store: GatewayStore,
  masterKey?: string
): Promise<OAuthRotateResult> {
  const clientId = `aic_${randomBase64Url(12)}`;
  const clientSecret = `aics_${randomBase64Url(32)}`;
  const secretHash = toHex(await sha256Bytes(clientSecret));
  const secretHint = `${clientSecret.slice(0, 8)}...${clientSecret.slice(-4)}`;
  const nextEpoch = getOAuthTokenEpoch(store) + 1;

  store.setSetting(OAUTH_CLIENT_ID_KEY, clientId);
  store.setSetting(OAUTH_CLIENT_SECRET_HASH_KEY, secretHash);
  store.setSetting(OAUTH_CLIENT_SECRET_HINT_KEY, secretHint);
  if (masterKey && masterKey.trim().length > 0) {
    const encrypted = await encryptEnvelope(clientSecret, masterKey, store.getActiveKeyVersion());
    store.setSetting(OAUTH_CLIENT_SECRET_ENC_KEY, encrypted);
  }
  store.setSetting(OAUTH_TOKEN_EPOCH_KEY, String(nextEpoch));

  return {
    client_id: clientId,
    client_secret: clientSecret,
    client_secret_hint: secretHint,
    token_epoch: nextEpoch
  };
}

export async function revealOAuthClientSecret(
  store: GatewayStore,
  env: Env
): Promise<string | null> {
  const encrypted = store.getSetting(OAUTH_CLIENT_SECRET_ENC_KEY);
  if (!encrypted || encrypted.length === 0) return null;
  try {
    const decrypted = await decryptEnvelope(encrypted, {
      masterKey: env.MASTER_KEY,
      activeKeyVersion: store.getActiveKeyVersion(),
      ...(env.PREVIOUS_MASTER_KEY ? { previousMasterKey: env.PREVIOUS_MASTER_KEY } : {})
    });
    return decrypted.plaintext;
  } catch {
    return null;
  }
}

export function revokeAllOAuthTokens(store: GatewayStore): number {
  const nextEpoch = getOAuthTokenEpoch(store) + 1;
  store.setSetting(OAUTH_TOKEN_EPOCH_KEY, String(nextEpoch));
  return nextEpoch;
}

interface SignedOAuthPayload {
  typ: "at" | "rt";
  cid: string;
  ep: number;
  exp: number;
  scp: string;
}

async function issueSignedToken(
  env: Env,
  payload: SignedOAuthPayload
): Promise<string> {
  const prefix = payload.typ === "at" ? "aic_at" : "aic_rt";
  const body = bytesToBase64Url(utf8ToBytes(JSON.stringify(payload)));
  const sig = await hmacSign(env.MASTER_KEY, `${prefix}.${body}`);
  return `${prefix}.${body}.${sig}`;
}

async function verifySignedToken(
  token: string,
  expectedType: "at" | "rt",
  env: Env,
  store: GatewayStore
): Promise<SignedOAuthPayload | null> {
  const expectedPrefix = expectedType === "at" ? "aic_at" : "aic_rt";
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== expectedPrefix) {
    return null;
  }
  const body = parts[1]!;
  const sig = parts[2]!;
  const expectedSig = await hmacSign(env.MASTER_KEY, `${expectedPrefix}.${body}`);
  let sigOk = await constantTimeEqualStr(sig, expectedSig);
  if (!sigOk && env.PREVIOUS_MASTER_KEY?.trim()) {
    const prevSig = await hmacSign(env.PREVIOUS_MASTER_KEY.trim(), `${expectedPrefix}.${body}`);
    sigOk = await constantTimeEqualStr(sig, prevSig);
  }
  if (!sigOk) {
    return null;
  }
  const decodedBytes = base64UrlToBytes(body);
  if (!decodedBytes) return null;
  let payload: SignedOAuthPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(decodedBytes)) as SignedOAuthPayload;
  } catch {
    return null;
  }
  if (payload.typ !== expectedType) return null;
  if (payload.ep !== getOAuthTokenEpoch(store)) return null;
  const nowSec = Math.floor(store.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  const activeClientId = store.getSetting(OAUTH_CLIENT_ID_KEY);
  if (!activeClientId || payload.cid !== activeClientId) return null;
  return payload;
}

export async function verifyOAuthAccessToken(
  authorizationHeader: string | null,
  env: Env,
  store: GatewayStore
): Promise<boolean> {
  if (!authorizationHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return false;
  const token = match[1]!.trim();
  if (!token.startsWith("aic_at.")) return false;
  const payload = await verifySignedToken(token, "at", env, store);
  return payload !== null;
}

export function buildWwwAuthenticateHeader(origin: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

export function isOAuthRoute(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === "/.well-known/oauth-protected-resource/mcp" ||
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/openid-configuration" ||
    pathname === "/oauth/authorize" ||
    pathname === "/oauth/token"
  );
}

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function escapeHtmlAttr(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderAuthorizeHtml(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  csrfToken: string;
  csrfCookieHeader?: string;
  errorMessage?: string;
}): Response {
  const errBlock = params.errorMessage
    ? `<p style="color:#f87171;background:#3b1414;padding:10px 12px;border-radius:8px;font-size:13px;margin:0 0 14px">${escapeHtmlAttr(params.errorMessage)}</p>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize MCP Client — AllInCode MCP</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;padding:16px}
  .card{width:100%;max-width:420px;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:24px;box-shadow:0 20px 40px rgba(0,0,0,.4)}
  h1{font-size:18px;margin:0 0 8px}
  p.sub{color:#94a3b8;font-size:13px;margin:0 0 18px;line-height:1.5}
  .meta{background:#0f172a;border:1px solid #334155;border-radius:8px;padding:10px 12px;font-size:12px;margin-bottom:16px;word-break:break-all}
  label{display:block;font-size:13px;margin-bottom:6px;color:#cbd5e1}
  input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:14px;margin-bottom:16px}
  button{width:100%;padding:10px 14px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
  button:hover{background:#2563eb}
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize AllInCode MCP</h1>
    <p class="sub">An MCP client is requesting access to your AllInCode MCP Gateway. Enter your Admin password to approve.</p>
    <div class="meta">
      <div><strong>Client ID:</strong> ${escapeHtmlAttr(params.clientId)}</div>
      <div><strong>Redirect:</strong> ${escapeHtmlAttr(params.redirectUri)}</div>
    </div>
    ${errBlock}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtmlAttr(params.csrfToken)}">
      <input type="hidden" name="client_id" value="${escapeHtmlAttr(params.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtmlAttr(params.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtmlAttr(params.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtmlAttr(params.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtmlAttr(params.codeChallengeMethod)}">
      <input type="hidden" name="scope" value="${escapeHtmlAttr(params.scope)}">
      <label for="pw">Admin Password</label>
      <input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex"
  });
  if (params.csrfCookieHeader) {
    headers.set("Set-Cookie", params.csrfCookieHeader);
  }
  return new Response(html, { status: 200, headers });
}

function oauthError(
  code: string,
  description: string,
  status = 400,
  store?: GatewayStore,
  stage?: string
): Response {
  if (store && stage) {
    store.appendAuditLog({
      connector: "oauth",
      tool: `${stage}:${code}:${description.slice(0, 60)}`,
      request_id: null,
      duration_ms: 0,
      status: "error",
      bytes_in: 0,
      bytes_out: 0
    });
  }
  return jsonResponse(
    { error: code, error_description: description },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

export async function handleOAuthRequest(
  request: Request,
  env: Env,
  store: GatewayStore,
  authCodes: Map<string, OAuthAuthCodeRecord>,
  rateLimits: Map<string, LoginRateLimitEntry> = new Map()
): Promise<Response> {
  const url = new URL(request.url);
  const origin = url.origin;
  const method = request.method.toUpperCase();

  // 1. RFC 9728 Protected Resource Metadata
  if (
    url.pathname === "/.well-known/oauth-protected-resource" ||
    url.pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    if (method !== "GET") {
      return oauthError("invalid_request", "Method not allowed.", 405);
    }
    return jsonResponse(
      {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"]
      },
      { status: 200 }
    );
  }

  // 2. RFC 8414 Authorization Server Metadata
  if (
    url.pathname === "/.well-known/oauth-authorization-server" ||
    url.pathname === "/.well-known/openid-configuration"
  ) {
    if (method !== "GET") {
      return oauthError("invalid_request", "Method not allowed.", 405);
    }
    return jsonResponse(
      {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp"]
      },
      { status: 200 }
    );
  }

  // 3. Authorization Endpoint (GET shows approval form, POST verifies ADMIN_PASSWORD & redirects with code)
  if (url.pathname === "/oauth/authorize") {
    const activeClientId = store.getSetting(OAUTH_CLIENT_ID_KEY);
    const activeSecretHash = store.getSetting(OAUTH_CLIENT_SECRET_HASH_KEY);
    if (!activeClientId || !activeSecretHash) {
      return oauthError(
        "unauthorized_client",
        "OAuth 2.1 is not initialized yet. Open /admin -> Settings & Security and generate OAuth credentials first.",
        400
      );
    }

    if (method === "GET") {
      const responseType = url.searchParams.get("response_type") ?? "";
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
      const scope = url.searchParams.get("scope") ?? "mcp";

      if (responseType !== "code") {
        return oauthError("unsupported_response_type", "Only response_type=code is supported.");
      }
      if (clientId !== activeClientId) {
        return oauthError("unauthorized_client", "Invalid client_id.");
      }
      if (!isAllowedRedirectUri(redirectUri)) {
        return oauthError("invalid_request", "Invalid redirect_uri.");
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        return oauthError("invalid_request", "PKCE with code_challenge_method=S256 is required.");
      }

      const csrfToken = randomBase64Url(24);
      return renderAuthorizeHtml({
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        csrfToken,
        csrfCookieHeader: buildOAuthCsrfCookieHeader(url, csrfToken)
      });
    }

    if (method === "POST") {
      const clientKey = `oauth:${getLoginClientKey(request)}`;
      const now = store.now();
      const limit = checkLoginRateLimit(rateLimits, clientKey, now);
      if (!limit.allowed) {
        return jsonResponse(
          { error: "slow_down", error_description: "Too many failed authorization attempts. Try again later." },
          {
            status: 429,
            headers: {
              "Cache-Control": "no-store",
              "Retry-After": String(limit.retryAfterSeconds)
            }
          }
        );
      }

      const form = await request.formData();
      const csrfForm = String(form.get("csrf_token") ?? "");
      const csrfCookie = extractCookieValue(request.headers.get("Cookie"), OAUTH_CSRF_COOKIE) ?? "";
      if (!csrfForm || !csrfCookie || !(await constantTimeEqualStr(csrfForm, csrfCookie))) {
        return oauthError("invalid_request", "Invalid or missing CSRF token.", 403, store, "oauth_authorize");
      }

      const clientId = String(form.get("client_id") ?? "");
      const redirectUri = String(form.get("redirect_uri") ?? "");
      const state = String(form.get("state") ?? "");
      const codeChallenge = String(form.get("code_challenge") ?? "");
      const codeChallengeMethod = String(form.get("code_challenge_method") ?? "");
      const scope = String(form.get("scope") ?? "mcp");
      const password = String(form.get("password") ?? "");

      if (clientId !== activeClientId || !isAllowedRedirectUri(redirectUri)) {
        return oauthError("invalid_request", "Invalid client_id or redirect_uri.");
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        return oauthError("invalid_request", "PKCE with code_challenge_method=S256 is required.");
      }

      const passwordOk = await constantTimeEqualStr(password, env.ADMIN_PASSWORD ?? "");
      if (!passwordOk) {
        recordFailedLogin(rateLimits, clientKey, now);
        const nextCsrf = randomBase64Url(24);
        return renderAuthorizeHtml({
          clientId,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          scope,
          csrfToken: nextCsrf,
          csrfCookieHeader: buildOAuthCsrfCookieHeader(url, nextCsrf),
          errorMessage: "Incorrect Admin password. Please try again."
        });
      }

      clearFailedLogins(rateLimits, clientKey);

      // Prune expired in-memory codes & persist code in DO SQLite (survives hibernation)
      for (const [k, rec] of authCodes.entries()) {
        if (rec.expiresAt <= now) authCodes.delete(k);
      }

      const code = `aicc_${randomBase64Url(24)}`;
      savePendingAuthCode(store, authCodes, {
        code,
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: "S256",
        scope: scope || "mcp",
        expiresAt: now + AUTH_CODE_TTL_MS
      });

      const dest = new URL(redirectUri);
      dest.searchParams.set("code", code);
      if (state) dest.searchParams.set("state", state);

      store.appendAuditLog({
        connector: "oauth",
        tool: "oauth_authorize_issued",
        request_id: null,
        duration_ms: 0,
        status: "ok",
        bytes_in: 0,
        bytes_out: 0
      });

      return new Response(null, {
        status: 302,
        headers: {
          Location: dest.toString(),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer"
        }
      });
    }

    return oauthError("invalid_request", "Method not allowed.", 405, store, "oauth_authorize");
  }

  // 4. Token Endpoint (POST application/x-www-form-urlencoded or JSON)
  if (url.pathname === "/oauth/token") {
    if (method !== "POST") {
      return oauthError("invalid_request", "Method not allowed.", 405, store, "oauth_token");
    }

    const activeClientId = store.getSetting(OAUTH_CLIENT_ID_KEY);
    const activeSecretHash = store.getSetting(OAUTH_CLIENT_SECRET_HASH_KEY);
    if (!activeClientId || !activeSecretHash) {
      return oauthError("invalid_client", "OAuth 2.1 credentials are not configured.", 401, store, "oauth_token");
    }

    const params = new URLSearchParams();
    const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
    if (contentType.includes("application/json")) {
      try {
        const obj = (await request.json()) as Record<string, unknown>;
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === "string") params.set(k, v);
        }
      } catch {
        return oauthError("invalid_request", "Malformed JSON body.", 400, store, "oauth_token");
      }
    } else {
      const raw = await request.text();
      for (const [k, v] of new URLSearchParams(raw).entries()) {
        params.set(k, v);
      }
    }

    // Extract client_id & client_secret from Basic Auth header OR form body
    let clientId = params.get("client_id") ?? "";
    let clientSecret = params.get("client_secret") ?? "";
    const authHeader = request.headers.get("Authorization") ?? "";
    const basicMatch = /^Basic\s+(.+)$/i.exec(authHeader.trim());
    if (basicMatch) {
      try {
        const decoded = atob(basicMatch[1]!.trim());
        const colon = decoded.indexOf(":");
        if (colon !== -1) {
          clientId = decodeURIComponent(decoded.slice(0, colon));
          clientSecret = decodeURIComponent(decoded.slice(colon + 1));
        }
      } catch {
        return oauthError("invalid_client", "Malformed Basic Authorization header.", 401, store, "oauth_token");
      }
    }

    if (clientId !== activeClientId) {
      return oauthError("invalid_client", "Client ID mismatch.", 401, store, "oauth_token");
    }
    const candidateSecretHash = toHex(await sha256Bytes(clientSecret));
    if (!(await constantTimeEqualStr(candidateSecretHash, activeSecretHash))) {
      return oauthError("invalid_client", "Client secret mismatch.", 401, store, "oauth_token");
    }

    const grantType = params.get("grant_type") ?? "";
    const nowSec = Math.floor(store.now() / 1000);
    const epoch = getOAuthTokenEpoch(store);

    if (grantType === "authorization_code") {
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";

      const rec = consumePendingAuthCode(store, authCodes, code);
      if (!rec || rec.expiresAt <= store.now() || rec.clientId !== activeClientId) {
        return oauthError("invalid_grant", "Authorization code is invalid or expired.", 400, store, "oauth_token");
      }
      if (!redirectUri || redirectUri !== rec.redirectUri) {
        return oauthError("invalid_grant", "redirect_uri mismatch or missing.", 400, store, "oauth_token");
      }
      if (!rec.codeChallenge || rec.codeChallengeMethod !== "S256" || !codeVerifier) {
        return oauthError("invalid_grant", "PKCE S256 code_verifier is required.", 400, store, "oauth_token");
      }
      const computed = bytesToBase64Url(await sha256Bytes(codeVerifier));
      if (!(await constantTimeEqualStr(computed, rec.codeChallenge))) {
        return oauthError("invalid_grant", "PKCE code_verifier mismatch.", 400, store, "oauth_token");
      }

      const accessToken = await issueSignedToken(env, {
        typ: "at",
        cid: activeClientId,
        ep: epoch,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        scp: rec.scope
      });
      const refreshToken = await issueSignedToken(env, {
        typ: "rt",
        cid: activeClientId,
        ep: epoch,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        scp: rec.scope
      });

      store.appendAuditLog({
        connector: "oauth",
        tool: "oauth_token_issued",
        request_id: null,
        duration_ms: 0,
        status: "ok",
        bytes_in: 0,
        bytes_out: 0
      });

      return jsonResponse(
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: refreshToken,
          scope: rec.scope
        },
        { status: 200, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } }
      );
    }

    if (grantType === "refresh_token") {
      const refreshTokenRaw = params.get("refresh_token") ?? "";
      const verified = await verifySignedToken(refreshTokenRaw, "rt", env, store);
      if (!verified) {
        return oauthError("invalid_grant", "Refresh token is invalid, expired, or revoked.");
      }

      const accessToken = await issueSignedToken(env, {
        typ: "at",
        cid: activeClientId,
        ep: epoch,
        exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        scp: verified.scp
      });
      const newRefreshToken = await issueSignedToken(env, {
        typ: "rt",
        cid: activeClientId,
        ep: epoch,
        exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        scp: verified.scp
      });

      return jsonResponse(
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: newRefreshToken,
          scope: verified.scp
        },
        { status: 200, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } }
      );
    }

    return oauthError("unsupported_grant_type", "Supported grant types: authorization_code, refresh_token.");
  }

  return oauthError("invalid_request", "Unknown OAuth endpoint.", 404);
}
