/** The test console page (TEST_MODE only). Plain HTML and JS, no build step, nothing loaded from elsewhere. */
export const TEST_CONSOLE_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>person.ai test server</title>
<style>
  :root { --ink:#1d1b19; --muted:#6b6560; --line:#e6e1dc; --bg:#faf8f6; --card:#fff; --coral:#f2674a; --ok:#1f8a4c; --bad:#c0392b; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; color:var(--ink); background:var(--bg); }
  header { display:flex; align-items:center; gap:10px; padding:18px 28px; border-bottom:1px solid var(--line); background:var(--card); }
  header .dot { width:12px; height:12px; border-radius:50%; background:var(--coral); }
  header b { font-size:17px; } header span { color:var(--muted); }
  main { max-width:920px; margin:0 auto; padding:24px 28px 60px; display:grid; gap:18px; }
  section { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px 22px; }
  h2 { margin:0 0 4px; font-size:16px; } h2 small { color:var(--muted); font-weight:400; margin-left:6px; }
  p.hint { margin:4px 0 14px; color:var(--muted); }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  input, select, textarea { font:inherit; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:#fff; }
  input.code { text-transform:uppercase; letter-spacing:2px; width:150px; font-family:ui-monospace,Consolas,monospace; }
  textarea { width:100%; font-family:ui-monospace,Consolas,monospace; font-size:13px; }
  button { font:inherit; padding:8px 14px; border-radius:8px; border:1px solid var(--ink); background:var(--ink); color:#fff; cursor:pointer; }
  button.ghost { background:#fff; color:var(--ink); border-color:var(--line); }
  button:disabled { opacity:.5; cursor:default; }
  pre { margin:10px 0 0; padding:12px; background:#f4f1ee; border-radius:8px; overflow:auto; font:13px/1.45 ui-monospace,Consolas,monospace; white-space:pre-wrap; word-break:break-all; }
  table { width:100%; border-collapse:collapse; } td, th { text-align:left; padding:8px 6px; border-top:1px solid var(--line); }
  th { color:var(--muted); font-weight:500; font-size:13px; border-top:0; }
  .pill { display:inline-flex; align-items:center; gap:6px; font-size:13px; }
  .pill i { width:8px; height:8px; border-radius:50%; background:#bbb; display:inline-block; }
  .pill.on i { background:var(--ok); }
  .msg { margin-top:10px; font-size:14px; } .msg.ok { color:var(--ok); } .msg.bad { color:var(--bad); }
  ol { margin:6px 0 0 18px; padding:0; } li { margin:4px 0; }
  .conn { border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin-top:12px; }
  .conn .top { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
  .field { margin-top:10px; } .field label { display:block; font-size:13px; color:var(--muted); margin-bottom:3px; }
  .field .row { flex-wrap:nowrap; } .field input { flex:1; min-width:0; font-family:ui-monospace,Consolas,monospace; font-size:13px; background:#f4f1ee; }
  code { font-family:ui-monospace,Consolas,monospace; font-size:13px; background:#f4f1ee; padding:1px 5px; border-radius:4px; }
</style>
</head>
<body>
<header><div class="dot"></div><b>person.ai</b><span>test server</span></header>
<main>
  <section>
    <h2>1. Connect your PC</h2>
    <p class="hint">The person.ai app on this PC must point at this server. Then connect it the normal way.</p>
    <ol>
      <li>Quit person.ai, then start it with the test server address (the <code>start-app-on-test-server</code> file in this kit does it; run it again if person.ai ever crashes and restarts).</li>
      <li>In the app, click <b>Connect</b>. It shows a code like <code>ABCD-EFGH</code>.</li>
      <li>Type that code here and approve.</li>
    </ol>
    <div class="row" style="margin-top:14px">
      <input id="code" class="code" placeholder="ABCD-EFGH" maxlength="9" autocomplete="off">
      <input id="pcname" placeholder="Name (optional)" style="width:200px">
      <button id="approve">Approve</button>
    </div>
    <div id="linkmsg" class="msg"></div>
  </section>

  <section>
    <h2>2. Your computers <small id="refreshed"></small></h2>
    <p class="hint">Online means the app has an open connection to this server.</p>
    <table><thead><tr><th>Computer</th><th>Status</th><th>App</th><th>Keys</th><th></th></tr></thead><tbody id="devices"><tr><td colspan="5">Loading…</td></tr></tbody></table>
    <p class="hint" id="diag" style="margin-top:12px"></p>
  </section>

  <section id="approvals">
    <h2>Waiting for your OK <small id="aprcount"></small></h2>
    <p class="hint">Before an AI pays, sends, deletes, publishes or submits (or needs admin rights), your computer asks you here. Nothing happens until you answer.</p>
    <div id="aprs"><p class="hint">Nothing waiting.</p></div>
  </section>

  <section>
    <h2>Ask person.ai <small id="credits"></small></h2>
    <p class="hint">The person.ai assistant does a task on your computer: it plans, acts step by step, checks the target before anything is sent, and checks the result. <span id="agentstate"></span></p>
    <div class="row">
      <select id="taskdev"></select>
      <button id="taskrun">Run</button>
    </div>
    <textarea id="taskprompt" rows="3" style="margin-top:10px" placeholder="e.g. Open Slack and send 'running 5 min late' in the #design-team channel"></textarea>
    <div id="taskmsg" class="msg"></div>
    <div id="tasks"></div>
    <p class="hint" style="margin-top:14px"><button class="ghost" id="agentcheck">Check AI models</button> sends each model a tiny test (not charged) and shows which work.</p>
    <pre id="agentcheckout" style="display:none"></pre>
  </section>

  <section>
    <h2>Talk to your PC <small id="talkstate"></small></h2>
    <p class="hint"><b>On your phone:</b> open <a href="/remote">/remote</a> on this server (sign in with the same password). It shows the PC's screen live, has hold-to-talk, tap to point, and Approve/Stop for sends.</p>
    <p class="hint">Talk mode from this browser: speak, and the AI watches the PC's screen and acts on it live. Sends, posts, payments and deletes are checked first and counted down; press Stop on the countdown to cancel. Audio and screen images are never stored.</p>
    <div class="row">
      <select id="talkdev"></select>
      <label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="talkspoken"> Spoken replies</label>
      <button id="talkstart">Start talking</button>
      <button class="ghost" id="talkstop" disabled>Stop</button>
    </div>
    <div class="row" style="margin-top:10px">
      <input id="talktext" placeholder="Or type to it" style="flex:1" disabled>
      <button class="ghost" id="talksend" disabled>Send</button>
    </div>
    <div id="talkmsg" class="msg"></div>
    <div id="talkcountdown"></div>
    <div id="talkrules" class="hint"></div>
    <div id="talklog" style="max-height:320px;overflow:auto;font-size:14px;margin-top:8px"></div>
  </section>

  <section>
    <h2>3. Connect an AI</h2>
    <p class="hint"><b>Saved connections.</b> Each one is a server address plus a bearer token header for one computer. They stay here, so you can come back and copy them any time. Revoke one to cut it off.</p>
    <div class="row">
      <input id="connlabel" placeholder="Name, e.g. Muse on laptop" style="flex:1;min-width:200px">
      <select id="conndev"></select>
      <button id="conncreate">Create connection</button>
    </div>
    <div id="connmsg" class="msg"></div>
    <div id="conns"></div>
    <p class="hint" style="margin-top:18px"><b>Apps with sign-in</b> (Claude, ChatGPT) don't need a token: add a custom connector with the address <code id="oauthurl"></code>, then type the test password and pick your computer.</p>
  </section>

  <section>
    <h2>Recent AI calls <small id="callsrefreshed"></small></h2>
    <p class="hint">What your AI apps asked for, how long each took and how big the answer was. Only names and timings are kept, never what was on screen.</p>
    <table><thead><tr><th>When</th><th>Connection / app</th><th>Call</th><th>Result</th><th>Time</th><th>Size</th></tr></thead><tbody id="calls"><tr><td colspan="6">No calls yet.</td></tr></tbody></table>
  </section>

  <section>
    <h2>4. Try it from here</h2>
    <p class="hint">This page acts as the AI: it opens an MCP session with the key and calls the computer.</p>
    <div class="row">
      <input id="trykey" placeholder="pai_… key" style="flex:1;min-width:280px" autocomplete="off">
      <button id="tools" class="ghost">List tools</button>
    </div>
    <div class="row" style="margin-top:10px">
      <select id="tool" style="min-width:220px"><option value="">Pick a tool (list first)</option></select>
      <button id="call">Call</button>
    </div>
    <textarea id="args" rows="3" style="margin-top:10px" placeholder='{"arguments": "as JSON"}'>{}</textarea>
    <pre id="tryout">Nothing yet.</pre>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
let session = null;
const MCP_URL = location.origin + "/mcp";
$("oauthurl").textContent = MCP_URL;

async function token() {
  if (!session || Date.parse(session.expires_at) - Date.now() < 60_000) {
    const r = await fetch("/test/api/session", { method: "POST" });
    session = await r.json();
  }
  return session.token;
}

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { authorization: "Bearer " + (await token()), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: r.status, data };
}

function show(el, text, good) { el.textContent = text; el.className = "msg " + (good ? "ok" : "bad"); }
function ago(iso) { const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 60 ? s + "s ago" : s < 3600 ? Math.round(s / 60) + " min ago" : Math.round(s / 3600) + " h ago"; }
function why(x) {
  if (!x || !x.state_at) return "The app hasn't checked in since this server started. Is it running, and pointed at this server?";
  if (!x.relay_at) return "The app checked in " + ago(x.state_at) + " but hasn't opened its connection yet.";
  return "Last connection " + ago(x.relay_at) + ": " + x.relay_result + ". App checked in " + ago(x.state_at) + ".";
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]); }

$("approve").onclick = async () => {
  const code = $("code").value.trim().toUpperCase();
  if (!code) return show($("linkmsg"), "Type the code the app shows.", false);
  const r = await api("POST", "/v1/link/" + encodeURIComponent(code) + "/approve", $("pcname").value.trim() ? { name: $("pcname").value.trim() } : {});
  if (r.status === 200) { show($("linkmsg"), "Approved. The app connects within a few seconds.", true); $("code").value = ""; setTimeout(loadDevices, 1500); }
  else show($("linkmsg"), r.status === 404 ? "No such code, or it expired. Click Connect in the app again." : "Didn't work: " + JSON.stringify(r.data), false);
};

async function loadDevices() {
  const [d, k, g] = await Promise.all([api("GET", "/v1/devices"), api("GET", "/v1/keys"), fetch("/test/api/diagnostics").then((r) => r.json()).catch(() => null)]);
  const dg = (g && g.devices) || {};
  const keys = (k.data && k.data.keys) || [];
  const rows = ((d.data && d.data.devices) || []).map((x) => {
    const n = keys.filter((y) => y.device_id === x.id && !y.revoked_at).length;
    return "<tr><td><b>" + esc(x.name) + "</b><br><small style='color:var(--muted)'>" + esc(x.id) + "</small></td>" +
      "<td><span class='pill " + (x.online ? "on" : "") + "'><i></i>" + (x.online ? "Online" : "Offline") + "</span>" + (x.online ? "" : "<br><small style='color:var(--muted)'>" + esc(why(dg[x.id])) + "</small>") + "</td>" +
      "<td>" + esc(x.app_version || "?") + "</td><td>" + n + "</td>" +
      "<td><button class='ghost' data-dev='" + esc(x.id) + "'>New connection</button></td></tr>";
  });
  const devs = (d.data && d.data.devices) || [];
  const curT = $("taskdev").value;
  $("taskdev").innerHTML = devs.length ? devs.map((x) => "<option value='" + esc(x.id) + "'>" + esc(x.name) + (x.online ? "" : " (offline)") + "</option>").join("") : "<option value=''>No computers yet</option>";
  if (curT && devs.some((x) => x.id === curT)) $("taskdev").value = curT;
  const curK = $("talkdev").value;
  $("talkdev").innerHTML = $("taskdev").innerHTML;
  if (curK && devs.some((x) => x.id === curK)) $("talkdev").value = curK;
  const cur = $("conndev").value;
  $("conndev").innerHTML = devs.length ? devs.map((x) => "<option value='" + esc(x.id) + "'>" + esc(x.name) + "</option>").join("") : "<option value=''>No computers yet</option>";
  if (cur && devs.some((x) => x.id === cur)) $("conndev").value = cur;
  $("devices").innerHTML = rows.length ? rows.join("") : "<tr><td colspan='5'>No computers yet. Do step 1.</td></tr>";
  $("refreshed").textContent = "updated " + new Date().toLocaleTimeString();
  if (g) {
    const rej = (g.relay_rejected || [])[0];
    $("diag").innerHTML = "The app is told to connect to <code>" + esc(g.relay_url) + "</code>." +
      (rej ? " Last refused connection: " + esc(rej.reason) + ", " + esc(ago(rej.at)) + "." : "");
  }
  for (const b of document.querySelectorAll("button[data-dev]")) b.onclick = () => { $("conndev").value = b.dataset.dev; $("connlabel").focus(); $("connlabel").scrollIntoView({ block: "center" }); };
}

function field(label, value) {
  return "<div class='field'><label>" + esc(label) + "</label><div class='row'><input readonly value='" + esc(value) + "'>" +
    "<button class='ghost' data-copy='" + esc(value) + "'>Copy</button></div></div>";
}

async function loadConns() {
  const r = await fetch("/test/api/connections").then((x) => x.json()).catch(() => null);
  const list = (r && r.connections) || [];
  if (list[0] && !$("trykey").value) $("trykey").value = list[0].key;
  $("conns").innerHTML = list.length ? list.map((c) =>
    "<div class='conn'><div class='top'><div><b>" + esc(c.label) + "</b> <small style='color:var(--muted)'>for " + esc(c.device_name || c.device_id) +
    ", made " + esc(ago(c.created_at)) + (c.last_used_at ? ", last used " + esc(ago(c.last_used_at)) : ", not used yet") + "</small></div>" +
    "<div class='row'><button class='ghost' data-try='" + esc(c.key) + "'>Use in step 4</button><button class='ghost' data-revoke='" + esc(c.key_id) + "'>Revoke</button></div></div>" +
    field("Server URL", c.mcp_url) +
    field("Header", c.header) +
    field("Bearer token only (for a separate token box)", c.key) +
    field("Link with the token inside (for apps that only take a URL; keep private)", c.link) +
    "</div>").join("") : "<p class='hint' style='margin-top:12px'>No saved connections yet.</p>";
  for (const b of document.querySelectorAll("button[data-copy]")) b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); } catch { const i = b.previousSibling; i.select(); document.execCommand("copy"); }
    b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1200);
  };
  for (const b of document.querySelectorAll("button[data-try]")) b.onclick = () => { $("trykey").value = b.dataset.try; $("trykey").scrollIntoView({ block: "center" }); };
  for (const b of document.querySelectorAll("button[data-revoke]")) b.onclick = async () => {
    b.disabled = true;
    const x = await fetch("/test/api/connections/" + encodeURIComponent(b.dataset.revoke), { method: "DELETE" });
    show($("connmsg"), x.ok ? "Revoked. Anything using it is cut off now." : "Couldn't revoke it.", x.ok);
    loadConns(); loadDevices();
  };
}

$("conncreate").onclick = async () => {
  const device_id = $("conndev").value;
  if (!device_id) return show($("connmsg"), "Connect a computer first (step 1).", false);
  $("conncreate").disabled = true;
  const r = await fetch("/test/api/connections", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id, label: $("connlabel").value.trim() }) });
  $("conncreate").disabled = false;
  if (!r.ok) return show($("connmsg"), "Couldn't create it: " + (await r.text()), false);
  const c = await r.json();
  $("connlabel").value = ""; $("trykey").value = c.key;
  show($("connmsg"), "Saved. Copy the server URL and header below into your app.", true);
  loadConns(); loadDevices();
};

