import { z } from "zod";

export const ConnectorTypeSchema = z.enum(["remote_http_mcp", "tunnel_node"]);
export type ConnectorType = z.infer<typeof ConnectorTypeSchema>;

export const EncryptedAuthPayloadSchema = z
  .object({
    headers: z.record(z.string().min(1), z.string())
  })
  .strict();
export type EncryptedAuthPayload = z.infer<typeof EncryptedAuthPayloadSchema>;

export const ReadOnlyOverridesSchema = z
  .object({
    allow: z.array(z.string().min(1)).optional(),
    deny: z.array(z.string().min(1)).optional()
  })
  .strict();
export type ReadOnlyOverrides = z.infer<typeof ReadOnlyOverridesSchema>;

export const CONNECTOR_PREFIX_REGEX = /^[a-z0-9_]*$/;

export const ConnectorRecordSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(128),
    prefix: z.string().max(32).regex(CONNECTOR_PREFIX_REGEX),
    type: ConnectorTypeSchema,
    endpoint_url: z.string().url(),
    encrypted_auth_json: z.string().min(1),
    token_hint: z.string().max(32),
    key_version: z.number().int().positive(),
    enabled: z.boolean(),
    read_only: z.boolean(),
    read_only_overrides: ReadOnlyOverridesSchema,
    cached_tools_json: z.string().nullable(),
    last_seen_at: z.number().int().nullable(),
    last_error: z.string().nullable(),
    created_at: z.number().int(),
    updated_at: z.number().int()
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
export type ConnectorRecord = z.infer<typeof ConnectorRecordSchema>;

export const ConnectorCreateInputSchema = z
  .object({
    name: z.string().min(1).max(128),
    prefix: z.string().max(32).regex(CONNECTOR_PREFIX_REGEX),
    type: ConnectorTypeSchema,
    endpoint_url: z.string().url(),
    auth: EncryptedAuthPayloadSchema,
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
export type ConnectorCreateInput = z.infer<typeof ConnectorCreateInputSchema>;

/**
 * Returns a masked display hint showing at most the last 4 characters of a secret.
 * Never returns the full secret.
 */
export function maskTokenHint(secret: string | undefined): string {
  const trimmed = (secret ?? "").trim();
  if (trimmed.length === 0) {
    return "none";
  }
  const withoutBearer = trimmed.replace(/^bearer\s+/i, "");
  if (withoutBearer.length <= 4) {
    return "••••";
  }
  return `••••${withoutBearer.slice(-4)}`;
}

/**
 * Derives a masked hint from a multi-header auth payload (supports Bearer tokens
 * and Cloudflare Zero Trust CF-Access-Client-Id + CF-Access-Client-Secret).
 */
export function deriveAuthTokenHint(payload: EncryptedAuthPayload): string {
  const entries = Object.entries(payload.headers);
  if (entries.length === 0) {
    return "none";
  }
  const findHeader = (target: string): string | undefined => {
    const lower = target.toLowerCase();
    for (const [k, v] of entries) {
      if (k.toLowerCase() === lower) {
        return v;
      }
    }
    return undefined;
  };
  const bearer = findHeader("authorization");
  if (bearer) {
    return maskTokenHint(bearer);
  }
  const accessSecret = findHeader("cf-access-client-secret");
  if (accessSecret) {
    return maskTokenHint(accessSecret);
  }
  const firstValue = entries[0]?.[1];
  return maskTokenHint(firstValue);
}
