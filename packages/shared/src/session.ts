import { z } from "zod";

export const RuntimeModeSchema = z.enum(["docker", "native"]);
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;

export const NetworkModeSchema = z.enum(["none", "scoped", "host"]);
export type NetworkMode = z.infer<typeof NetworkModeSchema>;

export const SessionResourcesSchema = z
  .object({
    cpu_cores: z.number().int().min(1).max(128).optional(),
    ram_gb_estimate: z.number().positive().max(1024).optional(),
    safety_margin_pct: z.number().min(0).max(100).default(15),
    network_mode: NetworkModeSchema.default("scoped")
  })
  .strict();
export type SessionResources = z.infer<typeof SessionResourcesSchema>;

export const SessionInitPayloadSchema = z
  .object({
    node_id: z.string().min(1).max(128).optional(),
    project_dir: z.string().min(1).max(512),
    languages: z.array(z.string().min(1).max(64)).default([]),
    runtime: RuntimeModeSchema.default("docker"),
    enable: z.array(z.string().min(1).max(64)).optional(),
    disable: z.array(z.string().min(1).max(64)).optional(),
    resources: SessionResourcesSchema.optional()
  })
  .strict();
export type SessionInitPayload = z.infer<typeof SessionInitPayloadSchema>;
