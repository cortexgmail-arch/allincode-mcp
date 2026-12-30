#!/usr/bin/env node
/**
 * Outbound HTTPS-443 Long-Poll Bridge for AllInCode-MCP.
 * Runs 4 concurrent outbound HTTPS pollers against the Cloudflare Worker
 * (`/node-poll/next` & `/node-poll/reply`) and forwards JSON-RPC requests
 * to local MCP servers (`node-core`, `cbm`, `serena`) with:
 *   - Per-channel local readiness detection (never advertises a channel until
 *     its local MCP server actually responds 200 OK to `initialize`)
 *   - Automatic `Mcp-Session-Id` handshake caching (including stateless caching
 *     for `mcp-proxy` so `node` & `cbm` never waste extra `initialize` calls)
 *   - Deduplicated session init and bounded timeouts (< Gateway's 15s timeout)
 */

import { gzipSync } from "node:zlib";

const GATEWAY_BASE = (process.env.GATEWAY_URL || "").replace(/\/+$/, "");
const DEDICATED_BRIDGE_TOKEN = (process.env.NODE_BRIDGE_TOKEN || "").trim();
const LEGACY_CLIENT_TOKEN = (process.env.MCP_CLIENT_TOKEN || "").trim();
const BRIDGE_TOKEN = DEDICATED_BRIDGE_TOKEN || LEGACY_CLIENT_TOKEN;
const LOCAL_PROXY_AUTH_TOKEN = (process.env.LOCAL_PROXY_AUTH_TOKEN || "").trim();
const POLL_WORKERS = Number.parseInt(process.env.POLL_WORKERS || "4", 10) || 4;
const WAIT_MS = Number.parseInt(process.env.POLL_WAIT_MS || "8000", 10) || 8000;
const LOCAL_TIMEOUT_MS = Number.parseInt(process.env.POLL_LOCAL_TIMEOUT_MS || "12000", 10) || 12000;
const REPLY_TIMEOUT_MS = 12_000;
const READINESS_INTERVAL_MS = 3_000;
const STATELESS_SESSION = "__stateless__";

function formatError(err) {
  if (!err) return "unknown error";
  const msg = err?.message || String(err);
  const cause = err?.cause;
  if (cause) {
    const code = cause.code || cause.errno || "";
    const cmsg = cause.message || "";
    const detail = [code, cmsg].filter(Boolean).join(" ");
    if (detail && detail !== msg) return `${msg} (${detail})`;
  }
  return msg;
}

if (!GATEWAY_BASE || !BRIDGE_TOKEN) {
  console.error("Missing GATEWAY_URL or NODE_BRIDGE_TOKEN (or legacy MCP_CLIENT_TOKEN) env var.");
  process.exit(1);
}
if (!DEDICATED_BRIDGE_TOKEN && LEGACY_CLIENT_TOKEN) {
  console.warn(
    "[allincode-poll-bridge] DEPRECATION: NODE_BRIDGE_TOKEN is unset; falling back to MCP_CLIENT_TOKEN."
  );
}

// Channel -> local HTTP MCP endpoint map
const CHANNELS = {
  "local-node": process.env.LOCAL_NODE_URL || "http://127.0.0.1:8788/node/mcp",
  "local-cbm": process.env.LOCAL_CBM_URL || "http://127.0.0.1:8788/cbm/mcp",
  "local-serena": process.env.LOCAL_SERENA_URL || "http://127.0.0.1:8791/mcp"
};

const PROXY_CHANNELS = new Set(["local-node", "local-cbm"]);
const STRIPPED_INCOMING_HEADERS = new Set([
  "mcp-session-id",
  "authorization",
  "host",
  "content-length"
]);

function buildLocalAuthHeaders(channel) {
  if (LOCAL_PROXY_AUTH_TOKEN && PROXY_CHANNELS.has(channel)) {
    return { authorization: `Bearer ${LOCAL_PROXY_AUTH_TOKEN}` };
  }
  return {};
}

function normalizeIncomingHeaders(rawHeaders) {
  const out = {};
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (typeof v !== "string") continue;
      const lower = k.toLowerCase();
      if (STRIPPED_INCOMING_HEADERS.has(lower)) continue;
      out[lower] = v;
    }
  }
  return out;
}

const allChannelNames = Object.keys(CHANNELS);
const readyChannels = new Set();
const lastReadinessNote = new Map();
const sessionCache = new Map(); // channel -> Mcp-Session-Id | STATELESS_SESSION
const sessionInitInFlight = new Map(); // channel -> Promise<string | null>