// ---- a tiny MCP client (Streamable HTTP), like an outside AI
let mcpSession = null, rpcId = 1;
async function mcp(method, params, notify) {
  const key = $("trykey").value.trim();
  const msg = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: rpcId++, method, params };
  const r = await fetch("/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(mcpSession ? { "mcp-session-id": mcpSession } : {}) },
    body: JSON.stringify(msg),
  });
  if (r.headers.get("mcp-session-id")) mcpSession = r.headers.get("mcp-session-id");
  const text = await r.text();
  if (notify) return { status: r.status };
  let body = null;
  if ((r.headers.get("content-type") || "").includes("text/event-stream")) {
    for (const line of text.split("\n")) if (line.startsWith("data:")) { try { const j = JSON.parse(line.slice(5)); if (j.id === msg.id) body = j; } catch {} }
  } else { try { body = text ? JSON.parse(text) : null; } catch { body = text; } }
  if (r.status === 404 && mcpSession) { mcpSession = null; }
  return { status: r.status, body };
}

async function ensureSession() {
  if (mcpSession) return true;
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "person.ai test console", version: "1" } });
  if (init.status !== 200) { $("tryout").textContent = explain(init); return false; }
  await mcp("notifications/initialized", {}, true);
  return true;
}

function explain(r) {
  const why = { 401: "The key isn't valid (or was revoked).", 403: "The account or key isn't allowed.", 503: "The computer is offline: is the app running and connected?", 504: "The computer didn't answer in time.", 429: "Too many calls; wait a moment." }[r.status];
  return "HTTP " + r.status + (why ? " - " + why : "") + "\n" + JSON.stringify(r.body, null, 2);
}

