#!/usr/bin/env node
/**
 * Outbound HTTPS-443 Long-Poll Bridge for AllInCode-MCP.
 * Runs 4 concurrent outbound HTTPS pollers against the Cloudflare Worker
 * (`/node-poll/next` & `/node-poll/reply`) and forwards JSON-RPC requests
 * to local MCP servers (`node-core`, `cbm`, `serena`) with automatic
 * `Mcp-Session-Id` handshake caching.
 */

const GATEWAY_BASE = (process.env.GATEWAY_URL || "").replace(/\/+$/, "");
const CLIENT_TOKEN = (process.env.MCP_CLIENT_TOKEN || "").trim();
const POLL_WORKERS = Number.parseInt(process.env.POLL_WORKERS || "4", 10) || 4;
const WAIT_MS = Number.parseInt(process.env.POLL_WAIT_MS || "20000", 10) || 20000;

if (!GATEWAY_BASE || !CLIENT_TOKEN) {
  console.error("Missing GATEWAY_URL or MCP_CLIENT_TOKEN env var.");
  process.exit(1);
}

// Channel -> local HTTP MCP endpoint map
const CHANNELS = {
  "local-node": process.env.LOCAL_NODE_URL || "http://127.0.0.1:8788/node/mcp",
  "local-cbm": process.env.LOCAL_CBM_URL || "http://127.0.0.1:8788/cbm/mcp",
  "local-serena": process.env.LOCAL_SERENA_URL || "http://127.0.0.1:8791/mcp"
};

const channelNames = Object.keys(CHANNELS);
const sessionCache = new Map(); // channel -> Mcp-Session-Id

async function ensureLocalSession(channel, targetUrl) {
  const cached = sessionCache.get(channel);
  if (cached) return cached;

  const initResp = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `init_${Date.now()}`,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "allincode-poll-bridge", version: "0.1.0" }
      }
    })
  });

  const sid = initResp.headers.get("mcp-session-id") || initResp.headers.get("Mcp-Session-Id");
  await initResp.text().catch(() => "");
  if (sid) {
    sessionCache.set(channel, sid);
    // Send notifications/initialized (required by strict Streamable HTTP servers like Serena)
    await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        "Mcp-Session-Id": sid
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {}
      })
    }).catch(() => {});
  }
  return sid || null;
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
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...(job.headers || {})
    };
    if (sid && !isInitialize) {
      h["Mcp-Session-Id"] = sid;
    }
    return h;
  };

  let sid = null;
  if (!isInitialize) {
    sid = job.headers?.["Mcp-Session-Id"] || job.headers?.["mcp-session-id"] || (await ensureLocalSession(job.channel, targetUrl));
  }

  let resp = await fetch(targetUrl, {
    method: "POST",
    headers: makeHeaders(sid),
    body: job.body
  });

  // Auto-reinitialize once if upstream rejected a stale session
  if (!isInitialize && (resp.status === 400 || resp.status === 404)) {
    sessionCache.delete(job.channel);
    const freshSid = await ensureLocalSession(job.channel, targetUrl);
    if (freshSid) {
      resp = await fetch(targetUrl, {
        method: "POST",
        headers: makeHeaders(freshSid),
        body: job.body
      });
    }
  }

  const respText = await resp.text();
  const outHeaders = {};
  const ct = resp.headers.get("content-type");
  if (ct) outHeaders["content-type"] = ct;
  const newSid = resp.headers.get("mcp-session-id");
  if (newSid) {
    outHeaders["Mcp-Session-Id"] = newSid;
    sessionCache.set(job.channel, newSid);
  }
  return { status: resp.status, headers: outHeaders, body: respText };
}

async function pollLoop(workerId) {
  let backoffMs = 500;
  while (true) {
    try {
      const res = await fetch(`${GATEWAY_BASE}/node-poll/next`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CLIENT_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ channels: channelNames, wait_ms: WAIT_MS })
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

      await fetch(`${GATEWAY_BASE}/node-poll/reply`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CLIENT_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          req_id: job.req_id,
          status: result.status,
          headers: result.headers,
          body: result.body
        })
      });
    } catch (err) {
      console.error(`[poller-${workerId}] loop error:`, err?.message || err);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 8000);
    }
  }
}

console.log(
  `[allincode-poll-bridge] starting ${POLL_WORKERS} HTTPS-443 pollers -> ${GATEWAY_BASE} for channels: ${channelNames.join(", ")}`
);
for (let i = 1; i <= POLL_WORKERS; i++) {
  pollLoop(i);
}
