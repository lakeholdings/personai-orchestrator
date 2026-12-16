/**
 * The fleet console (/fleet): an organization's administrators see every enrolled PC, who is
 * online, usage, members and enrollment tokens, and issue or revoke keys for selected PCs at once.
 * It is a plain page over the /v1/orgs API, signed in like the phone remote (a user token from the
 * website in #token=, or the test console's password on a test server).
 */
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../context.js";
import { AUTH_JS, BASE_CSS, LOGO } from "./remote.js";

export async function fleetPageRoutes(app: FastifyInstance, _ctx: Ctx) {
  app.get("/fleet", async (_req, reply) =>
    reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(FLEET_HTML),
  );
}

export const FLEET_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#121110">
<link rel="icon" href="/remote/icon.svg">
<title>person.ai fleet</title>
<style>
${BASE_CSS}
body { min-height:100vh; }
header { display:flex; align-items:center; gap:14px; padding:14px 22px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
header .grow { flex:1; }
header select { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:8px 10px; min-width:200px; }
main { padding:18px 22px 60px; max-width:1200px; margin:0 auto; }
nav.tabs { display:flex; gap:6px; margin:4px 0 16px; flex-wrap:wrap; }
nav.tabs button.on { background:var(--paper); color:var(--ink); font-weight:600; }
.stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:10px; margin-bottom:16px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 14px; }
.stat b { display:block; font-size:24px; letter-spacing:-.02em; }
.stat span { color:var(--mute); font-size:13px; }
.bar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:0 0 10px; }
.bar input, .bar select, dialog input, dialog select { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:8px 10px; }
table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--line); border-radius:14px; overflow:hidden; }
th, td { text-align:left; padding:9px 12px; border-bottom:1px solid var(--line); font-size:14px; vertical-align:middle; }
th { color:var(--mute); font-weight:500; font-size:12.5px; text-transform:uppercase; letter-spacing:.04em; }
tr:last-child td { border-bottom:0; }
td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--mute); margin-right:7px; }
.dot.on { background:var(--ok); }
.pill { font-size:12px; padding:2px 8px; border-radius:99px; background:#2a2724; color:var(--mute); }
.pill.ok { background:#163526; color:#7fe0b0; } .pill.bad { background:#3a1914; color:#ff9b88; }
.danger { background:#3a1914; color:#ffb4a6; }
.empty { padding:28px; text-align:center; color:var(--mute); background:var(--card); border:1px dashed var(--line); border-radius:14px; }
pre.code { background:#0b0a09; border:1px solid var(--line); border-radius:10px; padding:10px 12px; white-space:pre-wrap; word-break:break-all; font:12.5px/1.5 ui-monospace,Consolas,monospace; }
.note { color:var(--mute); font-size:13px; }
#toast { position:fixed; bottom:18px; left:50%; transform:translateX(-50%); background:var(--paper); color:var(--ink); padding:10px 16px; border-radius:12px; font-weight:500; display:none; }
dialog { background:var(--night); color:var(--paper); border:1px solid var(--line); border-radius:16px; padding:18px; max-width:640px; width:92vw; }
dialog::backdrop { background:rgba(0,0,0,.6); }
.stat input:not([type=checkbox]) { background:var(--night); border:1px solid var(--line); border-radius:10px; padding:9px 11px; }
.stat code { color:var(--paper); }
dialog h3 { margin:0 0 10px; }
dialog .row { display:grid; gap:6px; margin:10px 0; }
dialog .actions { display:flex; gap:8px; justify-content:flex-end; margin-top:14px; }
</style>
</head>
<body>
<div id="app"></div>
<div id="toast"></div>
<dialog id="dlg"></dialog>
<script>
${AUTH_JS}
const S = { orgs: [], org: null, role: null, tab: "computers", devices: [], sel: new Set() };
const toast = (t) => { const e = $("toast"); e.textContent = t; e.style.display = "block"; clearTimeout(toast.t); toast.t = setTimeout(() => (e.style.display = "none"), 3200); };
const ago = (iso) => { if (!iso) return "never"; const s = (Date.now() - new Date(iso)) / 1000; if (s < 60) return "just now"; if (s < 3600) return Math.round(s / 60) + " min ago"; if (s < 86400) return Math.round(s / 3600) + " h ago"; return Math.round(s / 86400) + " d ago"; };
const admin = () => S.role === "owner" || S.role === "admin";
const O = (p) => "/v1/orgs/" + encodeURIComponent(S.org) + p;

async function call(method, path, body) {
  try { return await api(method, path, body); }
  catch (e) { if (e.signin) { showSignIn($("app"), start); throw e; } throw e; }
}

async function start() {
  const r = await call("GET", "/v1/orgs");
  S.orgs = r.data.orgs || [];
  const want = new URLSearchParams(location.search).get("org");
  const pick = S.orgs.find((o) => o.id === (want || localStorage.getItem("pai_org"))) || S.orgs[0];
  if (pick) { S.org = pick.id; S.role = pick.role; }
  render();
}

function shell(inner) {
  const opts = S.orgs.map((o) => '<option value="' + esc(o.id) + '"' + (o.id === S.org ? " selected" : "") + ">" + esc(o.name) + " (" + o.role + ")</option>").join("");
  return '<header>' + ${JSON.stringify(LOGO)} + '<span class="mute">Fleet console</span><span class="grow"></span>' +
    (S.orgs.length ? '<select id="orgsel">' + opts + '</select>' : "") + '<button id="neworg">New organization</button></header><main>' + inner + "</main>";
}

function render() {
  if (!S.org) {
    $("app").innerHTML = shell('<div class="empty"><h2>No organization yet</h2><p>Create one to enroll your company\'s PCs, add your team and manage keys in bulk.</p><button class="primary" id="neworg2">Create an organization</button></div>');
    $("neworg2").onclick = newOrg;
  } else {
    const tabs = [["computers", "Computers"], ["approvals", "Approvals"], ["enroll", "Enroll PCs"], ["members", "Members"], ["usage", "Usage"], ["audit", "Audit"], ["webhooks", "Webhooks"], ["settings", "Settings"]]
      .filter(([k]) => admin() || ["computers", "members", "usage"].includes(k));
    $("app").innerHTML = shell('<div class="stats" id="stats"></div><nav class="tabs">' + tabs.map(([k, n]) => '<button data-tab="' + k + '" class="' + (S.tab === k ? "on" : "") + '">' + n + "</button>").join("") + '</nav><section id="body"></section>');
    document.querySelectorAll("nav.tabs button").forEach((b) => (b.onclick = () => { S.tab = b.dataset.tab; render(); }));
    $("orgsel").onchange = (e) => { const o = S.orgs.find((x) => x.id === e.target.value); S.org = o.id; S.role = o.role; S.sel.clear(); localStorage.setItem("pai_org", o.id); render(); };
    loadStats();
    ({ computers: showComputers, approvals: showApprovals, enroll: showEnroll, members: showMembers, usage: showUsage, audit: showAudit, webhooks: showWebhooks, settings: showSettings })[S.tab]();
  }
  $("neworg").onclick = newOrg;
}

async function newOrg() {
  dialog('<h3>New organization</h3><div class="row"><label>Name</label><input id="on" placeholder="Acme Corp" maxlength="100"></div><p class="note">You become its owner. Its PCs, keys, usage and credits are separate from your own account.</p>',
    "Create", async () => {
      const r = await call("POST", "/v1/orgs", { name: $("on").value });
      if (r.status !== 200) return toast(r.data.message || "Couldn't create it.");
      localStorage.setItem("pai_org", r.data.org.id); S.tab = "enroll"; await start();
    });
}

async function loadStats() {
  const [o, u] = await Promise.all([call("GET", O("")), call("GET", O("/usage"))]);
  if (o.status !== 200) return;
  const s = o.data.subscription;
  $("stats").innerHTML = [
    [o.data.computers.enrolled + " / " + s.computers_allowed, "PCs enrolled / allowed"],
    [o.data.computers.online, "Online now"],
    [u.data.mcp ? u.data.mcp.calls : 0, "AI actions, 30 days"],
    [u.data.ledger ? Math.round(u.data.ledger.balance) : 0, "Credits left"],
  ].map(([b, t]) => '<div class="stat"><b>' + esc(b) + "</b><span>" + esc(t) + "</span></div>").join("");
}

// ---------------------------------------------------------------- computers
async function showComputers() {
  const r = await call("GET", O("/devices"));
  S.devices = r.data.devices || [];
  for (const id of [...S.sel]) if (!S.devices.find((d) => d.id === id)) S.sel.delete(id);
  const body = $("body");
  if (!S.devices.length) {
    body.innerHTML = '<div class="empty"><h3>No PCs yet</h3><p>' + (admin() ? 'Create an enrollment token under <b>Enroll PCs</b> and push the installer silently, or link a PC from its app.' : "An admin hasn't enrolled any PCs yet.") + "</p></div>";
    return;
  }
  const rows = S.devices.map((d) => "<tr>" +
    (admin() ? '<td><input type="checkbox" data-id="' + esc(d.id) + '"' + (S.sel.has(d.id) ? " checked" : "") + "></td>" : "") +
    '<td><span class="dot' + (d.online ? " on" : "") + '"></span>' + esc(d.name) + (d.paused ? ' <span class="pill bad">paused</span>' : "") + '<div class="note">' + esc(d.id) + "</div></td>" +
    "<td>" + esc(d.app_version || "-") + "</td>" +
    "<td>" + (d.online ? '<span class="pill ok">online</span>' : d.last_seen_at ? ago(d.last_seen_at) : '<span class="mute">not connected yet</span>') + "</td>" +
    '<td class="num">' + d.keys_active + "</td>" +
    '<td class="num">' + d.tool_calls_30d + "</td>" +
    "<td>" + (d.enrolled ? '<span class="pill">enrolled</span>' : '<span class="pill">linked</span>') + "</td></tr>").join("");
  body.innerHTML = (admin() ? '<div class="bar"><label><input type="checkbox" id="all"' + (S.devices.length && S.sel.size === S.devices.length ? " checked" : "") + '> Select all</label><span class="mute" id="nsel"></span><span style="flex:1"></span>' +
      '<button id="issue" class="primary">Issue keys</button><button id="revoke">Revoke keys</button><button id="remove" class="danger">Remove from fleet</button></div>' : "") +
    '<table><thead><tr>' + (admin() ? "<th></th>" : "") + '<th>PC</th><th>Version</th><th>Status</th><th class="num">Active keys</th><th class="num">AI actions (30 d)</th><th>How</th></tr></thead><tbody>' + rows + "</tbody></table>" +
    '<p class="note">Refreshes every 15 seconds. Keys are checked on every AI request, so a revoked key stops working at once.</p>';
  if (!admin()) return;
  const upd = () => { $("nsel").textContent = S.sel.size ? S.sel.size + " selected" : "Select PCs to act on several at once"; };
  upd();
  body.querySelectorAll("input[data-id]").forEach((c) => (c.onchange = () => { c.checked ? S.sel.add(c.dataset.id) : S.sel.delete(c.dataset.id); upd(); }));
  $("all").onchange = (e) => { S.devices.forEach((d) => (e.target.checked ? S.sel.add(d.id) : S.sel.delete(d.id))); showComputers(); };
  $("issue").onclick = issueKeys;
  $("revoke").onclick = revokeKeys;
  $("remove").onclick = removePcs;
}

function needSel() { if (!S.sel.size) { toast("Select at least one PC first."); return false; } return true; }

function issueKeys() {
  if (!needSel()) return;
  dialog('<h3>Issue a key to ' + S.sel.size + ' PC' + (S.sel.size > 1 ? "s" : "") + '</h3>' +
    '<div class="row"><label>Key name</label><input id="kn" value="Fleet key ' + new Date().toISOString().slice(0, 10) + '" maxlength="100"></div>' +
    '<div class="row"><label>Access</label><select id="ks"><option value="full">Full control</option><option value="read_only">Look only (read, no changes)</option><option value="browser">Browser only</option></select></div>' +
    '<div class="row"><label>Expires</label><select id="ke"><option value="">Never</option><option value="1">In 1 day</option><option value="30">In 30 days</option><option value="365">In 1 year</option></select></div>' +
    '<p class="note">Each PC gets its own key. Keys are shown once: download them now.</p>', "Issue keys", async () => {
      const days = $("ke").value;
      const r = await call("POST", O("/keys/bulk"), { device_ids: [...S.sel], name: $("kn").value, scopes: [$("ks").value], expires_at: days ? new Date(Date.now() + days * 86400000).toISOString() : null });
      if (r.status !== 200) return toast(r.data.message || "Couldn't issue keys.");
      const names = Object.fromEntries(S.devices.map((d) => [d.id, d.name]));
      const csv = "pc_name,device_id,key,mcp_url\n" + r.data.results.filter((x) => x.ok).map((x) => [names[x.device_id], x.device_id, x.key, r.data.mcp_url].map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(",")).join("\n");
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      dialog('<h3>' + r.data.ok + ' key' + (r.data.ok === 1 ? "" : "s") + ' issued' + (r.data.failed ? ", " + r.data.failed + " failed" : "") + '</h3>' +
        '<p>Download them now. person.ai keeps only a fingerprint, so they can\'t be shown again.</p>' +
        '<p><a class="btn" href="' + url + '" download="person-ai-keys.csv">Download keys (CSV)</a></p>' +
        '<table><tbody>' + r.data.results.map((x) => "<tr><td>" + esc(names[x.device_id] || x.device_id) + "</td><td>" + (x.ok ? '<span class="pill ok">issued</span> <span class="note">' + esc(x.record.prefix) + "…</span>" : '<span class="pill bad">' + esc(x.error) + "</span>") + "</td></tr>").join("") + "</tbody></table>", null);
      showComputers();
    });
}

function revokeKeys() {
  if (!needSel()) return;
  dialog('<h3>Revoke keys on ' + S.sel.size + ' PC' + (S.sel.size > 1 ? "s" : "") + '</h3>' +
    '<div class="row"><label>Only keys named (leave empty for every key)</label><input id="rn" placeholder="e.g. Fleet key 2026-12-16" maxlength="100"></div>' +
    '<p class="note">AIs using these keys lose access immediately. Other PCs are untouched.</p>', "Revoke", async () => {
      const r = await call("POST", O("/keys/bulk-revoke"), { device_ids: [...S.sel], name: $("rn").value || undefined });
      if (r.status !== 200) return toast(r.data.message || "Couldn't revoke.");
      toast(r.data.revoked + " key" + (r.data.revoked === 1 ? "" : "s") + " revoked");
      showComputers();
    }, "danger");
}

function removePcs() {
  if (!needSel()) return;
  dialog("<h3>Remove " + S.sel.size + " PC" + (S.sel.size > 1 ? "s" : "") + " from the fleet?</h3><p>Their keys stop working and the app on each PC shows it isn't connected. Re-enroll them to bring them back.</p>", "Remove", async () => {
    const r = await call("POST", O("/devices/bulk-remove"), { device_ids: [...S.sel] });
    if (r.status !== 200) return toast(r.data.message || "Couldn't remove.");
    S.sel.clear(); toast("Removed"); render();
  }, "danger");
}

// ---------------------------------------------------------------- enrollment
async function showEnroll() {
  const r = await call("GET", O("/enrollment-tokens"));
  const toks = r.data.tokens || [];
  $("body").innerHTML = '<div class="bar"><button class="primary" id="newtok">New enrollment token</button><span class="note">Put a token in a silent install and every PC that installs with it joins this organization, with no one signing in.</span></div>' +
    (toks.length ? '<table><thead><tr><th>Label</th><th>Token</th><th>State</th><th class="num">Used</th><th>Expires</th><th></th></tr></thead><tbody>' + toks.map((t) =>
      "<tr><td>" + esc(t.label) + '</td><td class="note">' + esc(t.prefix) + "…</td><td>" + '<span class="pill ' + (t.state === "active" ? "ok" : "bad") + '">' + t.state.replace("_", " ") + "</span></td>" +
      '<td class="num">' + t.uses + (t.max_uses ? " / " + t.max_uses : "") + "</td><td>" + new Date(t.expires_at).toLocaleString() + "</td>" +
      "<td>" + (t.state === "active" ? '<button data-rev="' + esc(t.id) + '">Revoke</button>' : "") + "</td></tr>").join("") + "</tbody></table>" : '<div class="empty">No enrollment tokens yet.</div>');
  $("newtok").onclick = () => dialog('<h3>New enrollment token</h3>' +
    '<div class="row"><label>Label</label><input id="tl" value="Fleet rollout" maxlength="100"></div>' +
    '<div class="row"><label>Valid for</label><select id="th"><option value="24">1 day</option><option value="168" selected>7 days</option><option value="720">30 days</option><option value="2160">90 days</option></select></div>' +
    '<div class="row"><label>Most PCs it may enroll (empty = no limit)</label><input id="tm" type="number" min="1" placeholder="e.g. 500"></div>', "Create", async () => {
      const r = await call("POST", O("/enrollment-tokens"), { label: $("tl").value, expires_in_hours: Number($("th").value), max_uses: $("tm").value ? Number($("tm").value) : null });
      if (r.status !== 200) return toast(r.data.message || "Couldn't create it.");
      dialog("<h3>Enrollment token created</h3><p>Copy it now; it can't be shown again.</p><pre class=\"code\">" + esc(r.data.token) + "</pre>" +
        "<p><b>Silent install (Intune, SCCM, GPO, RMM):</b></p><pre class=\"code\">" + esc(r.data.install.msi) + "</pre><pre class=\"code\">" + esc(r.data.install.exe) + "</pre>" +
        '<p class="note">Reinstalling on the same PC keeps the same computer, so it never shows up twice.</p>', null);
      showEnroll();
    });
  document.querySelectorAll("[data-rev]").forEach((b) => (b.onclick = async () => {
    await call("DELETE", O("/enrollment-tokens/" + b.dataset.rev)); toast("Token revoked. PCs already enrolled stay enrolled."); showEnroll();
  }));
}

// ---------------------------------------------------------------- members
async function showMembers() {
  const r = await call("GET", O("/members"));
  const ms = r.data.members || [];
  $("body").innerHTML = (admin() ? '<div class="bar"><input id="me" type="email" placeholder="name@company.com" style="min-width:240px"><select id="mr"><option value="member">Member: uses the PCs</option><option value="admin">Admin: manages PCs, keys, people</option>' + (S.role === "owner" ? '<option value="owner">Owner</option>' : "") + '</select><button class="primary" id="add">Add</button></div>' : "") +
    '<table><thead><tr><th>Person</th><th>Role</th><th>Added</th><th></th></tr></thead><tbody>' + ms.map((m) =>
      "<tr><td>" + esc(m.display_name || m.email) + '<div class="note">' + esc(m.email) + "</div></td><td>" + m.role + "</td><td>" + ago(m.added_at) + "</td>" +
      "<td>" + (admin() ? '<button data-rm="' + esc(m.account_id) + '">Remove</button>' : "") + "</td></tr>").join("") + "</tbody></table>" +
    '<p class="note">Removing someone ends their access right away, including any page they have open.</p>';
  if ($("add")) $("add").onclick = async () => {
    const r = await call("POST", O("/members"), { email: $("me").value, role: $("mr").value });
    if (r.status !== 200) return toast(r.data.message || "Couldn't add them.");
    toast("Added"); showMembers();
  };
  document.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = async () => {
    const r = await call("DELETE", O("/members/" + encodeURIComponent(b.dataset.rm)));
    if (r.status !== 200) return toast(r.data.message || "Couldn't remove them.");
    toast("Removed"); start();
  }));
}

// ---------------------------------------------------------------- usage
async function showUsage() {
  const r = await call("GET", O("/usage"));
  const u = r.data;
  $("body").innerHTML = '<div class="stats">' + [
    [u.mcp.calls, "AI actions over MCP"], [u.mcp.refused, "Refused by PC rules"],
    [u.hosted_agent.tasks, "Assistant tasks"], [u.hosted_agent.credits, "Assistant credits"],
    [u.talk.speech_minutes, "Talk minutes"], [u.talk.credits, "Talk credits"],
  ].map(([b, t]) => '<div class="stat"><b>' + esc(b) + "</b><span>" + esc(t) + "</span></div>").join("") + "</div>" +
    '<table><thead><tr><th>PC</th><th class="num">AI actions</th><th class="num">Tasks</th><th class="num">Task credits</th><th class="num">Talk min</th><th class="num">Talk credits</th></tr></thead><tbody>' +
    (u.devices.length ? u.devices.map((d) => "<tr><td>" + esc(d.name || d.device_id || "(no PC)") + '</td><td class="num">' + d.mcp_calls + '</td><td class="num">' + d.agent_tasks + '</td><td class="num">' + d.agent_credits + '</td><td class="num">' + d.talk_minutes + '</td><td class="num">' + d.talk_credits + "</td></tr>").join("") : '<tr><td colspan="6" class="mute">No usage in the last 30 days.</td></tr>') +
    "</tbody></table>" +
    '<p class="note">Last 30 days, this organization only. Credits ' + (u.reconciled ? "match" : "<b>do not match</b>") + " the credit ledger (" + u.ledger.model_use_credits + " credits of model use). Balance: " + Math.round(u.ledger.balance) + " credits.</p>";
}

// ---------------------------------------------------------------- approvals (as the organization)
async function orgToken() {
  if (S.otok && S.otok.org === S.org && S.otok.until > Date.now()) return S.otok.token;
  const r = await call("POST", O("/session"));
  S.otok = { org: S.org, token: r.data.token, until: Date.now() + 10 * 60000 };
  return S.otok.token;
}
async function asOrg(method, path, body) {
  const t = await orgToken();
  const r = await fetch(path, { method, headers: { authorization: "Bearer " + t, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function showApprovals() {
  const r = await asOrg("GET", "/v1/approvals");
  const list = r.data.approvals || [];
  $("body").innerHTML = '<p class="note">"Are you sure?" requests from the fleet\'s PCs. With no one at the PC, they come here for the organization\'s owners and admins. Unanswered requests expire and never run.</p>' +
    (list.length ? list.map((a) => '<div class="stat" style="margin-bottom:10px"><b style="font-size:17px">' + esc(a.title) + '</b><span>' + esc(a.device_name) + " · " + esc(a.client) + " · " + esc(a.kind) + "</span>" +
      (a.image ? '<img style="display:block;max-width:100%;margin:10px 0;border-radius:10px" src="data:' + esc(a.image.mime) + ";base64," + a.image.base64 + '">' : "") +
      '<div class="bar" style="margin-top:10px"><button class="primary" data-ap="' + esc(a.id) + '" data-d="approve">Approve</button><button class="danger" data-ap="' + esc(a.id) + '" data-d="deny">Deny</button></div></div>').join("")
      : '<div class="empty">Nothing waiting for approval.</div>');
  document.querySelectorAll("[data-ap]").forEach((b) => (b.onclick = async () => {
    const r = await asOrg("POST", "/v1/approvals/" + encodeURIComponent(b.dataset.ap) + "/decide", { decision: b.dataset.d });
    toast(r.status === 200 ? (b.dataset.d === "approve" ? "Approved" : "Denied") : r.data.message || "Couldn't record that.");
    showApprovals();
  }));
}

// ---------------------------------------------------------------- audit
function showAudit() {
  const today = new Date().toISOString().slice(0, 10), monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  $("body").innerHTML = '<div class="bar"><label>From <input type="date" id="af" value="' + monthAgo + '"></label><label>To <input type="date" id="at" value="' + today + '"></label><button id="ago">Show</button><button class="primary" id="acsv">Download CSV</button></div><div id="arows"></div>' +
    '<p class="note">This organization only. Every action, who did it (person or AI key) and how it ended. Never what was typed, said or seen; PCs in sensitive-work mode upload nothing.</p>';
  const range = () => "?from=" + $("af").value + "T00:00:00Z&to=" + new Date(new Date($("at").value + "T00:00:00Z").getTime() + 86400000).toISOString();
  $("ago").onclick = async () => {
    const r = await call("GET", O("/audit") + range());
    const rows = (r.data.rows || []).slice(-500).reverse();
    $("arows").innerHTML = rows.length ? '<table><thead><tr><th>When</th><th>What</th><th>Who</th><th>PC</th><th>Result</th></tr></thead><tbody>' + rows.map((x) =>
      "<tr><td>" + new Date(x.at).toLocaleString() + "</td><td>" + esc(x.tool || x.type) + ' <span class="pill">' + x.source + "</span></td><td>" + esc(x.actor_name || x.actor || "-") + (x.client ? ' <span class="note">' + esc(x.client) + "</span>" : "") +
      "</td><td>" + esc(x.device_name || "") + "</td><td>" + esc(x.outcome || "") + (x.reason ? ' <span class="note">' + esc(x.reason) + "</span>" : "") + "</td></tr>").join("") + "</tbody></table>" +
      (r.data.count > 500 ? '<p class="note">Showing the latest 500 of ' + r.data.count + ". Download the CSV for all.</p>" : "") : '<div class="empty">Nothing in that range.</div>';
  };
  $("acsv").onclick = async () => {
    const t = auth.token;
    const res = await fetch(O("/audit") + range() + "&format=csv", { headers: { authorization: "Bearer " + t } });
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a"); a.href = url; a.download = "person-ai-audit.csv"; a.click();
  };
  $("ago").onclick();
}

// ---------------------------------------------------------------- webhooks
async function showWebhooks() {
  const r = await call("GET", O("/webhooks"));
  const hooks = r.data.webhooks || [], types = r.data.event_types || [];
  $("body").innerHTML = '<div class="bar"><input id="wu" placeholder="https://example.com/person-ai-events" style="min-width:340px"><button class="primary" id="wadd">Add webhook</button></div>' +
    (hooks.length ? '<table><thead><tr><th>Address</th><th>Events</th><th class="num">Delivered</th><th class="num">Failed</th><th></th></tr></thead><tbody>' + hooks.map((w) =>
      "<tr><td>" + esc(w.url) + "</td><td>" + (w.events.length ? esc(w.events.join(", ")) : "all") + '</td><td class="num">' + w.delivered + '</td><td class="num">' + w.failed + "</td>" +
      '<td><button data-wt="' + esc(w.id) + '">Send test</button> <button class="danger" data-wd="' + esc(w.id) + '">Delete</button></td></tr>').join("") + "</tbody></table>" : '<div class="empty">No webhooks yet.</div>') +
    '<p class="note">Events: ' + esc(types.join(", ")) + ". Each is signed (X-PAI-Signature: t=..,v1=HMAC-SHA256 of \"t.body\") and retried for about a day with the same X-PAI-Event-Id, so you can drop duplicates.</p>";
  $("wadd").onclick = async () => {
    const r = await call("POST", O("/webhooks"), { url: $("wu").value.trim() });
    if (r.status !== 200) return toast(r.data.message || "Couldn't add it.");
    dialog("<h3>Webhook added</h3><p>Signing secret (shown once):</p><pre class=\"code\">" + esc(r.data.secret) + "</pre>", null);
    showWebhooks();
  };
  document.querySelectorAll("[data-wt]").forEach((b) => (b.onclick = async () => { await call("POST", O("/webhooks/" + b.dataset.wt + "/test")); toast("Test event queued"); setTimeout(showWebhooks, 6000); }));
  document.querySelectorAll("[data-wd]").forEach((b) => (b.onclick = async () => { await call("DELETE", O("/webhooks/" + b.dataset.wd)); toast("Deleted"); showWebhooks(); }));
}

// ---------------------------------------------------------------- settings
async function showSettings() {
  const r = await call("GET", O(""));
  const on = r.data.settings ? r.data.settings.unattended : true;
  $("body").innerHTML = '<div class="stat"><label style="display:flex;gap:10px;align-items:center;font-weight:600"><input type="checkbox" id="un"' + (on ? " checked" : "") + '> Unattended mode</label>' +
    '<span>On: the fleet\'s PCs work with no one at them. AI work doesn\'t wait for a local person, and "are you sure?" requests come to this organization\'s owners and admins. Denied or unanswered requests never run.</span></div>';
  $("un").onchange = async (e) => { await call("PATCH", O(""), { settings: { unattended: e.target.checked } }); toast("Saved. PCs pick it up within seconds."); };
  const q = await call("GET", O("/sso"));
  const c = q.data.sso || {};
  const own = S.role === "owner";
  const box = document.createElement("div");
  box.className = "stat"; box.style.marginTop = "12px";
  box.innerHTML = '<b style="font-size:17px">Single sign-on (OpenID Connect)</b><span>Okta, Microsoft Entra ID, Google Workspace and other OpenID providers. People sign in with the provider and must still be members here.</span>' +
    '<div class="row" style="display:grid;gap:8px;margin-top:10px">' +
    '<input id="si" placeholder="Issuer, e.g. https://acme.okta.com" value="' + esc(c.issuer || "") + '"' + (own ? "" : " disabled") + '>' +
    '<input id="sc" placeholder="Client ID" value="' + esc(c.client_id || "") + '"' + (own ? "" : " disabled") + '>' +
    '<input id="ss" type="password" placeholder="' + (q.data.configured ? "Client secret (leave empty to keep)" : "Client secret") + '"' + (own ? "" : " disabled") + '>' +
    '<input id="sd" placeholder="Allowed email domains, comma separated (optional)" value="' + esc((c.email_domains || []).join(", ")) + '"' + (own ? "" : " disabled") + '>' +
    '<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="sr"' + (c.required ? " checked" : "") + (own ? "" : " disabled") + '> Require single sign-on for everyone except owners</label></div>' +
    '<p class="note">Redirect address to register with your provider: <code>' + esc(q.data.redirect_uri) + '</code><br>Sign-in link for your team: <code>' + esc(q.data.sign_in_url) + "</code></p>" +
    (own ? '<div class="bar"><button class="primary" id="ssave">Save</button>' + (q.data.configured ? '<button class="danger" id="soff">Turn off</button>' : "") + "</div>" : '<p class="note">Only an owner can change these.</p>');
  $("body").appendChild(box);
  await aiKeysBox();
  if (!own) return;
  $("ssave").onclick = async () => {
    const r = await call("PUT", O("/sso"), { issuer: $("si").value.trim(), client_id: $("sc").value.trim(), client_secret: $("ss").value || undefined, email_domains: $("sd").value.split(",").map((x) => x.trim()).filter(Boolean), required: $("sr").checked });
    toast(r.status === 200 ? "Saved" : r.data.message || "Couldn't save.");
  };
  if ($("soff")) $("soff").onclick = async () => { await call("DELETE", O("/sso")); toast("Single sign-on is off"); showSettings(); };
}

// Bring your own AI keys: organizations licensed for 50+ computers (owners and admins).
async function aiKeysBox() {
  const box = document.createElement("div");
  box.className = "stat"; box.style.marginTop = "12px";
  $("body").appendChild(box);
  const r = await call("GET", O("/ai-keys"));
  const head = '<b style="font-size:17px">Your own AI keys</b>';
  if (r.status === 403) { box.innerHTML = head + "<span>Only owners and admins can see these.</span>"; return; }
  const d = r.data;
  if (!d.eligible) { box.innerHTML = head + "<span>" + esc(d.reason || "Not available for this organization.") + "</span>"; return; }
  const keys = d.keys || [];
  const label = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Google Gemini" };
  const state = (k) => k.status === "rejected" ? '<span style="color:#c0392b">Not working: ' + esc(k.last_error || "the provider refused it") + "</span>" : k.status === "unverified" ? "Saved, not checked yet" : "Working";
  box.innerHTML = head + "<span>The AI that clicks and types on your PCs runs on your own provider account, so those calls bill to you and use no credits. Planning and safety checks stay on person.ai. If your key stops working, person.ai's models take over so tasks keep running.</span>" +
    (keys.length ? '<table style="margin-top:10px"><thead><tr><th>Provider</th><th>Key</th><th>Model</th><th>Status</th><th>Last used</th><th></th></tr></thead><tbody>' + keys.map((k) =>
      "<tr><td>" + esc(label[k.provider] || k.provider) + "</td><td><code>" + esc(k.key_hint) + "</code></td><td>" + esc(k.model) + "</td><td>" + state(k) + "</td><td>" + (k.last_used_at ? esc(new Date(k.last_used_at).toLocaleString()) : "never") + '</td><td><button class="danger" data-kd="' + esc(k.provider) + '">Remove</button></td></tr>').join("") + "</tbody></table>" : "") +
    '<div class="bar" style="margin-top:10px"><select id="kp">' + (d.providers || []).map((p) => '<option value="' + esc(p.provider) + '" data-m="' + esc(p.default_model) + '">' + esc(label[p.provider] || p.provider) + "</option>").join("") + "</select>" +
    '<input id="kk" type="password" placeholder="API key" style="min-width:260px" autocomplete="off"><input id="km" placeholder="Model (optional)" style="min-width:260px"><button class="primary" id="kadd">Save key</button></div>' +
    '<p class="note">Use a key from the provider itself (Anthropic, OpenAI or Google), not a reseller. Keys are encrypted, never shown again and never written to logs. Turn off prompt logging in your provider account if it is on.</p>' + (d.configured ? "" : '<p class="note">This server isn\'t set up to store keys yet.</p>');
  const sync = () => { const o = $("kp").selectedOptions[0]; $("km").placeholder = "Model (default " + (o ? o.dataset.m : "") + ")"; };
  $("kp").onchange = sync; sync();
  $("kadd").onclick = async () => {
    const body = { key: $("kk").value.trim() };
    if ($("km").value.trim()) body.model = $("km").value.trim();
    const r = await call("PUT", O("/ai-keys/" + $("kp").value), body);
    $("kk").value = "";
    toast(r.status === 200 ? (r.data.note || "Key saved") : r.data.message || "Couldn't save the key.");
    if (r.status === 200) showSettings();
  };
  box.querySelectorAll("[data-kd]").forEach((b) => (b.onclick = async () => { await call("DELETE", O("/ai-keys/" + b.dataset.kd)); toast("Key removed"); showSettings(); }));
}

// ---------------------------------------------------------------- dialog
function dialog(html, okText, onOk, okClass) {
  const d = $("dlg");
  d.innerHTML = html + '<div class="actions"><button id="dx">' + (onOk ? "Cancel" : "Close") + "</button>" + (onOk ? '<button id="dok" class="' + (okClass || "primary") + '">' + okText + "</button>" : "") + "</div>";
  $("dx").onclick = () => d.close();
  if (onOk) $("dok").onclick = async () => { $("dok").disabled = true; try { await onOk(); } finally { if (d.open && $("dok")) { $("dok").disabled = false; } } if (d.open && $("dok")) d.close(); };
  if (!d.open) d.showModal();
}

setInterval(() => { if (S.org && S.tab === "computers" && !$("dlg").open) showComputers().catch(() => {}); }, 15000);
start().catch(() => {});
</script>
</body>
</html>`;