$("tools").onclick = async () => {
  $("tryout").textContent = "Working…"; mcpSession = null;
  if (!(await ensureSession())) return;
  const r = await mcp("tools/list", {});
  if (r.status !== 200 || !r.body || !r.body.result) { $("tryout").textContent = explain(r); return; }
  const tools = r.body.result.tools || [];
  $("tool").innerHTML = tools.map((t) => "<option>" + esc(t.name) + "</option>").join("");
  $("tryout").textContent = tools.length + " tools:\n\n" + tools.map((t) => "- " + t.name + ": " + (t.description || "").split("\n")[0]).join("\n");
  window._tools = tools;
};

$("tool").onchange = () => {
  const t = (window._tools || []).find((x) => x.name === $("tool").value);
  const req = (t && t.inputSchema && t.inputSchema.required) || [];
  const ex = {}; for (const k of req) ex[k] = "";
  $("args").value = JSON.stringify(ex, null, 2);
};

$("call").onclick = async () => {
  const name = $("tool").value; if (!name) return;
  let args; try { args = JSON.parse($("args").value || "{}"); } catch { $("tryout").textContent = "The arguments aren't valid JSON."; return; }
  $("tryout").textContent = "Calling " + name + "…";
  if (!(await ensureSession())) return;
  const t0 = performance.now();
  const r = await mcp("tools/call", { name, arguments: args });
  const ms = Math.round(performance.now() - t0);
  if (r.status !== 200) { $("tryout").textContent = explain(r); return; }
  const res = r.body && r.body.result;
  if (!res) { $("tryout").textContent = JSON.stringify(r.body, null, 2); return; }
  const out = (res.content || []).map((c) => c.type === "text" ? c.text : c.type === "image" ? "[picture, " + Math.round((c.data || "").length * 0.75 / 1024) + " KB]" : "[" + c.type + "]").join("\n\n");
  $("tryout").textContent = (res.isError ? "The tool reported an error" : "Done") + " in " + ms + " ms\n\n" + out;
  const img = (res.content || []).find((c) => c.type === "image");
  if (img) { const el = document.createElement("img"); el.src = "data:" + img.mimeType + ";base64," + img.data; el.style.cssText = "max-width:100%;margin-top:10px;border-radius:8px;border:1px solid var(--line)"; $("tryout").appendChild(el); }
};

