import { GATEWAY_SERVICE_NAME, GATEWAY_VERSION } from "../types.js";

/**
 * Renders the self-contained, zero-CDN, ultra-lightweight 3-Tab Admin Control Plane.
 * All dynamic values are rendered via `textContent` / DOM APIs (XSS-safe).
 */
export function renderAdminUi(basePath: string): string {
  const safeBasePath = JSON.stringify(basePath);
  const safeService = JSON.stringify(GATEWAY_SERVICE_NAME);
  const safeVersion = JSON.stringify(GATEWAY_VERSION);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>AllInCode MCP Gateway — Admin</title>
<style>
:root{
  --bg:#0b1120;--panel:#111a2e;--panel2:#16223b;--border:#243352;
  --text:#e5edf9;--muted:#8fa3c4;--accent:#3b82f6;--accent-h:#2563eb;
  --ok:#10b981;--warn:#f59e0b;--err:#ef4444;--chip:#1d2c4a;
  --radius:12px;--shadow:0 10px 30px rgba(0,0,0,.35);
}
*{box-sizing:border-box}
body{
  margin:0;background:radial-gradient(1200px 600px at 10% -10%,#172554 0%,var(--bg) 55%);
  color:var(--text);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;min-height:100vh;
}
.wrap{max-width:1120px;margin:0 auto;padding:20px 16px 48px}
.hidden{display:none!important}
.card{background:var(--panel);border:1px solid var(--border);border-radius:var(--radius);padding:18px;box-shadow:var(--shadow)}
.login-box{max-width:380px;margin:12vh auto}
.login-box h1{margin:0 0 6px;font-size:20px}
.login-box p{margin:0 0 18px;color:var(--muted);font-size:13px}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:16px}
.brand{display:flex;align-items:center;gap:10px}
.logo{width:34px;height:34px;border-radius:9px;background:linear-gradient(135deg,#3b82f6,#06b6d4);display:grid;place-items:center;font-weight:800;font-size:15px;color:#fff}
.brand-title{font-weight:700;font-size:16px;letter-spacing:-.01em}
.brand-sub{color:var(--muted);font-size:12px}
.kill-banner{background:rgba(239,68,68,.16);border:1px solid rgba(239,68,68,.55);color:#fecaca;padding:10px 14px;border-radius:10px;margin-bottom:16px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:10px}
.tabs{display:flex;gap:6px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:4px;margin-bottom:18px;overflow-x:auto}
.tab-btn{appearance:none;border:0;background:transparent;color:var(--muted);padding:9px 16px;border-radius:7px;font-weight:600;font-size:13px;cursor:pointer;white-space:nowrap;transition:.15s}
.tab-btn:hover{color:var(--text);background:rgba(255,255,255,.04)}
.tab-btn.active{background:var(--accent);color:#fff}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
h2{margin:0;font-size:16px}
h3{margin:0 0 10px;font-size:14px;color:var(--text)}
.muted{color:var(--muted);font-size:12px}
button,.btn{
  appearance:none;border:1px solid var(--border);background:var(--panel2);color:var(--text);
  padding:7px 13px;border-radius:8px;font-weight:600;font-size:12.5px;cursor:pointer;transition:.15s;
}
button:hover{border-color:#3b5280;background:#1c2b4a}
button:disabled{opacity:.55;cursor:not-allowed}
.btn-primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-primary:hover{background:var(--accent-h);border-color:var(--accent-h)}
.btn-danger{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.4);color:#fca5a5}
.btn-danger:hover{background:rgba(239,68,68,.24)}
.btn-sm{padding:5px 10px;font-size:12px}
input,select,textarea{
  width:100%;background:#0a1020;border:1px solid var(--border);color:var(--text);
  border-radius:8px;padding:8px 10px;font:13px/1.4 inherit;outline:none;
}
input:focus,select:focus,textarea:focus{border-color:var(--accent)}
label.field{display:block;font-size:12px;color:var(--muted);margin-bottom:4px;font-weight:600}
.grid{display:grid;gap:12px}
.grid-2{grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
.grid-4{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}
.form-panel{margin-bottom:16px;background:var(--panel2)}
details.sub{margin-top:10px;border:1px dashed var(--border);border-radius:8px;padding:10px 12px}
details.sub summary{cursor:pointer;font-size:12.5px;color:var(--muted);font-weight:600}
.srv-card{display:flex;flex-direction:column;gap:10px;background:var(--panel);border:1px solid var(--border);border-radius:var(--radius);padding:14px 16px}
.srv-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.srv-name{font-weight:700;font-size:15px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;background:var(--chip);color:var(--muted);border:1px solid var(--border)}
.badge-ok{background:rgba(16,185,129,.14);color:#6ee7b7;border-color:rgba(16,185,129,.45)}
.badge-warn{background:rgba(245,158,11,.14);color:#fcd34d;border-color:rgba(245,158,11,.45)}
.badge-err{background:rgba(239,68,68,.14);color:#fca5a5;border-color:rgba(239,68,68,.45)}
.diag-line{font-size:12px;color:#fca5a5;background:rgba(239,68,68,.09);border:1px solid rgba(239,68,68,.25);padding:6px 10px;border-radius:7px;word-break:break-word}
.diag-line.warn{color:#fde68a;background:rgba(245,158,11,.09);border-color:rgba(245,158,11,.25)}
.srv-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:6px;border-top:1px solid rgba(36,51,82,.65)}
.switch{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);cursor:pointer;user-select:none}
.switch input{width:auto;accent-color:var(--accent);cursor:pointer}
.policy-row{display:grid;grid-template-columns:1.5fr repeat(3,auto);gap:12px;align-items:center;padding:12px 14px;border-bottom:1px solid rgba(36,51,82,.7)}
.policy-row:last-child{border-bottom:0}
.policy-key{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-weight:700;font-size:13px}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:7px 9px;border-bottom:1px solid rgba(36,51,82,.6);white-space:nowrap}
th{color:var(--muted);font-weight:600;background:rgba(10,16,32,.4)}
.toast{position:fixed;bottom:18px;right:18px;background:#1e293b;border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:9px;box-shadow:var(--shadow);font-size:13px;max-width:360px;z-index:50}
.toast.err{border-color:rgba(239,68,68,.6);color:#fecaca}
.toast.ok{border-color:rgba(16,185,129,.6);color:#a7f3d0}
.row-gap{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.spacer{flex:1}
.oauth-meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.copy-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.copy-label{font-size:11.5px;color:var(--muted);font-weight:600}
.copy-row{display:flex;align-items:center;gap:6px;background:#0a1020;border:1px solid var(--border);border-radius:8px;padding:5px 6px 5px 10px;min-width:0}
.copy-val{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.copy-btn{flex-shrink:0;padding:4px 10px;font-size:11.5px;min-width:56px;text-align:center}
@media(max-width:680px){
  .policy-row{grid-template-columns:1fr;gap:8px}
}
</style>
</head>
<body>
<div class="wrap">
  <section id="loginView" class="card login-box hidden">
    <h1>AllInCode MCP Gateway</h1>
    <p>Enter your admin password to manage connectors, local tool override locks, and security settings.</p>
    <form id="loginForm" class="grid">
      <div>
        <label class="field" for="loginPassword">Admin Password</label>
        <input id="loginPassword" type="password" autocomplete="current-password" required placeholder="••••••••••••">
      </div>
      <div id="loginError" class="diag-line hidden"></div>
      <button type="submit" class="btn-primary">Sign In</button>
    </form>
  </section>

  <section id="appView" class="hidden">
    <header>
      <div class="brand">
        <div class="logo">AC</div>
        <div>
          <div class="brand-title" id="brandName">AllInCode MCP Gateway</div>
          <div class="brand-sub" id="brandMeta">Control Plane</div>
        </div>
      </div>
      <div class="row-gap">
        <span id="authBadge" class="badge">Session</span>
        <button id="refreshBtn" class="btn-sm" type="button">Refresh</button>
        <button id="logoutBtn" class="btn-sm" type="button">Logout</button>
      </div>
    </header>

    <div id="killBanner" class="kill-banner hidden">
      <span>Global Kill Switch is ACTIVE — all mutating local, remote, and scratchpad calls are blocked.</span>
      <button id="killOffQuickBtn" class="btn-sm btn-danger" type="button">Turn Off</button>
    </div>

    <nav class="tabs" role="tablist">
      <button class="tab-btn active" type="button" data-tab="servers">MCP Servers</button>
      <button class="tab-btn" type="button" data-tab="tools">Local Tools</button>
      <button class="tab-btn" type="button" data-tab="settings">Settings &amp; Security</button>
    </nav>

    <!-- Tab 1: MCP Servers -->
    <div id="tab-servers" class="tab-pane">
      <div class="toolbar">
        <div>
          <h2>MCP Servers</h2>
          <div class="muted">Remote cloud HTTP MCP servers and Zero Trust local tunnel nodes.</div>
        </div>
        <button id="toggleAddFormBtn" class="btn-primary" type="button">+ Add MCP Server</button>
      </div>

      <div id="addConnectorPanel" class="card form-panel hidden">
        <h3>Add MCP Server</h3>
        <form id="addConnectorForm" class="grid">
          <div class="grid grid-2">
            <div>
              <label class="field" for="cName">Name</label>
              <input id="cName" required placeholder="github or desktop-win">
            </div>
            <div>
              <label class="field" for="cType">Type</label>
              <select id="cType">
                <option value="remote_http_mcp">remote_http_mcp (Cloud API)</option>
                <option value="tunnel_node">tunnel_node (Local PC / VPS)</option>
              </select>
            </div>
            <div>
              <label class="field" for="cEndpoint">Endpoint URL</label>
              <input id="cEndpoint" required placeholder="https://api.github.com/mcp">
            </div>
            <div id="prefixWrap">
              <label class="field" for="cPrefix">Namespace Prefix</label>
              <input id="cPrefix" placeholder="gh_">
            </div>
          </div>

          <div class="grid grid-2">
            <div>
              <label class="field" for="cBearer">Bearer Token (optional)</label>
              <input id="cBearer" type="password" autocomplete="off" placeholder="ghp_... or API token">
            </div>
            <div style="display:flex;align-items:flex-end;gap:14px;padding-bottom:6px">
              <label class="switch"><input id="cEnabled" type="checkbox" checked> Enabled</label>
              <label class="switch"><input id="cReadOnly" type="checkbox"> Read-Only</label>
            </div>
          </div>

          <details class="sub">
            <summary>Custom / Zero Trust Headers (CF-Access-Client-Id &amp; Secret)</summary>
            <div class="grid grid-2" style="margin-top:10px">
              <div>
                <label class="field" for="cCfId">CF-Access-Client-Id</label>
                <input id="cCfId" autocomplete="off" placeholder="xxxxxxxx.access">
              </div>
              <div>
                <label class="field" for="cCfSecret">CF-Access-Client-Secret</label>
                <input id="cCfSecret" type="password" autocomplete="off" placeholder="••••••••">
              </div>
            </div>
          </details>

          <div class="row-gap">
            <button type="submit" class="btn-primary">Save Server</button>
            <button type="button" id="cancelAddBtn">Cancel</button>
          </div>
        </form>
      </div>

      <div id="connectorsList" class="grid"></div>
    </div>

    <!-- Tab 2: Local Tools -->
    <div id="tab-tools" class="tab-pane hidden">
      <div class="toolbar">
        <div>
          <h2>Local Tools &amp; AI Override Locks</h2>
          <div class="muted">Default-ON tools start checked. Check <strong>Lock from AI</strong> to stop AI sessions from turning a tool on or off.</div>
        </div>
      </div>
      <div class="card" style="padding:0;overflow:hidden">
        <div id="policiesList"></div>
      </div>
    </div>

    <!-- Tab 3: Settings & Security -->
    <div id="tab-settings" class="tab-pane hidden">
      <div class="grid">
        <div class="card" id="killCard">
          <div class="toolbar" style="margin-bottom:0">
            <div>
              <h3>Global Kill Switch</h3>
              <div class="muted">Immediately blocks all mutating calls across local nodes, remote connectors, and scratchpad.</div>
            </div>
            <label class="switch" style="font-weight:700;color:var(--text)">
              <input id="sKillSwitch" type="checkbox"> Active
            </label>
          </div>
        </div>

        <div class="grid grid-2">
          <div class="card">
            <h3>Security &amp; Keys</h3>
            <div class="grid" style="gap:8px;margin-bottom:12px">
              <div class="row-gap"><span class="muted">Active Key Version:</span><span id="sKeyVersion" class="badge">v1</span></div>
              <div class="row-gap"><span class="muted">Admin Auth Mode:</span><span id="sAuthMode" class="badge">—</span></div>
              <div class="row-gap"><span class="muted">PREVIOUS_MASTER_KEY:</span><span id="sPrevKey" class="badge">Unset</span></div>
            </div>
            <button id="reencryptBtn" class="btn-primary btn-sm" type="button">Re-Encrypt All Connectors</button>
          </div>

          <div class="card">
            <h3>OAuth 2.1 (MCP Clients — Web / Desktop)</h3>
            <div class="oauth-meta">
              <span class="muted">Status:</span><span id="sOAuthStatus" class="badge">Not configured</span>
              <span class="muted" style="margin-left:6px">Token Epoch:</span><span id="sOAuthEpoch" class="badge">1</span>
            </div>
            <div class="grid" style="gap:10px;margin-bottom:12px">
              <div class="copy-field">
                <span class="copy-label">MCP Server URL</span>
                <div class="copy-row">
                  <span id="sMcpUrl" class="copy-val">—</span>
                  <button id="copyMcpUrlBtn" class="copy-btn" type="button">Copy</button>
                </div>
              </div>
              <div class="copy-field">
                <span class="copy-label">Client ID</span>
                <div class="copy-row">
                  <span id="sOAuthClientId" class="copy-val">—</span>
                  <button id="copyOAuthIdBtn" class="copy-btn" type="button" disabled>Copy</button>
                </div>
              </div>
              <div class="copy-field">
                <span class="copy-label">Client Secret</span>
                <div class="copy-row">
                  <span id="sOAuthSecretHint" class="copy-val">—</span>
                  <button id="copyOAuthSecretBtn" class="copy-btn" type="button" disabled>Copy</button>
                </div>
              </div>
              <label class="switch" style="margin-top:2px">
                <input id="sAllowQueryToken" type="checkbox"> Allow URL <code>?token=</code> auth
              </label>
            </div>
            <div id="oauthNewBox" class="hidden" style="background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.4);border-radius:8px;padding:8px 10px;margin-bottom:10px;font-size:12px;color:#a7f3d0">
              New OAuth credentials generated. Use the Copy buttons above to paste into your MCP client.
            </div>
            <div class="row-gap">
              <button id="rotateOAuthBtn" class="btn-primary btn-sm" type="button">Generate / Rotate OAuth</button>
              <button id="revokeOAuthBtn" class="btn-danger btn-sm" type="button">Revoke All Tokens</button>
            </div>
          </div>

          <div class="card">
            <h3>Runtime &amp; Resource Limits</h3>
            <form id="settingsForm" class="grid">
              <div class="grid grid-4">
                <div>
                  <label class="field" for="sRuntime">Default Runtime</label>
                  <select id="sRuntime">
                    <option value="docker">docker</option>
                    <option value="native">native</option>
                  </select>
                </div>
                <div>
                  <label class="field" for="sMaxCpu">MAX_CPU</label>
                  <input id="sMaxCpu" type="number" min="1" max="256">
                </div>
                <div>
                  <label class="field" for="sMaxRam">MAX_RAM (GB)</label>
                  <input id="sMaxRam" type="number" min="1" max="2048" step="0.5">
                </div>
                <div>
                  <label class="field" for="sMaxDisk">MAX_DISK (GB)</label>
                  <input id="sMaxDisk" type="number" min="1" max="10000">
                </div>
              </div>
              <div class="grid grid-2" style="align-items:end">
                <div>
                  <label class="field" for="sRamMargin">RAM Safety Margin (%)</label>
                  <input id="sRamMargin" type="number" min="0" max="50">
                </div>
                <div style="text-align:right">
                  <button type="submit" class="btn-primary btn-sm">Save Limits</button>
                </div>
              </div>
            </form>
          </div>
        </div>

        <div class="card">
          <div class="toolbar">
            <div>
              <h3>Audit Logs</h3>
              <div class="muted">Compact non-secret execution history (no tokens or file bodies).</div>
            </div>
            <div class="row-gap">
              <button id="exportBackupBtn" class="btn-sm" type="button">Export Metadata</button>
              <button id="importBackupBtn" class="btn-sm" type="button">Import Metadata</button>
              <input id="importFileInput" type="file" accept="application/json" class="hidden">
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Time</th><th>Connector</th><th>Tool</th><th>Status</th><th>Duration</th><th>In/Out</th></tr>
              </thead>
              <tbody id="auditTableBody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </section>
</div>

<div id="toast" class="toast hidden"></div>

<script>
(() => {
  const BASE = ${safeBasePath};
  const SERVICE = ${safeService};
  const VERSION = ${safeVersion};
  const TOOL_DESCS = {
    cbm: "Codebase knowledge graph, callers/callees, and blast-radius queries.",
    serena: "LSP symbolic IDE lookup, references, and atomic symbol refactoring.",
    playwright: "Headless browser automation, UI checks, and screenshots.",
    python_bundle: "Python verification bundle (uv, Ruff, ty/mypy, pytest).",
    rust_bundle: "Rust verification bundle (cargo check, clippy, fmt, test).",
    fs_edit_safe: "Atomic workspace file edits with SHA-256 and request_id checks.",
    job_run: "Asynchronous background commands with resumable log streaming.",
    verify_project: "Unified single-call format, lint, typecheck, and test gate.",
    git_push: "Host-gated git push boundary (locked OFF by default for safety)."
  };

  let csrfToken = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function toast(msg, kind) {
    const box = $("toast");
    box.textContent = msg;
    box.className = "toast " + (kind || "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.add("hidden"), 3400);
  }

  async function api(path, opts) {
    const options = Object.assign({ credentials: "same-origin", headers: {} }, opts || {});
    const method = (options.method || "GET").toUpperCase();
    if (options.body && typeof options.body !== "string") {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(options.body);
    }
    if (csrfToken && method !== "GET" && path !== "/login") {
      options.headers["X-CSRF-Token"] = csrfToken;
    }
    const resp = await fetch(BASE + "/api" + path, options);
    let data = null;
    try { data = await resp.json(); } catch {}
    if (!resp.ok) {
      const err = new Error((data && data.error) || ("HTTP " + resp.status));
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function showTab(tab) {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    });
    document.querySelectorAll(".tab-pane").forEach((pane) => {
      pane.classList.toggle("hidden", pane.id !== "tab-" + tab);
    });
  }

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => showTab(btn.dataset.tab));
  });

  $("brandName").textContent = SERVICE;
  $("brandMeta").textContent = "Admin Control Plane v" + VERSION;

  $("cType").addEventListener("change", () => {
    const isRemote = $("cType").value === "remote_http_mcp";
    $("prefixWrap").classList.toggle("hidden", !isRemote);
    $("cEndpoint").placeholder = isRemote ? "https://api.github.com/mcp" : "https://node.example.com";
  });

  $("toggleAddFormBtn").addEventListener("click", () => {
    $("addConnectorPanel").classList.toggle("hidden");
  });
  $("cancelAddBtn").addEventListener("click", () => {
    $("addConnectorPanel").classList.add("hidden");
  });

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("loginError").classList.add("hidden");
    try {
      const res = await api("/login", { method: "POST", body: { password: $("loginPassword").value } });
      csrfToken = res.csrf_token;
      $("loginPassword").value = "";
      await bootAuthenticated();
    } catch (err) {
      $("loginError").textContent = err.message;
      $("loginError").classList.remove("hidden");
    }
  });

  $("logoutBtn").addEventListener("click", async () => {
    try { await api("/logout", { method: "POST" }); } catch {}
    csrfToken = null;
    $("appView").classList.add("hidden");
    $("loginView").classList.remove("hidden");
  });

  $("refreshBtn").addEventListener("click", () => loadAll().then(() => toast("Refreshed.", "ok")));

  $("addConnectorForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const type = $("cType").value;
    const headers = {};
    const bearer = $("cBearer").value.trim();
    const cfId = $("cCfId").value.trim();
    const cfSecret = $("cCfSecret").value.trim();
    if (bearer) headers.Authorization = /^Bearer\\s+/i.test(bearer) ? bearer : "Bearer " + bearer;
    if (cfId) headers["CF-Access-Client-Id"] = cfId;
    if (cfSecret) headers["CF-Access-Client-Secret"] = cfSecret;

    try {
      await api("/connectors", {
        method: "POST",
        body: {
          name: $("cName").value.trim(),
          type,
          endpoint_url: $("cEndpoint").value.trim(),
          prefix: type === "remote_http_mcp" ? $("cPrefix").value.trim() : "",
          enabled: $("cEnabled").checked,
          read_only: $("cReadOnly").checked,
          auth: { headers }
        }
      });
      $("addConnectorForm").reset();
      $("prefixWrap").classList.remove("hidden");
      $("addConnectorPanel").classList.add("hidden");
      toast("Server added.", "ok");
      await loadConnectors();
    } catch (err) {
      toast(err.message, "err");
    }
  });

  function renderConnectors(connectors) {
    const list = $("connectorsList");
    list.replaceChildren();
    if (!connectors.length) {
      const empty = el("div", "card muted", "No MCP servers configured yet. Click + Add MCP Server to register your first cloud or tunnel connector.");
      list.appendChild(empty);
      return;
    }

    for (const c of connectors) {
      const card = el("div", "srv-card");
      const top = el("div", "srv-top");
      const left = el("div");
      const titleRow = el("div", "srv-name");
      titleRow.appendChild(el("span", "", c.name));
      titleRow.appendChild(el("span", "badge", c.type === "tunnel_node" ? "Tunnel Node" : "Remote MCP"));
      if (c.prefix) titleRow.appendChild(el("span", "badge", "prefix: " + c.prefix));
      titleRow.appendChild(el("span", "badge", "key v" + c.key_version + " · " + c.token_hint));
      const cbState = c.circuit_state || "CLOSED";
      const cbCls = cbState === "OPEN" ? "badge badge-err" : cbState === "HALF_OPEN" ? "badge badge-warn" : "badge badge-ok";
      titleRow.appendChild(el("span", cbCls, "CB: " + cbState));
      if (typeof c.last_rtt_ms === "number") {
        titleRow.appendChild(el("span", "badge", "RTT: " + c.last_rtt_ms + "ms"));
      }
      if (typeof c.consecutive_failures === "number" && c.consecutive_failures > 0) {
        titleRow.appendChild(el("span", "badge badge-warn", "fails: " + c.consecutive_failures));
      }
      left.appendChild(titleRow);
      left.appendChild(el("div", "muted", c.endpoint_url));

      let toolCount = 0;
      if (c.cached_tools_json) {
        try {
          const parsed = JSON.parse(c.cached_tools_json);
          toolCount = Array.isArray(parsed) ? parsed.length : (Array.isArray(parsed.tools) ? parsed.tools.length : 0);
        } catch {}
      }

      const statusBadge = c.last_error
        ? el("span", "badge badge-err", "Error")
        : c.last_seen_at
          ? el("span", "badge badge-ok", "OK · " + toolCount + " tools")
          : el("span", "badge badge-warn", "Untested");

      top.appendChild(left);
      top.appendChild(statusBadge);
      card.appendChild(top);

      if (c.last_error) {
        card.appendChild(el("div", "diag-line", c.last_error));
      }

      const actions = el("div", "srv-actions");

      const enLabel = el("label", "switch");
      const enInput = el("input");
      enInput.type = "checkbox";
      enInput.checked = !!c.enabled;
      enInput.addEventListener("change", async () => {
        try {
          await api("/connectors/" + encodeURIComponent(c.id), { method: "PATCH", body: { enabled: enInput.checked } });
          toast(c.name + (enInput.checked ? " enabled." : " disabled."), "ok");
        } catch (err) {
          enInput.checked = !enInput.checked;
          toast(err.message, "err");
        }
      });
      enLabel.appendChild(enInput);
      enLabel.appendChild(el("span", "", "Enabled"));

      const roLabel = el("label", "switch");
      const roInput = el("input");
      roInput.type = "checkbox";
      roInput.checked = !!c.read_only;
      roInput.addEventListener("change", async () => {
        try {
          await api("/connectors/" + encodeURIComponent(c.id), { method: "PATCH", body: { read_only: roInput.checked } });
          toast(c.name + " read-only " + (roInput.checked ? "ON." : "OFF."), "ok");
        } catch (err) {
          roInput.checked = !roInput.checked;
          toast(err.message, "err");
        }
      });
      roLabel.appendChild(roInput);
      roLabel.appendChild(el("span", "", "Read-Only"));

      const testBtn = el("button", "btn-sm", "Test Connection");
      testBtn.type = "button";
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        testBtn.textContent = "Testing...";
        try {
          const res = await api("/connectors/" + encodeURIComponent(c.id) + "/test", { method: "POST" });
          toast(res.ok ? (c.name + ": " + res.status_label + " (" + res.tool_count + " tools, " + res.latency_ms + "ms)") : (c.name + ": " + res.error_category), res.ok ? "ok" : "err");
          await loadConnectors();
        } catch (err) {
          toast(err.message, "err");
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = "Test Connection";
        }
      });

      const rotateBtn = el("button", "btn-sm", "Rotate Token");
      rotateBtn.type = "button";
      rotateBtn.addEventListener("click", async () => {
        const nextToken = window.prompt("Enter new Bearer token for " + c.name + ":");
        if (!nextToken) return;
        try {
          await api("/connectors/" + encodeURIComponent(c.id) + "/rotate-token", { method: "POST", body: { bearer_token: nextToken } });
          toast("Token rotated for " + c.name + ".", "ok");
          await loadConnectors();
        } catch (err) {
          toast(err.message, "err");
        }
      });

      const delBtn = el("button", "btn-sm btn-danger", "Delete");
      delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        if (!window.confirm("Delete connector '" + c.name + "'?")) return;
        try {
          await api("/connectors/" + encodeURIComponent(c.id), { method: "DELETE" });
          toast("Deleted " + c.name + ".", "ok");
          await loadConnectors();
        } catch (err) {
          toast(err.message, "err");
        }
      });

      actions.appendChild(enLabel);
      actions.appendChild(roLabel);
      actions.appendChild(el("div", "spacer"));
      actions.appendChild(testBtn);
      actions.appendChild(rotateBtn);
      actions.appendChild(delBtn);
      card.appendChild(actions);
      list.appendChild(card);
    }
  }

  function renderPolicies(policies) {
    const wrap = $("policiesList");
    wrap.replaceChildren();
    for (const p of policies) {
      const row = el("div", "policy-row");
      const info = el("div");
      info.appendChild(el("div", "policy-key", p.tool_key));
      info.appendChild(el("div", "muted", TOOL_DESCS[p.tool_key] || "Local tool policy"));

      const mkSwitch = (label, field) => {
        const lbl = el("label", "switch");
        const chk = el("input");
        chk.type = "checkbox";
        chk.checked = !!p[field];
        chk.addEventListener("change", async () => {
          try {
            const body = {};
            body[field] = chk.checked;
            await api("/local-policies/" + encodeURIComponent(p.tool_key), { method: "PATCH", body });
            toast(p.tool_key + " updated.", "ok");
          } catch (err) {
            chk.checked = !chk.checked;
            toast(err.message, "err");
          }
        });
        lbl.appendChild(chk);
        lbl.appendChild(el("span", "", label));
        return lbl;
      };

      row.appendChild(info);
      row.appendChild(mkSwitch("Enabled", "enabled"));
      row.appendChild(mkSwitch("Auto-AI-Detect", "auto_ai_detect"));
      row.appendChild(mkSwitch("Lock from AI", "ai_locked"));
      wrap.appendChild(row);
    }
  }

  function applySettings(data) {
    const s = data.settings;
    $("sKillSwitch").checked = !!s.kill_switch;
    $("killBanner").classList.toggle("hidden", !s.kill_switch);
    $("sKeyVersion").textContent = "v" + s.active_key_version;
    $("sAuthMode").textContent = data.cf_access_enabled ? "Cloudflare Access" : "Password Cookie";
    $("sPrevKey").textContent = data.has_previous_master_key ? "Configured" : "Unset";
    $("sRuntime").value = s.default_runtime;
    $("sMaxCpu").value = s.max_cpu;
    $("sMaxRam").value = s.max_ram_gb;
    $("sMaxDisk").value = s.max_disk_gb;
    $("sRamMargin").value = s.ram_safety_margin_pct;
    const mcpUrl = window.location.origin + "/mcp";
    $("sMcpUrl").textContent = mcpUrl;
    $("sMcpUrl").title = mcpUrl;
    if (data.oauth) {
      const o = data.oauth;
      $("sOAuthStatus").textContent = o.configured ? "Configured" : "Not configured";
      $("sOAuthStatus").className = o.configured ? "badge badge-ok" : "badge";
      $("sOAuthClientId").textContent = o.client_id || "—";
      $("sOAuthClientId").title = o.client_id || "";
      $("copyOAuthIdBtn").disabled = !o.client_id;
      $("sOAuthSecretHint").textContent = o.client_secret_hint || "—";
      $("copyOAuthSecretBtn").disabled = !o.configured;
      $("sOAuthEpoch").textContent = String(o.token_epoch || 1);
      $("sAllowQueryToken").checked = o.allow_query_token === true;
    }
  }

  let cachedOAuthSecret = null;

  async function copyText(val, label) {
    if (!val || val === "—") return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
      } else {
        const ta = document.createElement("textarea");
        ta.value = val;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      toast(label + " copied to clipboard.", "ok");
    } catch (err) {
      toast("Copy failed: " + err.message, "err");
    }
  }

  $("copyMcpUrlBtn").addEventListener("click", () => copyText($("sMcpUrl").textContent, "MCP Server URL"));
  $("copyOAuthIdBtn").addEventListener("click", () => copyText($("sOAuthClientId").textContent, "Client ID"));
  $("copyOAuthSecretBtn").addEventListener("click", async () => {
    if (cachedOAuthSecret) {
      await copyText(cachedOAuthSecret, "Client Secret");
      return;
    }
    try {
      const res = await api("/oauth/reveal-secret", { method: "POST", body: {} });
      if (res && res.client_secret) {
        cachedOAuthSecret = res.client_secret;
        await copyText(res.client_secret, "Client Secret");
      }
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("sKillSwitch").addEventListener("change", async () => {
    try {
      const res = await api("/settings", { method: "PATCH", body: { kill_switch: $("sKillSwitch").checked } });
      $("killBanner").classList.toggle("hidden", !res.settings.kill_switch);
      toast(res.settings.kill_switch ? "Kill Switch ACTIVATED." : "Kill Switch turned off.", res.settings.kill_switch ? "err" : "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  $("killOffQuickBtn").addEventListener("click", async () => {
    try {
      await api("/settings", { method: "PATCH", body: { kill_switch: false } });
      await loadSettings();
      toast("Kill Switch turned off.", "ok");
    } catch (err) { toast(err.message, "err"); }
  });

  $("settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/settings", {
        method: "PATCH",
        body: {
          default_runtime: $("sRuntime").value,
          max_cpu: Number($("sMaxCpu").value),
          max_ram_gb: Number($("sMaxRam").value),
          max_disk_gb: Number($("sMaxDisk").value),
          ram_safety_margin_pct: Number($("sRamMargin").value)
        }
      });
      toast("Runtime limits saved.", "ok");
    } catch (err) { toast(err.message, "err"); }
  });

  $("reencryptBtn").addEventListener("click", async () => {
    if (!window.confirm("Re-encrypt all connector auth envelopes under the active MASTER_KEY?")) return;
    try {
      const res = await api("/security/reencrypt", { method: "POST", body: {} });
      toast("Re-encrypted " + res.rotated_count + "/" + res.total_connectors + " connectors (v" + res.active_key_version + ").", res.ok ? "ok" : "err");
      await Promise.all([loadConnectors(), loadSettings()]);
    } catch (err) { toast(err.message, "err"); }
  });

  $("sAllowQueryToken").addEventListener("change", async () => {
    try {
      const res = await api("/settings", { method: "PATCH", body: { allow_query_token: $("sAllowQueryToken").checked } });
      if (res.oauth) $("sAllowQueryToken").checked = res.oauth.allow_query_token === true;
      toast($("sAllowQueryToken").checked ? "URL ?token= auth enabled." : "URL ?token= auth disabled (OAuth / Bearer header only).", "ok");
    } catch (err) { toast(err.message, "err"); }
  });

  $("rotateOAuthBtn").addEventListener("click", async () => {
    if (!window.confirm("Generate new OAuth 2.1 Client ID & Client Secret? Existing OAuth tokens will be revoked.")) return;
    try {
      const res = await api("/oauth/rotate", { method: "POST", body: {} });
      cachedOAuthSecret = res.oauth.client_secret;
      $("oauthNewBox").classList.remove("hidden");
      toast("OAuth 2.1 credentials generated. Use the Copy buttons above!", "ok");
      await loadSettings();
    } catch (err) { toast(err.message, "err"); }
  });

  $("revokeOAuthBtn").addEventListener("click", async () => {
    if (!window.confirm("Revoke all active OAuth 2.1 access & refresh tokens immediately?")) return;
    try {
      const res = await api("/oauth/revoke-all", { method: "POST", body: {} });
      toast("All OAuth tokens revoked (epoch " + res.token_epoch + ").", "ok");
      await loadSettings();
    } catch (err) { toast(err.message, "err"); }
  });

  $("exportBackupBtn").addEventListener("click", async () => {
    try {
      const data = await api("/backup/export");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "allincode-gateway-metadata.json";
      a.click();
      URL.revokeObjectURL(url);
      toast("Exported metadata (zero secrets).", "ok");
    } catch (err) { toast(err.message, "err"); }
  });

  $("importBackupBtn").addEventListener("click", () => $("importFileInput").click());
  $("importFileInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const json = JSON.parse(await file.text());
      const res = await api("/backup/import", { method: "POST", body: json });
      toast("Imported " + res.imported_policies + " policies, updated " + res.updated_connectors + " connectors.", "ok");
      await loadAll();
    } catch (err) { toast(err.message, "err"); }
    e.target.value = "";
  });

  function renderLogs(logs) {
    const body = $("auditTableBody");
    body.replaceChildren();
    if (!logs.length) {
      const tr = el("tr");
      const td = el("td", "muted", "No audit events recorded yet.");
      td.colSpan = 6;
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (const l of logs) {
      const tr = el("tr");
      tr.appendChild(el("td", "", new Date(l.timestamp).toLocaleTimeString()));
      tr.appendChild(el("td", "", l.connector || "-"));
      tr.appendChild(el("td", "", l.tool || "-"));
      tr.appendChild(el("td", "", l.status));
      tr.appendChild(el("td", "", l.duration_ms + "ms"));
      tr.appendChild(el("td", "", l.bytes_in + "/" + l.bytes_out));
      body.appendChild(tr);
    }
  }

  async function loadConnectors() { renderConnectors((await api("/connectors")).connectors); }
  async function loadPolicies() { renderPolicies((await api("/local-policies")).policies); }
  async function loadSettings() { applySettings(await api("/settings")); }
  async function loadLogs() { renderLogs((await api("/audit-logs?limit=100")).logs); }
  async function loadAll() { await Promise.all([loadConnectors(), loadPolicies(), loadSettings(), loadLogs()]); }

  async function bootAuthenticated() {
    $("loginView").classList.add("hidden");
    $("appView").classList.remove("hidden");
    await loadAll();
  }

  (async () => {
    try {
      const sess = await api("/session");
      if (sess.authenticated) {
        csrfToken = sess.csrf_token;
        $("authBadge").textContent = sess.auth_mode === "cf-access" ? "Cloudflare Access" : "Signed Session";
        await bootAuthenticated();
      } else {
        $("loginView").classList.remove("hidden");
      }
    } catch {
      $("loginView").classList.remove("hidden");
    }
  })();
})();
</script>
</body>
</html>`;
}
