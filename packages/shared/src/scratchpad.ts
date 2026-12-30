import { z } from "zod";

export const SCRATCH_MAX_BYTES = 256 * 1024;
export const SCRATCH_KEY_REGEX = /^[a-zA-Z0-9._:/-]{1,200}$/;

export const SCRATCHPAD_GUIDANCE =
  "Recommended temporary cloud workspace for storing execution plans (especially large multi-step plans), progress checklists, reusable prompts, compact patches, and temporary test notes. Prefer storing your active plan and checklist here so the local repository stays clean, execution remains fast, and task state persists seamlessly across sessions or when the local node is offline. Do not mirror full repositories here.";

export const ScratchKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(SCRATCH_KEY_REGEX, "Key may contain only letters, digits, and . _ : / - characters.");

export const ScratchWriteInputSchema = z
  .object({
    key: ScratchKeySchema,
    content: z.string(),
    ttl_hours: z.number().positive().finite().max(24 * 365).optional(),
    request_id: z.string().min(1).max(128).optional()
  })
  .strict();
export type ScratchWriteInput = z.infer<typeof ScratchWriteInputSchema>;

export const ScratchReadInputSchema = z
  .object({
    key: ScratchKeySchema
  })
  .strict();
export type ScratchReadInput = z.infer<typeof ScratchReadInputSchema>;

export const ScratchListInputSchema = z
  .object({
    prefix: z.string().max(200).optional()
  })
  .strict();
export type ScratchListInput = z.infer<typeof ScratchListInputSchema>;

export const ScratchDeleteInputSchema = z
  .object({
    key: ScratchKeySchema,
    request_id: z.string().min(1).max(128).optional()
  })
  .strict();
export type ScratchDeleteInput = z.infer<typeof ScratchDeleteInputSchema>;

export interface ScratchpadEntrySummary {
  key: string;
  content_sha256: string;
  size_bytes: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

export interface ScratchpadEntry extends ScratchpadEntrySummary {
  content: string;
}