async function ensureLocalSession(channel, targetUrl) {
  const cached = sessionCache.get(channel);
  if (cached) {
    return cached === STATELESS_SESSION ? null : cached;
  }

  const existingPromise = sessionInitInFlight.get(channel);
  if (existingPromise) return existingPromise;

  const initPromise = (async () => {
    const initResp = await fetch(targetUrl, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        ...buildLocalAuthHeaders(channel)
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `init_${Date.now()}`,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "allincode-poll-bridge", version: "1.0.0" }
        }
      })
    });

    const sid = initResp.headers.get("mcp-session-id");
    await initResp.text().catch(() => "");
    if (!initResp.ok) {
      throw new Error(`Local initialize failed for '${channel}' with HTTP ${initResp.status}.`);
    }

    if (sid) {
      sessionCache.set(channel, sid);
      // Send notifications/initialized (required by strict Streamable HTTP servers like Serena)
      await fetch(targetUrl, {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          "mcp-session-id": sid,
          ...buildLocalAuthHeaders(channel)
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
          params: {}
        })
      }).catch(() => {});
      return sid;
    }

    sessionCache.set(channel, STATELESS_SESSION);
    return null;
  })();

  sessionInitInFlight.set(channel, initPromise);
  try {
    return await initPromise;
  } finally {
    if (sessionInitInFlight.get(channel) === initPromise) {
      sessionInitInFlight.delete(channel);
    }
  }
}

async function probeLocalChannelReady(channel) {
  const targetUrl = CHANNELS[channel];
  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      signal: AbortSignal.timeout(4_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        ...buildLocalAuthHeaders(channel)
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `ready_${Date.now()}`,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "allincode-poll-bridge", version: "1.0.0" }
        }
      })
    });
    const sid = resp.headers.get("mcp-session-id");
    await resp.text().catch(() => "");
    if (resp.ok) {
      if (sid) {
        sessionCache.set(channel, sid);
        await fetch(targetUrl, {
          method: "POST",
          signal: AbortSignal.timeout(4_000),
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            "mcp-session-id": sid,
            ...buildLocalAuthHeaders(channel)
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
            params: {}
          })
        }).catch(() => {});
      } else {
        sessionCache.set(channel, STATELESS_SESSION);
      }
      return { ok: true, note: "200 OK" };
    }
    return { ok: false, note: `HTTP ${resp.status}` };
  } catch (err) {
    return { ok: false, note: String(err?.cause?.code || err?.message || err) };
  }
}

async function forwardToLocal(job) {
  const targetUrl = CHANNELS[job.channel];
  if (!targetUrl) {
    return {
      status: 404,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: `Unknown poll channel '${job.channel}'.` })
    };
  }

  let parsedBody = null;
  try {
    parsedBody = JSON.parse(job.body);
  } catch {
    parsedBody = null;
  }
  const isInitialize = parsedBody && parsedBody.method === "initialize";

  const makeHeaders = (sid) => {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...normalizeIncomingHeaders(job.headers),
      ...buildLocalAuthHeaders(job.channel)
    };
    if (sid && !isInitialize) {
      h["mcp-session-id"] = sid;
    }
    return h;
  };

  let sid = null;
  if (!isInitialize) {
    // Always use the bridge-local session ID (never leak remote client mcp-session-id)
    sid = await ensureLocalSession(job.channel, targetUrl);
  }

  let resp = await fetch(targetUrl, {
    method: "POST",
    signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
    headers: makeHeaders(sid),
    body: job.body
  });

  // Auto-reinitialize once if upstream rejected a stale session
  if (!isInitialize && (resp.status === 400 || resp.status === 404)) {
    sessionCache.delete(job.channel);
    const freshSid = await ensureLocalSession(job.channel, targetUrl);
    resp = await fetch(targetUrl, {
      method: "POST",
      signal: AbortSignal.timeout(LOCAL_TIMEOUT_MS),
      headers: makeHeaders(freshSid),
      body: job.body
    });
  }

  const respText = await resp.text();
  const outHeaders = {};
  const ct = resp.headers.get("content-type");
  if (ct) outHeaders["content-type"] = ct;
  const newSid = resp.headers.get("mcp-session-id");
  if (newSid) {
    outHeaders["mcp-session-id"] = newSid;
    sessionCache.set(job.channel, newSid);
  }
  return { status: resp.status, headers: outHeaders, body: respText };
}

