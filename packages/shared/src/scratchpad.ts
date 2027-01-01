import { z } from "zod";

export const SCRATCH_MAX_BYTES = 256 * 1024;
export const SCRATCH_KEY_REGEX = /^[a-zA-Z0-9._:/-]{1,200}$/;
export const SCRATCH_STALE_DEFAULT_HOURS = 168; // 7 days

export const SCRATCHPAD_GUIDANCE =
  "Shared cloud workspace for cross-session and multi-agent continuity: store handoff briefs (<project>/handoff.md), compaction-resistant architecture decisions & red lines (<project>/decisions.md), multi-step execution plans, progress checklists, audit reports, PR drafts, benchmarks, and offline plans. Use scratch_append for incremental logs, scratch_search to find notes across keys, and expected_sha256 when updating shared keys concurrently. Anti-rot rules: namespace keys by <project>/, overwrite a single canonical key instead of spawning dated duplicates, set ttl_hours on temporary drafts/logs, check is_stale/age_hours in scratch_list (entries untouched >= 7d are flagged stale) before trusting old notes, and clean up finished or stale work with scratch_delete(prefix, only_stale?). Never store secrets, credentials, or full repositories here.";

export const ScratchKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(SCRATCH_KEY_REGEX, "Key may contain only letters, digits, and . _ : / - characters.");

export const ScratchSha256Schema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "expected_sha256 must be a 64-character hex SHA-256 digest.");

export const ScratchWriteInputSchema = z
  .object({
    key: ScratchKeySchema,
    content: z.string(),
    ttl_hours: z.number().positive().finite().max(24 * 365).optional(),
    expected_sha256: ScratchSha256Schema.optional(),
    request_id: z.string().min(1).max(128).optional()
  })
  .strict();
export type ScratchWriteInput = z.infer<typeof ScratchWriteInputSchema>;

export const ScratchAppendInputSchema = z
  .object({
    key: ScratchKeySchema,
    content: z.string(),
    separator: z.string().max(64).optional(),
    ttl_hours: z.number().positive().finite().max(24 * 365).optional(),
    expected_sha256: ScratchSha256Schema.optional(),
    request_id: z.string().min(1).max(128).optional()
  })
  .strict();
export type ScratchAppendInput = z.infer<typeof ScratchAppendInputSchema>;

export const ScratchReadInputSchema = z
  .object({
    key: ScratchKeySchema
  })
  .strict();
export type ScratchReadInput = z.infer<typeof ScratchReadInputSchema>;

export const ScratchListInputSchema = z
  .object({
    prefix: z.string().max(200).optional(),
    include_stale: z.boolean().optional(),
    stale_after_hours: z.number().positive().finite().max(24 * 365).optional()
  })
  .strict();
export type ScratchListInput = z.infer<typeof ScratchListInputSchema>;

export const ScratchSearchInputSchema = z
  .object({
    query: z.string().min(1).max(500),
    prefix: z.string().max(200).optional(),
    case_sensitive: z.boolean().optional(),
    max_results: z.number().int().min(1).max(200).optional(),
    include_stale: z.boolean().optional(),
    stale_after_hours: z.number().positive().finite().max(24 * 365).optional()
  })
  .strict();
export type ScratchSearchInput = z.infer<typeof ScratchSearchInputSchema>;

export const ScratchDeleteInputSchema = z
  .object({
    key: ScratchKeySchema.optional(),
    prefix: z.string().min(1).max(200).optional(),
    only_stale: z.boolean().optional(),
    stale_after_hours: z.number().positive().finite().max(24 * 365).optional(),
    request_id: z.string().min(1).max(128).optional()
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasKey = data.key !== undefined;
    const hasPrefix = data.prefix !== undefined;
    if (hasKey === hasPrefix) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide exactly one of 'key' or 'prefix'."
      });
    }
    if (hasKey && (data.only_stale !== undefined || data.stale_after_hours !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "'only_stale' and 'stale_after_hours' can only be used with 'prefix'."
      });
    }
  });
export type ScratchDeleteInput = z.infer<typeof ScratchDeleteInputSchema>;

export interface ScratchpadEntrySummary {
  key: string;
  content_sha256: string;
  size_bytes: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

export interface ScratchpadListEntry extends ScratchpadEntrySummary {
  age_hours: number;
  is_stale: boolean;
}

export interface ScratchpadEntry extends ScratchpadEntrySummary {
  content: string;
}

export interface ScratchpadSearchMatch {
  key: string;
  line: number;
  text: string;
  updated_at: number;
  age_hours: number;
  is_stale: boolean;
}
