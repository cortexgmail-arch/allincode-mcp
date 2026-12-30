import {
  CONNECTOR_PREFIX_REGEX,
  ConnectorTypeSchema,
  EncryptedAuthPayloadSchema,
  LocalToolPolicySchema,
  ReadOnlyOverridesSchema,
  deriveAuthTokenHint
} from "@allincode/shared";
import { z } from "zod";
import {
  decryptEnvelope,
  encryptEnvelope,
  reencryptEnvelope,
  type VaultKeyring
} from "../crypto/vault.js";
import {
  toPublicConnector,
  type GatewayStore,
  type StoredConnector
} from "../do/store.js";
import { drainOfflineQueue } from "../proxy/queue.js";
import {
  decryptConnectorHeaders,
  probeConnector,
  type CircuitBreakerRegistry,
  type DecryptedHeadersCacheEntry
} from "../proxy/upstream.js";
import { validateEndpointUrl } from "../security/auth.js";
import {
  OAUTH_CLIENT_SECRET_ENC_KEY,
  getOAuthStatus,
  revealOAuthClientSecret,
  revokeAllOAuthTokens,
  rotateOAuthCredentials,
  setQueryTokenAllowed
} from "../security/oauth.js";
import type { Env } from "../types.js";
import {
  adminJsonResponse,
  authenticateAdminRequest,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  checkLoginRateLimit,
  clearFailedLogins,
  constantTimeStringEquals,
  getLoginClientKey,
  recordFailedLogin,
  signAdminSession,
  verifyAdminCsrf,
  type LoginRateLimitEntry
} from "./auth.js";

const AuthInputSchema = z.object({
  bearer_token: z.string().min(1).optional(),
  auth: EncryptedAuthPayloadSchema.optional()
});

const CreateConnectorBodySchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    prefix: z.string().trim().max(32).regex(CONNECTOR_PREFIX_REGEX).default(""),
    type: ConnectorTypeSchema,
    endpoint_url: z.string().trim().url(),
    bearer_token: z.string().min(1).optional(),
    auth: EncryptedAuthPayloadSchema.optional(),
    enabled: z.boolean().default(true),
    read_only: z.boolean().default(false),
    read_only_overrides: ReadOnlyOverridesSchema.default({})
  })
  .superRefine((val, ctx) => {
    if (val.type === "remote_http_mcp" && val.prefix.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["prefix"],
        message: "remote_http_mcp connectors require a non-empty namespace prefix."
      });
    }
  });

const PatchConnectorBodySchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    prefix: z.string().trim().max(32).regex(CONNECTOR_PREFIX_REGEX).optional(),
    type: ConnectorTypeSchema.optional(),
    endpoint_url: z.string().trim().url().optional(),
    enabled: z.boolean().optional(),
    read_only: z.boolean().optional(),
    read_only_overrides: ReadOnlyOverridesSchema.optional()
  })
  .strict();

const PatchPolicyBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    auto_ai_detect: z.boolean().optional(),
    ai_locked: z.boolean().optional()
  })
  .strict();

const PatchSettingsBodySchema = z
  .object({
    kill_switch: z.boolean().optional(),
    default_runtime: z.enum(["docker", "native"]).optional(),
    max_cpu: z.number().int().min(1).max(256).optional(),
    max_ram_gb: z.number().positive().max(2048).optional(),
    max_disk_gb: z.number().positive().max(10000).optional(),
    ram_safety_margin_pct: z.number().min(0).max(50).optional(),
    allow_query_token: z.boolean().optional()
  })
  .strict();

const BackupImportSchema = z.object({
  version: z.literal(1).optional(),
  local_tool_policies: z.array(LocalToolPolicySchema.omit({ updated_at: true }).extend({ updated_at: z.number().int().optional() })).optional(),
  settings: PatchSettingsBodySchema.optional(),
  connectors: z
    .array(
      z.object({
        id: z.string().min(1).optional(),
        name: z.string().min(1).max(128),
        prefix: z.string().max(32).regex(CONNECTOR_PREFIX_REGEX).optional(),
        type: ConnectorTypeSchema.optional(),
        endpoint_url: z.string().url().optional(),
        enabled: z.boolean().optional(),
        read_only: z.boolean().optional(),
        read_only_overrides: ReadOnlyOverridesSchema.optional()
      })
    )
    .optional()
});

