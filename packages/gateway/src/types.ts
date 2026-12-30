export interface Env {
  GATEWAY_STATE: DurableObjectNamespace;
  MASTER_KEY: string;
  PREVIOUS_MASTER_KEY?: string;
  MCP_CLIENT_TOKEN: string;
  NODE_BRIDGE_TOKEN?: string;
  ADMIN_SECRET_PATH?: string;
  ADMIN_PASSWORD?: string;
  CF_ACCESS_ENABLED?: string;
  ALLOW_LOOPBACK_DEV?: string;
}

export const GATEWAY_SERVICE_NAME = "allincode-mcp";
export const GATEWAY_VERSION = "0.1.0";
export const GLOBAL_DO_NAME = "global";
