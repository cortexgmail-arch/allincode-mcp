import { z } from "zod";
import type { ErrorCode } from "./errors.js";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
] as const;

export const DEFAULT_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

export const JsonRpcIdSchema = z.union([z.string(), z.number().finite(), z.null()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional()
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional()
});
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const JsonRpcMessageSchema = z.union([JsonRpcRequestSchema, JsonRpcNotificationSchema]);
export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

export const JsonRpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional()
});
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  result: z.unknown()
});
export type JsonRpcSuccessResponse = z.infer<typeof JsonRpcSuccessResponseSchema>;

export const JsonRpcErrorResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  error: JsonRpcErrorObjectSchema
});
export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export const JsonRpcResponseSchema = z.union([
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export const McpToolAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional()
  })
  .strict();
export type McpToolAnnotations = z.infer<typeof McpToolAnnotationsSchema>;

export const McpToolSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: McpToolAnnotationsSchema.optional()
});
export type McpTool = z.infer<typeof McpToolSchema>;

export const McpToolsListResultSchema = z.object({
  tools: z.array(McpToolSchema),
  nextCursor: z.string().optional()
});
export type McpToolsListResult = z.infer<typeof McpToolsListResultSchema>;

export const McpTextContentSchema = z.object({
  type: z.literal("text"),
  text: z.string()
});

export const McpToolCallResultSchema = z.object({
  content: z.array(McpTextContentSchema),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional()
});
export type McpToolCallResult = z.infer<typeof McpToolCallResultSchema>;

export function jsonRpcSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(
  id: JsonRpcId,
  rpcCode: number,
  message: string,
  data?: { code?: ErrorCode; [key: string]: unknown }
): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject =
    data !== undefined ? { code: rpcCode, message, data } : { code: rpcCode, message };
  return { jsonrpc: "2.0", id, error };
}

export function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string") {
    for (const version of SUPPORTED_MCP_PROTOCOL_VERSIONS) {
      if (version === requested) {
        return version;
      }
    }
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "id" in msg;
}