async function submitReplyWithRetry(reqId, result) {
  const payloadStr = JSON.stringify({
    req_id: reqId,
    status: result.status,
    headers: result.headers,
    body: result.body
  });
  const useGzip = payloadStr.length >= 1024;
  const bodyToSend = useGzip ? gzipSync(Buffer.from(payloadStr, "utf8")) : payloadStr;
  const retryDelays = [250, 500, 1000, 1500];

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const headers = {
        authorization: `Bearer ${BRIDGE_TOKEN}`,
        "content-type": "application/json"
      };
      if (useGzip) {
        headers["content-encoding"] = "gzip";
      }
      const resp = await fetch(`${GATEWAY_BASE}/node-poll/reply`, {
        method: "POST",
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
        headers,
        body: bodyToSend
      });
      if (resp.ok) {
        return;
      }
      const errText = await resp.text().catch(() => "");
      if (resp.status >= 400 && resp.status < 500) {
        console.error(`[allincode-poll-bridge] reply HTTP ${resp.status} for ${reqId}: ${errText.slice(0, 200)}`);
        return;
      }
      console.error(`[allincode-poll-bridge] reply HTTP ${resp.status} for ${reqId} (attempt ${attempt + 1})`);
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      }
    } catch (err) {
      if (attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      } else {
        console.error(`[allincode-poll-bridge] reply failed for ${reqId}: ${formatError(err)}`);
      }
    }
  }
}

async function announceChannelNow(channel) {
  // Send a short long-poll so GatewayStateDO immediately auto-seeds & probes the newly ready channel
  try {
    const res = await fetch(`${GATEWAY_BASE}/node-poll/next`, {
      method: "POST",
      signal: AbortSignal.timeout(12_000),
      headers: {
        authorization: `Bearer ${BRIDGE_TOKEN}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ channels: [channel], wait_ms: 5_000 })
    });
    if (res.status === 200) {
      const job = await res.json();
      let result;
      try {
        result = await forwardToLocal(job);
      } catch (err) {
        result = {
          status: 502,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: String(err?.message || err) })
        };
      }
      await submitReplyWithRetry(job.req_id, result);
    }
  } catch {
    // Main poll loops will also pick it up
  }
}

let pollersStarted = false;
function ensurePollersStarted() {
  if (pollersStarted) return;
  pollersStarted = true;
  console.log(
    `[allincode-poll-bridge] starting ${POLL_WORKERS} HTTPS-443 pollers -> ${GATEWAY_BASE}`
  );
  for (let i = 1; i <= POLL_WORKERS; i++) {
    pollLoop(i);
  }
}

async function readinessLoop() {
  while (true) {
    const pending = allChannelNames.filter((ch) => !readyChannels.has(ch));
    if (pending.length === 0) {
      return;
    }
    await Promise.all(
      pending.map(async (ch) => {
        const res = await probeLocalChannelReady(ch);
        if (res.ok) {
          readyChannels.add(ch);
          console.log(`[allincode-poll-bridge] local channel READY: ${ch} (${CHANNELS[ch]})`);
          if (pollersStarted) {
            void announceChannelNow(ch);
          } else {
            ensurePollersStarted();
          }
        } else if (lastReadinessNote.get(ch) !== res.note) {
          lastReadinessNote.set(ch, res.note);
          console.log(`[allincode-poll-bridge] waiting for ${ch} (${CHANNELS[ch]}): ${res.note}`);
        }
      })
    );
    await new Promise((r) => setTimeout(r, READINESS_INTERVAL_MS));
  }
}

async function pollLoop(workerId) {
  let backoffMs = 500;
  while (true) {
    const activeChannels = Array.from(readyChannels);
    if (activeChannels.length === 0) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    try {
      const res = await fetch(`${GATEWAY_BASE}/node-poll/next`, {
        method: "POST",
        signal: AbortSignal.timeout(WAIT_MS + 10_000),
        headers: {
          authorization: `Bearer ${BRIDGE_TOKEN}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ channels: activeChannels, wait_ms: WAIT_MS })
      });

      if (res.status === 204) {
        backoffMs = 500;
        continue;
      }

      if (!res.ok) {
        console.error(`[poller-${workerId}] /node-poll/next HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 8000);
        continue;
      }

      backoffMs = 500;
      const job = await res.json();
      let result;
      try {
        result = await forwardToLocal(job);
      } catch (err) {
        result = {
          status: 502,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: String(err?.message || err) })
        };
      }

      await submitReplyWithRetry(job.req_id, result);
    } catch (err) {
      console.error(`[poller-${workerId}] loop error: ${formatError(err)}`);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 8000);
    }
  }
}

console.log(
  `[allincode-poll-bridge] waiting for local MCP channels before polling ${GATEWAY_BASE}: ${allChannelNames.join(", ")}`
);
void readinessLoop();