// The app's "open the website" link lands here with ?code=, so the code is already filled in.
const fromApp = new URLSearchParams(location.search).get("code");
if (fromApp) $("code").value = fromApp.toUpperCase();
async function loadCalls() {
  const r = await fetch("/test/api/calls").then((x) => x.json()).catch(() => null);
  const list = (r && r.calls) || [];
  const kb = (n) => !n ? "" : n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
  const ms = (n) => n < 1000 ? n + " ms" : (n / 1000).toFixed(1) + " s";
  $("calls").innerHTML = list.length ? list.map((c) =>
    "<tr><td><small>" + esc(new Date(c.at).toLocaleTimeString()) + "</small></td><td>" + esc(c.key_name) + "<br><small style='color:var(--muted)'>" + esc(c.client || "") + "</small></td>" +
    "<td><code>" + esc(c.method) + "</code>" + (c.session && c.session !== "existing" ? "<br><small style='color:var(--muted)'>" + esc(c.session) + " session</small>" : "") + "</td><td>" + esc(c.outcome || c.status || "") + (c.reason ? "<br><small style='color:var(--bad)'>" + esc(c.reason) + "</small>" : "") + "</td>" +
    "<td" + (c.ms > 10000 ? " style='color:var(--bad)'" : "") + ">" + ms(c.ms) + "</td><td>" + kb(c.bytes_out) + "</td></tr>").join("")
    : "<tr><td colspan='6'>No calls yet.</td></tr>";
  $("callsrefreshed").textContent = "updated " + new Date().toLocaleTimeString();
}