export interface AdminApiContext {
  store: GatewayStore;
  env: Env;
  rateLimits: Map<string, LoginRateLimitEntry>;
  headersCache: Map<string, DecryptedHeadersCacheEntry>;
  circuitBreakers?: CircuitBreakerRegistry;
  invalidateCaches: () => void;
}

function resolveAuthHeaders(input: {
  bearer_token?: string | undefined;
  auth?: { headers: Record<string, string> } | undefined;
}): { headers: Record<string, string> } {
  if (input.auth) {
    return input.auth;
  }
  if (input.bearer_token && input.bearer_token.trim().length > 0) {
    const raw = input.bearer_token.trim();
    return {
      headers: {
        Authorization: /^Bearer\s+/i.test(raw) ? raw : `Bearer ${raw}`
      }
    };
  }
  return { headers: {} };
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

function parseJsonText(text: string): { ok: true; data: unknown } | { ok: false } {
  try {
    if (text.trim().length === 0) {
      return { ok: true, data: {} };
    }
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export async function handleAdminApiRequest(
  request: Request,
  apiPath: string,
  ctx: AdminApiContext
): Promise<Response> {
  const method = request.method.toUpperCase();
  const url = new URL(request.url);
  const now = ctx.store.now();
  const allowLoopbackDev = ctx.env.ALLOW_LOOPBACK_DEV === "true";

  // Consume request body eagerly on body-bearing methods so workerd never logs
  // "Can't read from request stream after response has been sent."
  const rawBodyText =
    method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE"
      ? await request.text().catch(() => "")
      : "";
  const readJsonBody = async (): Promise<{ ok: true; data: unknown } | { ok: false }> =>
    parseJsonText(rawBodyText);

  // 1. Login endpoint (exempt from auth/CSRF, strictly rate-limited)
  if (apiPath === "/login" && method === "POST") {
    const clientKey = getLoginClientKey(request);
    const limit = checkLoginRateLimit(ctx.rateLimits, clientKey, now);
    if (!limit.allowed) {
      return adminJsonResponse(
        { error: "Too many failed login attempts. Try again later.", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } }
      );
    }

    if (!ctx.env.ADMIN_PASSWORD || ctx.env.ADMIN_PASSWORD.trim().length === 0) {
      return adminJsonResponse(
        { error: "ADMIN_PASSWORD is not configured on this gateway." },
        { status: 503 }
      );
    }

    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = z.object({ password: z.string() }).safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse({ error: "Password is required." }, { status: 400 });
    }

    const matches = await constantTimeStringEquals(parsed.data.password, ctx.env.ADMIN_PASSWORD);
    if (!matches) {
      recordFailedLogin(ctx.rateLimits, clientKey, now);
      return adminJsonResponse({ error: "Invalid credentials." }, { status: 401 });
    }

    clearFailedLogins(ctx.rateLimits, clientKey);
    const { cookieValue, claims } = await signAdminSession(ctx.env.MASTER_KEY, now);
    return adminJsonResponse(
      {
        ok: true,
        auth_mode: "password",
        csrf_token: claims.csrf,
        expires_at: claims.exp
      },
      {
        status: 200,
        headers: {
          "Set-Cookie": buildSessionCookieHeader(url, cookieValue)
        }
      }
    );
  }

  // 2. Session status endpoint (used by UI bootstrap)
  const auth = await authenticateAdminRequest(request, ctx.env, now);
  if (apiPath === "/session" && method === "GET") {
    if (!auth.authenticated) {
      return adminJsonResponse({
        authenticated: false,
        cf_access_enabled: ctx.env.CF_ACCESS_ENABLED === "true"
      });
    }
    return adminJsonResponse({
      authenticated: true,
      auth_mode: auth.authMode,
      user: auth.user,
      csrf_token: auth.csrfToken,
      cf_access_enabled: ctx.env.CF_ACCESS_ENABLED === "true"
    });
  }

  // 3. All remaining endpoints require authentication
  if (!auth.authenticated) {
    return adminJsonResponse({ error: "Unauthorized." }, { status: 401 });
  }

  // 4. All mutating endpoints require valid session-bound CSRF header
  if (method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE") {
    const csrfOk = await verifyAdminCsrf(request, auth);
    if (!csrfOk) {
      return adminJsonResponse({ error: "Invalid or missing X-CSRF-Token header." }, { status: 403 });
    }
  }

  // Logout
  if (apiPath === "/logout" && method === "POST") {
    return adminJsonResponse(
      { ok: true },
      {
        status: 200,
        headers: { "Set-Cookie": buildClearSessionCookieHeader(url) }
      }
    );
  }

  // ---- Connectors CRUD ----
  if (apiPath === "/connectors" && method === "GET") {
    const connectors = ctx.store.listConnectors().map((c) => {
      const pub = toPublicConnector(c);
      const cb = ctx.circuitBreakers?.getSnapshot(c.id) ?? {
        circuit_state: "CLOSED" as const,
        consecutive_failures: 0,
        last_rtt_ms: null
      };
      return { ...pub, ...cb };
    });
    return adminJsonResponse({ connectors });
  }

  if (apiPath === "/connectors" && method === "POST") {
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = CreateConnectorBodySchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse(
        { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        { status: 400 }
      );
    }

    const urlCheck = validateEndpointUrl(parsed.data.endpoint_url, { allowLoopbackDev });
    if (!urlCheck.ok) {
      return adminJsonResponse({ error: urlCheck.reason, code: urlCheck.code }, { status: 400 });
    }

    const authPayload = resolveAuthHeaders(parsed.data);
    const keyVersion = ctx.store.getActiveKeyVersion();
    const encrypted = await encryptEnvelope(
      JSON.stringify(authPayload),
      ctx.env.MASTER_KEY,
      keyVersion
    );
    const tokenHint = deriveAuthTokenHint(authPayload);

    try {
      const created = ctx.store.createConnector({
        name: parsed.data.name,
        prefix: parsed.data.prefix,
        type: parsed.data.type,
        endpoint_url: parsed.data.endpoint_url,
        encrypted_auth_json: encrypted,
        token_hint: tokenHint,
        key_version: keyVersion,
        enabled: parsed.data.enabled,
        read_only: parsed.data.read_only,
        read_only_overrides: parsed.data.read_only_overrides
      });
      ctx.invalidateCaches();
      return adminJsonResponse({ connector: toPublicConnector(created) }, { status: 201 });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return adminJsonResponse(
          { error: "A connector with that name or prefix already exists." },
          { status: 409 }
        );
      }
      return adminJsonResponse({ error: "Failed to create connector." }, { status: 500 });
    }
  }

  const connectorActionMatch = /^\/connectors\/([^/]+)\/(test|rotate-token)$/.exec(apiPath);
  if (connectorActionMatch && method === "POST") {
    const id = decodeURIComponent(connectorActionMatch[1]!);
    const action = connectorActionMatch[2]!;
    const connector = ctx.store.getConnector(id);
    if (!connector) {
      return adminJsonResponse({ error: "Connector not found." }, { status: 404 });
    }

    if (action === "test") {
      const keyring: VaultKeyring = {
        masterKey: ctx.env.MASTER_KEY,
        activeKeyVersion: ctx.store.getActiveKeyVersion(),
        ...(ctx.env.PREVIOUS_MASTER_KEY ? { previousMasterKey: ctx.env.PREVIOUS_MASTER_KEY } : {})
      };

      let headers: Record<string, string>;
      try {
        headers = await decryptConnectorHeaders(connector, keyring, ctx.headersCache);
      } catch {
        const msg = "Failed to decrypt stored credentials with active MASTER_KEY / PREVIOUS_MASTER_KEY.";
        ctx.store.updateConnector(id, { last_error: `AUTH_FAILED: ${msg}` });
        ctx.invalidateCaches();
        return adminJsonResponse({
          ok: false,
          status_label: "ERROR",
          latency_ms: 0,
          tool_count: 0,
          error_category: "AUTH_FAILED",
          error_detail: msg
        });
      }

      const probe = await probeConnector(connector, headers, allowLoopbackDev);
      if (ctx.circuitBreakers) {
        if (probe.ok) {
          ctx.circuitBreakers.recordSuccess(connector.id, probe.latency_ms);
        } else if (
          probe.error_category === "UNREACHABLE" ||
          probe.error_category === "TIMEOUT"
        ) {
          ctx.circuitBreakers.recordFailure(connector.id, probe.latency_ms);
        }
      }
      ctx.store.updateConnector(id, {
        ...(probe.catalog ? { cached_tools_json: JSON.stringify(probe.catalog) } : {}),
        ...(probe.ok ? { last_seen_at: ctx.store.now() } : {}),
        last_error: probe.error_category
          ? `${probe.error_category}: ${probe.error_detail ?? ""}`.trim()
          : null
      });
      ctx.invalidateCaches();

      // Auto-drain any deferred offline_queue items when a tunnel_node comes back online
      let queueDrain: Awaited<ReturnType<typeof drainOfflineQueue>> | undefined;
      if (probe.ok && connector.type === "tunnel_node") {
        queueDrain = await drainOfflineQueue({
          store: ctx.store,
          env: ctx.env,
          headersCache: ctx.headersCache,
          ...(ctx.circuitBreakers ? { circuitBreakers: ctx.circuitBreakers } : {}),
          connectorId: connector.id
        });
      }

      return adminJsonResponse({
        ok: probe.ok,
        status_label: probe.status_label,
        latency_ms: probe.latency_ms,
        tool_count: probe.tool_count,
        ...(probe.error_category ? { error_category: probe.error_category } : {}),
        ...(probe.error_detail ? { error_detail: probe.error_detail } : {}),
        ...(queueDrain && (queueDrain.completed > 0 || queueDrain.failed > 0 || queueDrain.expired > 0)
          ? { queue_drain: queueDrain }
          : {})
      });
    }

    // rotate-token
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = AuthInputSchema.safeParse(bodyRes.data);
    if (!parsed.success || (!parsed.data.auth && !parsed.data.bearer_token)) {
      return adminJsonResponse(
        { error: "Provide either 'bearer_token' or 'auth.headers'." },
        { status: 400 }
      );
    }

    const authPayload = resolveAuthHeaders(parsed.data);
    const keyVersion = ctx.store.getActiveKeyVersion();
    const encrypted = await encryptEnvelope(
      JSON.stringify(authPayload),
      ctx.env.MASTER_KEY,
      keyVersion
    );
    const updated = ctx.store.updateConnector(id, {
      encrypted_auth_json: encrypted,
      token_hint: deriveAuthTokenHint(authPayload),
      key_version: keyVersion
    });
    ctx.invalidateCaches();
    return adminJsonResponse({ connector: toPublicConnector(updated!) });
  }

  const connectorIdMatch = /^\/connectors\/([^/]+)$/.exec(apiPath);
  if (connectorIdMatch) {
    const id = decodeURIComponent(connectorIdMatch[1]!);

    if (method === "PATCH") {
      const existing = ctx.store.getConnector(id);
      if (!existing) {
        return adminJsonResponse({ error: "Connector not found." }, { status: 404 });
      }
      const bodyRes = await readJsonBody();
      if (!bodyRes.ok) {
        return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
      }
      const parsed = PatchConnectorBodySchema.safeParse(bodyRes.data);
      if (!parsed.success) {
        return adminJsonResponse(
          { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
          { status: 400 }
        );
      }

      const nextType = parsed.data.type ?? existing.type;
      const nextPrefix = parsed.data.prefix ?? existing.prefix;
      if (nextType === "remote_http_mcp" && nextPrefix.length === 0) {
        return adminJsonResponse(
          { error: "remote_http_mcp connectors require a non-empty namespace prefix." },
          { status: 400 }
        );
      }

      if (parsed.data.endpoint_url !== undefined) {
        const urlCheck = validateEndpointUrl(parsed.data.endpoint_url, { allowLoopbackDev });
        if (!urlCheck.ok) {
          return adminJsonResponse({ error: urlCheck.reason, code: urlCheck.code }, { status: 400 });
        }
      }

      try {
        const updated = ctx.store.updateConnector(id, {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.prefix !== undefined ? { prefix: parsed.data.prefix } : {}),
          ...(parsed.data.type !== undefined ? { type: parsed.data.type } : {}),
          ...(parsed.data.endpoint_url !== undefined ? { endpoint_url: parsed.data.endpoint_url } : {}),
          ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
          ...(parsed.data.read_only !== undefined ? { read_only: parsed.data.read_only } : {}),
          ...(parsed.data.read_only_overrides !== undefined
            ? { read_only_overrides: parsed.data.read_only_overrides }
            : {})
        });
        ctx.invalidateCaches();
        return adminJsonResponse({ connector: toPublicConnector(updated!) });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return adminJsonResponse(
            { error: "A connector with that name or prefix already exists." },
            { status: 409 }
          );
        }
        return adminJsonResponse({ error: "Failed to update connector." }, { status: 500 });
      }
    }

    if (method === "DELETE") {
      const deleted = ctx.store.deleteConnector(id);
      if (!deleted) {
        return adminJsonResponse({ error: "Connector not found." }, { status: 404 });
      }
      ctx.invalidateCaches();
      return adminJsonResponse({ ok: true, id });
    }
  }

  // ---- Local Tool Policies ----
  if (apiPath === "/local-policies" && method === "GET") {
    return adminJsonResponse({ policies: ctx.store.listLocalToolPolicies() });
  }

  const policyMatch = /^\/local-policies\/([^/]+)$/.exec(apiPath);
  if (policyMatch && method === "PATCH") {
    const toolKey = decodeURIComponent(policyMatch[1]!);
    const existing = ctx.store.getLocalToolPolicy(toolKey);
    if (!existing) {
      return adminJsonResponse({ error: `Policy '${toolKey}' not found.` }, { status: 404 });
    }
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = PatchPolicyBodySchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse(
        { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        { status: 400 }
      );
    }

    const updated = ctx.store.upsertLocalToolPolicy({
      tool_key: toolKey,
      enabled: parsed.data.enabled ?? existing.enabled,
      auto_ai_detect: parsed.data.auto_ai_detect ?? existing.auto_ai_detect,
      ai_locked: parsed.data.ai_locked ?? existing.ai_locked
    });
    ctx.invalidateCaches();
    return adminJsonResponse({ policy: updated });
  }

  // ---- Settings ----
  if (apiPath === "/settings" && method === "GET") {
    return adminJsonResponse({
      settings: ctx.store.getSettingsSnapshot(),
      oauth: getOAuthStatus(ctx.store),
      cf_access_enabled: ctx.env.CF_ACCESS_ENABLED === "true",
      allow_loopback_dev: allowLoopbackDev,
      has_previous_master_key: Boolean(ctx.env.PREVIOUS_MASTER_KEY?.trim())
    });
  }

  if (apiPath === "/settings" && method === "PATCH") {
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = PatchSettingsBodySchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse(
        { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        { status: 400 }
      );
    }
    if (parsed.data.allow_query_token !== undefined) {
      setQueryTokenAllowed(ctx.store, parsed.data.allow_query_token);
    }
    const settings = ctx.store.updateSettings({
      ...(parsed.data.kill_switch !== undefined ? { kill_switch: parsed.data.kill_switch } : {}),
      ...(parsed.data.default_runtime !== undefined
        ? { default_runtime: parsed.data.default_runtime }
        : {}),
      ...(parsed.data.max_cpu !== undefined ? { max_cpu: parsed.data.max_cpu } : {}),
      ...(parsed.data.max_ram_gb !== undefined ? { max_ram_gb: parsed.data.max_ram_gb } : {}),
      ...(parsed.data.max_disk_gb !== undefined ? { max_disk_gb: parsed.data.max_disk_gb } : {}),
      ...(parsed.data.ram_safety_margin_pct !== undefined
        ? { ram_safety_margin_pct: parsed.data.ram_safety_margin_pct }
        : {})
    });
    ctx.invalidateCaches();
    return adminJsonResponse({ settings, oauth: getOAuthStatus(ctx.store) });
  }

  // ---- OAuth 2.1 Credentials (Client ID & Secret) ----
  if (apiPath === "/oauth/rotate" && method === "POST") {
    if (request.body && !request.bodyUsed) {
      await request.arrayBuffer().catch(() => {});
    }
    const rotated = await rotateOAuthCredentials(ctx.store, ctx.env.MASTER_KEY);
    ctx.store.appendAuditLog({
      connector: "admin",
      tool: "oauth_credentials_rotated",
      request_id: null,
      duration_ms: 0,
      status: "ok",
      bytes_in: 0,
      bytes_out: 0
    });
    return adminJsonResponse({
      ok: true,
      oauth: rotated
    });
  }

  if (apiPath === "/oauth/reveal-secret" && method === "POST") {
    if (request.body && !request.bodyUsed) {
      await request.arrayBuffer().catch(() => {});
    }
    const secret = await revealOAuthClientSecret(ctx.store, ctx.env);
    if (!secret) {
      return adminJsonResponse(
        {
          error:
            "Client secret was generated before encrypted copy support. Click Generate / Rotate OAuth once to enable Copy."
        },
        { status: 404 }
      );
    }
    return adminJsonResponse({ ok: true, client_secret: secret });
  }

  if (apiPath === "/oauth/revoke-all" && method === "POST") {
    if (request.body && !request.bodyUsed) {
      await request.arrayBuffer().catch(() => {});
    }
    const tokenEpoch = revokeAllOAuthTokens(ctx.store);
    ctx.store.appendAuditLog({
      connector: "admin",
      tool: "oauth_tokens_revoked",
      request_id: null,
      duration_ms: 0,
      status: "ok",
      bytes_in: 0,
      bytes_out: 0
    });
    return adminJsonResponse({
      ok: true,
      token_epoch: tokenEpoch,
      oauth: getOAuthStatus(ctx.store)
    });
  }

  // ---- Zero-Downtime MASTER_KEY Re-Encryption ----
  if (apiPath === "/security/reencrypt" && method === "POST") {
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = z
      .object({ target_key_version: z.number().int().positive().optional() })
      .safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse({ error: "Invalid target_key_version." }, { status: 400 });
    }

    const connectors = ctx.store.listConnectors();
    const currentVersion = ctx.store.getActiveKeyVersion();
    let targetVersion = parsed.data.target_key_version ?? currentVersion;

    // Auto-bump version when PREVIOUS_MASTER_KEY is configured and rows (or OAuth secret) still carry currentVersion
    const oauthEnc = ctx.store.getSetting(OAUTH_CLIENT_SECRET_ENC_KEY);
    if (
      parsed.data.target_key_version === undefined &&
      ctx.env.PREVIOUS_MASTER_KEY?.trim() &&
      (connectors.length > 0 || (oauthEnc && oauthEnc.length > 0))
    ) {
      const oauthVerMatch = oauthEnc ? /^v([1-9]\d*):/.exec(oauthEnc) : null;
      const oauthVer = oauthVerMatch ? Number.parseInt(oauthVerMatch[1]!, 10) : 0;
      const maxRowVer = Math.max(
        ...connectors.map((c) => c.key_version),
        oauthVer
      );
      if (targetVersion <= maxRowVer) {
        targetVersion = maxRowVer + 1;
      }
    }

    const rotatedIds: string[] = [];
    const failedNames: string[] = [];

    for (const connector of connectors) {
      try {
        const keyring: VaultKeyring = {
          masterKey: ctx.env.MASTER_KEY,
          activeKeyVersion: targetVersion,
          ...(ctx.env.PREVIOUS_MASTER_KEY ? { previousMasterKey: ctx.env.PREVIOUS_MASTER_KEY } : {})
        };
        let rotated: { envelope: string; keyVersion: number };
        try {
          rotated = await reencryptEnvelope(connector.encrypted_auth_json, keyring);
        } catch {
          // Handle case where connector was encrypted at currentVersion under MASTER_KEY
          const currentPlain = await decryptEnvelope(connector.encrypted_auth_json, {
            masterKey: ctx.env.MASTER_KEY,
            activeKeyVersion: connector.key_version,
            ...(ctx.env.PREVIOUS_MASTER_KEY ? { previousMasterKey: ctx.env.PREVIOUS_MASTER_KEY } : {})
          });
          rotated = {
            envelope: await encryptEnvelope(currentPlain.plaintext, ctx.env.MASTER_KEY, targetVersion),
            keyVersion: targetVersion
          };
        }

        ctx.store.updateConnector(connector.id, {
          encrypted_auth_json: rotated.envelope,
          key_version: rotated.keyVersion
        });
        rotatedIds.push(connector.id);
      } catch {
        failedNames.push(connector.name);
      }
    }

    // Also re-encrypt OAUTH_CLIENT_SECRET_ENC_KEY when present (prevents Copy Client Secret breakage)
    let oauthSecretReencrypted = false;
    if (oauthEnc && oauthEnc.length > 0) {
      try {
        const oauthKeyring: VaultKeyring = {
          masterKey: ctx.env.MASTER_KEY,
          activeKeyVersion: targetVersion,
          ...(ctx.env.PREVIOUS_MASTER_KEY ? { previousMasterKey: ctx.env.PREVIOUS_MASTER_KEY } : {})
        };
        let rotatedOAuth: { envelope: string; keyVersion: number };
        try {
          rotatedOAuth = await reencryptEnvelope(oauthEnc, oauthKeyring);
        } catch {
          const parsedVerMatch = /^v([1-9]\d*):/.exec(oauthEnc);
          const envVer = parsedVerMatch ? Number.parseInt(parsedVerMatch[1]!, 10) : currentVersion;
          const plain = await decryptEnvelope(oauthEnc, {
            masterKey: ctx.env.MASTER_KEY,
            activeKeyVersion: envVer,
            ...(ctx.env.PREVIOUS_MASTER_KEY ? { previousMasterKey: ctx.env.PREVIOUS_MASTER_KEY } : {})
          });
          rotatedOAuth = {
            envelope: await encryptEnvelope(plain.plaintext, ctx.env.MASTER_KEY, targetVersion),
            keyVersion: targetVersion
          };
        }
        ctx.store.setSetting(OAUTH_CLIENT_SECRET_ENC_KEY, rotatedOAuth.envelope);
        oauthSecretReencrypted = true;
      } catch {
        failedNames.push("oauth_client_secret");
      }
    }

    if (failedNames.length === 0) {
      ctx.store.updateSettings({ active_key_version: targetVersion });
    }
    ctx.invalidateCaches();

    return adminJsonResponse({
      ok: failedNames.length === 0,
      active_key_version: failedNames.length === 0 ? targetVersion : currentVersion,
      rotated_count: rotatedIds.length,
      total_connectors: connectors.length,
      oauth_secret_reencrypted: oauthSecretReencrypted,
      failed_count: failedNames.length,
      ...(failedNames.length > 0 ? { failed_connectors: failedNames } : {})
    });
  }

  // ---- Audit Logs ----
  if (apiPath === "/audit-logs" && method === "GET") {
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
    const logs = ctx.store.listAuditLogs(Number.isFinite(limit) ? limit : 100);
    return adminJsonResponse({ logs });
  }

  // ---- Metadata Backup Export / Import (zero secrets) ----
  if (apiPath === "/backup/export" && method === "GET") {
    return adminJsonResponse(ctx.store.exportMetadataBackup());
  }

  if (apiPath === "/backup/import" && method === "POST") {
    const bodyRes = await readJsonBody();
    if (!bodyRes.ok) {
      return adminJsonResponse({ error: "Malformed JSON body." }, { status: 400 });
    }
    const parsed = BackupImportSchema.safeParse(bodyRes.data);
    if (!parsed.success) {
      return adminJsonResponse(
        { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        { status: 400 }
      );
    }

    let importedPolicies = 0;
    for (const p of parsed.data.local_tool_policies ?? []) {
      ctx.store.upsertLocalToolPolicy({
        tool_key: p.tool_key,
        enabled: p.enabled,
        auto_ai_detect: p.auto_ai_detect,
        ai_locked: p.ai_locked
      });
      importedPolicies++;
    }

    if (parsed.data.settings) {
      ctx.store.updateSettings(parsed.data.settings);
    }

    let updatedConnectors = 0;
    const skippedNewConnectors: string[] = [];
    const skippedSsrfConnectors: Array<{ name: string; reason: string }> = [];
    const existingByName = new Map<string, StoredConnector>(
      ctx.store.listConnectors().map((c) => [c.name, c])
    );

    for (const item of parsed.data.connectors ?? []) {
      const target =
        (item.id ? ctx.store.getConnector(item.id) : null) ?? existingByName.get(item.name) ?? null;
      if (!target) {
        skippedNewConnectors.push(item.name);
        continue;
      }
      if (item.endpoint_url !== undefined) {
        const urlCheck = validateEndpointUrl(item.endpoint_url, { allowLoopbackDev });
        if (!urlCheck.ok) {
          skippedSsrfConnectors.push({ name: item.name, reason: urlCheck.reason });
          continue;
        }
      }
      ctx.store.updateConnector(target.id, {
        ...(item.prefix !== undefined ? { prefix: item.prefix } : {}),
        ...(item.type !== undefined ? { type: item.type } : {}),
        ...(item.endpoint_url !== undefined ? { endpoint_url: item.endpoint_url } : {}),
        ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        ...(item.read_only !== undefined ? { read_only: item.read_only } : {}),
        ...(item.read_only_overrides !== undefined
          ? { read_only_overrides: item.read_only_overrides }
          : {})
      });
      updatedConnectors++;
    }

    ctx.invalidateCaches();
    return adminJsonResponse({
      ok: true,
      imported_policies: importedPolicies,
      updated_connectors: updatedConnectors,
      skipped_new_connectors: skippedNewConnectors,
      skipped_ssrf_connectors: skippedSsrfConnectors
    });
  }

  return adminJsonResponse({ error: "Admin API endpoint not found." }, { status: 404 });
}