// ---- Ask person.ai (hosted agent)
const STATUS = { queued: "Starting", running: "Working", waiting_for_you: "Waiting for you", done: "Done", failed: "Stopped", cancelled: "Cancelled" };
function eventLine(e) {
  const d = e.data || {};
  switch (e.kind) {
    case "started": return "Started";
    case "connected": return "Connected to the computer (" + d.tools + " tools)";
    case "classified": return "Rated " + d.difficulty + ": " + (d.reason || "");
    case "escalated": return "Moved to a stronger model: " + (d.reason || "");
    case "recap": return "Started a fresh conversation (it got long)";
    case "plan": return "Plan: " + (d.title || "") + " (" + d.steps + " steps)";
    case "step": return "Step: " + d.tool + " \u2192 " + d.outcome + (d.ms ? " (" + (d.ms / 1000).toFixed(1) + " s)" : "") + (d.note ? " \u2014 " + d.note : "");
    case "check": return (d.kind === "final" ? "Final check: " : "Target check (" + (d.target || "") + "): ") + (d.approved ? "\u2705 " : "\u274c ") + (d.reason || "") + (d.ms ? " (" + (d.ms / 1000).toFixed(1) + " s)" : "");
    case "ask": return "Asked you: " + d.message;
    case "model": return "AI " + d.role + " (" + d.model + "): " + Number(d.credits).toFixed(2) + " credits" + (d.ms ? ", " + (d.ms / 1000).toFixed(1) + " s" : "");
    case "model_swapped": return "Provider swapped " + d.asked + " for " + d.served;
    case "model_error": return "AI " + d.role + " (" + d.model + ") failed: " + d.error;
    case "finished": return "Finished: " + d.status + ", " + d.credits + " credits";
    default: return e.kind;
  }
}
let openTask = null;
async function loadTasks() {
  const [t, c, a] = await Promise.all([api("GET", "/v1/tasks?limit=5"), api("GET", "/v1/credits"), api("GET", "/v1/agent")]);
  if (c.status === 200) $("credits").textContent = c.data.balance + " credits left";
  if (a.status === 200) $("agentstate").textContent = a.data.ready ? "Models: plan " + (a.data.roles.planner[0] || "?") + ", act " + (a.data.roles.actor_easy[0] ? a.data.roles.actor_easy[0] + " on easy tasks, " : "") + (a.data.roles.actor[0] || "?") + (a.data.roles.actor_easy[0] ? " on hard ones" : "") + ", check " + (a.data.roles.checker[0] || "?") + "." : "Not ready: no AI model keys are set on the server yet.";
  const list = (t.data && t.data.tasks) || [];
  if (!openTask && list[0]) openTask = list[0].id;
  let detail = null;
  if (openTask) { const r = await api("GET", "/v1/tasks/" + openTask); if (r.status === 200) detail = r.data; }
  $("tasks").innerHTML = list.map((x) => {
    const live = ["queued", "running", "waiting_for_you"].includes(x.status);
    let html = "<div class='conn'><div class='top'><div><b>" + esc(x.prompt.slice(0, 90)) + "</b> <small style='color:var(--muted)'>" + esc(STATUS[x.status] || x.status) + ", " + x.steps + " steps, " + x.credits_used.toFixed(2) + " credits, " + esc(ago(x.created_at)) + "</small></div>" +
      "<div class='row'>" + (live ? "<button class='ghost' data-cancel='" + esc(x.id) + "'>Cancel</button>" : "") + "<button class='ghost' data-open='" + esc(x.id) + "'>" + (openTask === x.id ? "Showing" : "Show steps") + "</button></div></div>";
    if (x.summary || x.error) html += "<p style='margin:8px 0 0'>" + esc(x.summary || x.error) + "</p>";
    if (detail && detail.task.id === x.id) html += "<pre>" + esc(detail.events.map((e) => new Date(e.at).toLocaleTimeString() + "  " + eventLine(e)).join("\n")) + "</pre>";
    return html + "</div>";
  }).join("");
  for (const b of document.querySelectorAll("button[data-open]")) b.onclick = () => { openTask = b.dataset.open; loadTasks(); };
  for (const b of document.querySelectorAll("button[data-cancel]")) b.onclick = async () => { b.disabled = true; await api("POST", "/v1/tasks/" + b.dataset.cancel + "/cancel"); loadTasks(); };
}
$("agentcheck").onclick = async () => {
  $("agentcheck").disabled = true; $("agentcheckout").style.display = "block"; $("agentcheckout").textContent = "Checking (up to a minute)...";
  const r = await fetch("/test/api/agent-check", { method: "POST" }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
  $("agentcheck").disabled = false;
  if (!r.checks) { $("agentcheckout").textContent = JSON.stringify(r, null, 1); return; }
  const l = r.list || {};
  $("agentcheckout").textContent = "CheaperInference model list: " + (l.configured === false ? "no key set" : (l.models || 0) + " models" + (l.error ? " (error: " + l.error + ")" : "")) + "\n\n" +
    r.checks.map((c) => (c.ok ? "OK   " : "FAIL ") + c.role.padEnd(11) + c.model.padEnd(22) + (c.ms / 1000).toFixed(1) + " s  " + (c.ok ? (c.sample || "") : c.error)).join("\n") +
    (l.sample && l.sample.length ? "\n\nModels it lists: " + l.sample.join(", ") : "");
};

$("taskrun").onclick = async () => {
  const prompt = $("taskprompt").value.trim();
  if (!prompt) return show($("taskmsg"), "Type what you want done.", false);
  if (!$("taskdev").value) return show($("taskmsg"), "Connect a computer first (step 1).", false);
  $("taskrun").disabled = true;
  const r = await api("POST", "/v1/tasks", { device_id: $("taskdev").value, prompt });
  $("taskrun").disabled = false;
  if (r.status !== 202) return show($("taskmsg"), (r.data && r.data.message) || "Couldn't start it.", false);
  openTask = r.data.id; $("taskprompt").value = "";
  show($("taskmsg"), "Started. Steps show up below as they happen.", true);
  loadTasks();
};

// ---- approvals ("are you sure?" and admin actions)
let aprSeen = "";
async function loadApprovals() {
  const r = await api("GET", "/v1/approvals");
  const list = (r.data && r.data.approvals) || [];
  $("aprcount").textContent = list.length ? list.length + " waiting" : "";
  const sig = list.map((a) => a.id).join(",");
  if (sig === aprSeen) return;
  aprSeen = sig;
  $("aprs").innerHTML = list.length ? list.map((a) =>
    "<div class='conn'><div class='top'><div><b>" + esc(a.title) + "</b><br><small style='color:var(--muted)'>" + esc(a.client) + " on " + esc(a.device_name) +
    (a.category ? ", " + esc(a.category) : "") + (a.window ? " in " + esc(a.window) : "") + ", expires " + esc(new Date(a.expires_at * 1000).toLocaleTimeString()) + "</small></div>" +
    "<div class='row'><button data-apr='" + esc(a.id) + "' data-d='approve'>Approve</button><button class='ghost' data-apr='" + esc(a.id) + "' data-d='deny'>Deny</button></div></div>" +
    (a.command ? "<pre>" + esc(a.command) + "</pre>" : "") + (a.prompt_text ? "<pre>" + esc(a.prompt_text) + "</pre>" : "") +
    (a.image ? "<img style='max-width:100%;margin-top:10px;border-radius:8px;border:1px solid var(--line)' src='data:" + esc(a.image.mime) + ";base64," + esc(a.image.base64) + "'>" : "") +
    "</div>").join("") : "<p class='hint'>Nothing waiting.</p>";
  for (const b of document.querySelectorAll("button[data-apr]")) b.onclick = async () => {
    for (const x of document.querySelectorAll("button[data-apr='" + b.dataset.apr + "']")) x.disabled = true;
    await api("POST", "/v1/approvals/" + encodeURIComponent(b.dataset.apr) + "/decide", { decision: b.dataset.d });
    aprSeen = ""; loadApprovals();
  };
}

loadDevices(); loadConns(); loadCalls(); loadTasks(); loadApprovals();
setInterval(loadApprovals, 2000);
setInterval(loadTasks, 3000);
setInterval(loadDevices, 5000);
setInterval(loadCalls, 4000);

// ---- Talk mode from the browser (docs/talk-mode.md): mic up as 16 kHz PCM, replies down as 24 kHz PCM.
const talk = { ws: null, ctx: null, play: null, playAt: 0, stream: null, node: null, aiLine: null, aiText: "" };
function talkLog(who, text, color) {
  const d = document.createElement("div");
  d.style.margin = "4px 0";
  d.innerHTML = "<b>" + esc(who) + ":</b> " + esc(text).replace(/\n/g, "<br>");
  if (color) d.style.color = color;
  $("talklog").appendChild(d);
  $("talklog").scrollTop = 1e9;
  return d;
}
function talkUi(on) {
  $("talkstart").disabled = on; $("talkstop").disabled = !on; $("talktext").disabled = !on; $("talksend").disabled = !on;
  $("talkstate").textContent = on ? "live" : "";
}
function talkEnd() {
  try { talk.node && talk.node.disconnect(); } catch {}
  try { talk.stream && talk.stream.getTracks().forEach((t) => t.stop()); } catch {}
  try { talk.ctx && talk.ctx.close(); } catch {}
  try { talk.play && talk.play.close(); } catch {}
  talk.ws = talk.ctx = talk.play = talk.stream = talk.node = null;
  talkUi(false);
}
function playPcm(u) {
  if (!talk.play) return;
  const n = Math.floor((u.byteLength - 1) / 2);
  const dv = new DataView(u.buffer, u.byteOffset + 1, n * 2);
  const b = talk.play.createBuffer(1, n, 24000);
  const ch = b.getChannelData(0);
  for (let i = 0; i < n; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
  const src = talk.play.createBufferSource();
  src.buffer = b; src.connect(talk.play.destination);
  const at = Math.max(talk.play.currentTime + 0.02, talk.playAt);
  src.start(at); talk.playAt = at + b.duration;
}
$("talkstart").onclick = async () => {
  const dev = $("talkdev").value;
  if (!dev) return show($("talkmsg"), "Connect a computer first (step 1).", false);
  $("talklog").innerHTML = ""; $("talkcountdown").innerHTML = ""; $("talkrules").textContent = "";
  try {
    talk.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) { return show($("talkmsg"), "The browser didn't allow the microphone.", false); }
  const r = await api("POST", "/v1/talk/sessions", { device_id: dev });
  if (r.status !== 201) { talkEnd(); return show($("talkmsg"), (r.data && r.data.message) || ("Couldn't start (" + r.status + ")."), false); }
  show($("talkmsg"), "Connecting...", true);
  talk.ctx = new AudioContext({ sampleRate: 16000 });
  talk.play = new AudioContext({ sampleRate: 24000 });
  const ws = new WebSocket(r.data.ws_url.replace(/^wss?:\/\/[^/]+/, location.origin.replace(/^http/, "ws")));
  ws.binaryType = "arraybuffer";
  talk.ws = ws;
  ws.onopen = async () => {
    ws.send(JSON.stringify({ type: "hello", spoken_replies: $("talkspoken").checked, input: "open_mic", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
    const code = "class M extends AudioWorkletProcessor{constructor(){super();this.b=[]}process(i){const c=i[0]&&i[0][0];if(c){for(let k=0;k<c.length;k++)this.b.push(c[k]);if(this.b.length>=1600){const o=new Int16Array(this.b.length);for(let k=0;k<this.b.length;k++){const v=Math.max(-1,Math.min(1,this.b[k]));o[k]=v<0?v*32768:v*32767}this.port.postMessage(o.buffer,[o.buffer]);this.b=[]}}return true}}registerProcessor('m',M)";
    await talk.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    const src = talk.ctx.createMediaStreamSource(talk.stream);
    talk.node = new AudioWorkletNode(talk.ctx, "m");
    talk.node.port.onmessage = (e) => {
      if (!talk.ws || talk.ws.readyState !== 1) return;
      const pcm = new Uint8Array(e.data);
      const out = new Uint8Array(pcm.length + 1); out[0] = 1; out.set(pcm, 1);
      talk.ws.send(out);
    };
    src.connect(talk.node);
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") { const u = new Uint8Array(e.data); if (u[0] === 0x11) playPcm(u); return; }
    const m = JSON.parse(e.data);
    if (m.type === "ready") { talkUi(true); show($("talkmsg"), "Listening. The PC is driven " + (m.computer === "app" ? "by its app (live)" : "through its remote tools (slower)") + ". Free Talk time left: " + Math.round(m.free_seconds_left / 60) + " min.", true); }
    else if (m.type === "transcript" && m.who === "you") { if (m.final) { talk.aiLine = null; talkLog("You", m.text); } }
    else if (m.type === "transcript" && m.who === "ai") {
      if (!talk.aiLine) { talk.aiText = ""; talk.aiLine = talkLog("AI", ""); }
      talk.aiText += m.text; talk.aiLine.innerHTML = "<b>AI:</b> " + esc(talk.aiText);
    }
    else if (m.type === "interrupted") { talk.playAt = 0; if (talk.play) { talk.play.close(); talk.play = new AudioContext({ sampleRate: 24000 }); } }
    else if (m.type === "overlay" && m.op === "show_card") talkLog(m.args.title || "Card", m.args.body || "", "#2563eb");
    else if (m.type === "check") talkLog("Check", m.action + ": " + m.state + (m.reason ? " (" + m.reason + ")" : ""), m.state === "blocked" ? "#b91c1c" : "#6b7280");
    else if (m.type === "countdown") {
      $("talkcountdown").innerHTML = "<div class='msg bad'>About to run: " + esc(m.action) + " in " + m.seconds + " s <button id='talkcancel'>Stop</button></div>";
      $("talkcancel").onclick = () => { talk.ws && talk.ws.send(JSON.stringify({ type: "cancel_action", id: m.id })); $("talkcountdown").innerHTML = ""; };
      setTimeout(() => { $("talkcountdown").innerHTML = ""; }, m.seconds * 1000 + 300);
    }
    else if (m.type === "rules") $("talkrules").textContent = m.rules.length ? "Session rules: " + m.rules.map((x) => "when " + x.when + ", " + x.then).join("; ") : "";
    else if (m.type === "task") talkLog("Task", m.status + (m.note ? ": " + m.note : ""), "#6b7280");
    else if (m.type === "usage") $("talkstate").textContent = "live, " + m.speech_seconds + " s of speech";
    else if (m.type === "error") talkLog("Error", m.message, "#b91c1c");
    else if (m.type === "ended") show($("talkmsg"), m.message || ("Ended (" + m.reason + ")."), m.reason === "stopped_by_person");
  };
  ws.onclose = () => talkEnd();
};
$("talkstop").onclick = () => { if (talk.ws && talk.ws.readyState === 1) talk.ws.send(JSON.stringify({ type: "stop" })); };
$("talksend").onclick = () => {
  const t = $("talktext").value.trim();
  if (!t || !talk.ws) return;
  talk.ws.send(JSON.stringify({ type: "text", text: t }));
  talkLog("You (typed)", t); $("talktext").value = "";
};
$("talktext").onkeydown = (e) => { if (e.key === "Enter") $("talksend").onclick(); };
</script>
</body>
</html>`;

/** Sign-in page for a test server in the cloud (TEST_CONSOLE_PASSWORD set). */
export const TEST_LOGIN_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>person.ai test server: sign in</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; color:#1d1b19; background:#faf8f6; }
  form { background:#fff; border:1px solid #e6e1dc; border-radius:12px; padding:28px; width:340px; display:grid; gap:12px; }
  .brand { display:flex; align-items:center; gap:8px; font-weight:600; } .brand i { width:12px; height:12px; border-radius:50%; background:#f2674a; display:inline-block; }
  p { margin:0; color:#6b6560; font-size:14px; }
  input { font:inherit; padding:9px 11px; border:1px solid #e6e1dc; border-radius:8px; }
  button { font:inherit; padding:9px 14px; border-radius:8px; border:0; background:#1d1b19; color:#fff; cursor:pointer; }
  .err { color:#c0392b; font-size:14px; min-height:20px; }
</style>
</head>
<body>
<form id="f">
  <div class="brand"><i></i>person.ai test server</div>
  <p>Enter the test console password. It's TEST_CONSOLE_PASSWORD in Render, under personai-test, Environment.</p>
  <input id="pw" type="password" placeholder="Password" autocomplete="current-password" autofocus>
  <label style="display:flex;gap:8px;align-items:center;font-size:14px;color:#6b6560"><input type="checkbox" id="remember" checked> Stay signed in on this device</label>
  <button>Sign in</button>
  <div id="err" class="err"></div>
</form>
<script>
document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const r = await fetch("/test/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: document.getElementById("pw").value.trim(), remember: document.getElementById("remember").checked }) });
  if (r.ok) { location.reload(); return; }
  const j = await r.json().catch(() => ({}));
  document.getElementById("err").textContent = j.message || "Couldn't sign in.";
};
</script>
</body>
</html>`;
