/**
 * The phone remote and the replay page, served by this server so they work wherever it runs.
 *
 *  - /remote: talk to any of your computers from a phone. Live screen, hold-to-talk or hands-free,
 *    tap the screen to point, approve sends and deletes with a tap, speed setting, and the
 *    computer's standing instructions and memory. Installable ("Add to Home Screen").
 *  - /replay: step through what an AI did in a Talk session or a task, from the text log.
 *
 * Sign-in: the person.ai website opens /remote#token=<user token>. On the test server the
 * console's sign-in (cookie) is used instead.
 */
import type { FastifyInstance } from "fastify";
import type { Ctx } from "../context.js";
import { APPLE180_PNG, BADGE96_PNG, ICON192_PNG, ICON512_PNG, MASK512_PNG } from "./remoteIcons.js";

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#FF5A3C"/><g transform="translate(10.937 9.905) scale(0.6878)"><path d="M20 22 L20 56 L28.5 47.5 L34 59 L40.5 56 L35 44.5 L47 44.5 Z" fill="#FFFFFF" stroke="#FFFFFF" stroke-width="1.5" stroke-linejoin="round"/><circle cx="20" cy="11" r="6.5" fill="#FFFFFF"/></g></svg>`;

const MANIFEST = JSON.stringify({
  name: "person.ai remote",
  short_name: "person.ai",
  start_url: "/remote",
  scope: "/",
  display: "standalone",
  background_color: "#121110",
  theme_color: "#121110",
  icons: [
    { src: "/remote/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/remote/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/remote/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    { src: "/remote/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
  ],
});

/**
 * The phone remote's service worker: shows notifications (docs/push.md) and opens the right page
 * when one is tapped. It caches nothing.
 */
const SW_JS = String.raw`
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch (_) { m = { body: e.data ? e.data.text() : "" }; }
  const opts = { body: m.body || "", data: { url: m.url || "/remote" }, icon: "/remote/icon-192.png", badge: "/remote/badge.png" };
  if (m.tag) { opts.tag = m.tag; opts.renotify = true; }
  e.waitUntil(self.registration.showNotification(m.title || "person.ai", opts));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/remote", self.location.origin);
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).pathname === url.pathname) { await w.focus(); w.postMessage({ type: "opened", url: url.href }); return; }
    }
    await self.clients.openWindow(url.href);
  })());
});
`;

export async function remoteRoutes(app: FastifyInstance, ctx: Ctx) {
  const html = (body: string) => (_req: unknown, reply: import("fastify").FastifyReply) =>
    reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").header("x-frame-options", "DENY").send(body);
  app.get("/remote", html(REMOTE_HTML));
  app.get("/replay", html(REPLAY_HTML));
  app.get("/remote/info", async () => ({ test_mode: ctx.config.TEST_MODE, password: Boolean(ctx.config.TEST_CONSOLE_PASSWORD) }));
  app.get("/remote/manifest.webmanifest", async (_req, reply) => reply.header("content-type", "application/manifest+json").send(MANIFEST));
  app.get("/remote/icon.svg", async (_req, reply) => reply.header("content-type", "image/svg+xml").header("cache-control", "public, max-age=86400").send(ICON));
  const png = (b: Buffer) => async (_req: unknown, reply: import("fastify").FastifyReply) => reply.header("content-type", "image/png").header("cache-control", "public, max-age=86400").send(b);
  app.get("/remote/icon-192.png", png(ICON192_PNG));
  app.get("/remote/icon-512.png", png(ICON512_PNG));
  app.get("/remote/icon-maskable-512.png", png(MASK512_PNG));
  app.get("/remote/apple-touch-icon.png", png(APPLE180_PNG));
  app.get("/remote/badge.png", png(BADGE96_PNG));
  app.get("/remote/sw.js", async (_req, reply) =>
    reply.header("content-type", "text/javascript; charset=utf-8").header("cache-control", "no-cache").header("service-worker-allowed", "/").send(SW_JS),
  );
}

/** Shared by both pages: sign-in with a token from the website, or the test console's cookie. */
export const AUTH_JS = String.raw`
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const auth = { token: null };
(function () {
  const h = new URLSearchParams(location.hash.slice(1));
  const as = new URLSearchParams(location.search).get("as") || "";
  // A token handed over in the link (website, SSO) always wins; otherwise a different ?as= person
  // than last time starts signed out.
  if (h.get("token")) {
    sessionStorage.setItem("pai_t", h.get("token"));
    history.replaceState(null, "", location.pathname + location.search);
  } else if ((sessionStorage.getItem("pai_as") || "") !== as) {
    sessionStorage.removeItem("pai_t");
  }
  sessionStorage.setItem("pai_as", as);
  auth.token = sessionStorage.getItem("pai_t");
})();
async function signIn() {
  // Test servers only: ?as=<name> signs the console in as a separate test person (tenant isolation checks).
  const as = new URLSearchParams(location.search).get("as");
  const r = await fetch("/test/api/session" + (as ? "?as=" + encodeURIComponent(as) : ""), { method: "POST" }).catch(() => null);
  if (r && r.ok) { auth.token = (await r.json()).token; sessionStorage.setItem("pai_t", auth.token); return true; }
  return false;
}
async function api(method, path, body) {
  for (let i = 0; i < 2; i++) {
    if (!auth.token && !(await signIn())) throw Object.assign(new Error("signin"), { signin: true });
    const r = await fetch(path, { method, headers: { authorization: "Bearer " + auth.token, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) { sessionStorage.removeItem("pai_t"); auth.token = null; continue; }
    return { status: r.status, data: await r.json().catch(() => ({})) };
  }
  throw Object.assign(new Error("signin"), { signin: true });
}
async function showSignIn(box, after) {
  const info = await fetch("/remote/info").then((r) => r.json()).catch(() => ({}));
  if (info.test_mode && info.password) {
    box.innerHTML = '<form id="sf" class="signin"><p>Test server: enter the test console password.</p><input id="spw" type="password" placeholder="Password" autocomplete="current-password"><label class="mute" style="display:flex;gap:8px;align-items:center;justify-content:center;font-size:14px"><input type="checkbox" id="srem" checked> Stay signed in on this device</label><button>Sign in</button><div id="serr" class="err"></div></form>';
    $("sf").onsubmit = async (e) => {
      e.preventDefault();
      const r = await fetch("/test/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: $("spw").value.trim(), remember: $("srem").checked }) });
      if (!r.ok) { $("serr").textContent = (await r.json().catch(() => ({}))).message || "Couldn't sign in."; return; }
      if (await signIn()) after();
    };
  } else {
    box.innerHTML = '<div class="signin"><p>Open the remote from your account on person.ai to sign in.</p><a class="btn" href="https://person.ai/account">Go to person.ai</a></div>';
  }
}
`;

export const BASE_CSS = String.raw`
:root { --ink:#16130F; --coral:#FF5A3C; --paper:#F6F3EE; --night:#121110; --card:#1d1b19; --line:#2c2926; --mute:#9c958d; --ok:#3fb37f; --bad:#e5533d; }
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
html, body { margin:0; background:var(--night); color:var(--paper); font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
button, select, input, textarea { font:inherit; color:inherit; }
button { border:0; border-radius:12px; padding:10px 14px; background:var(--card); cursor:pointer; }
button:disabled { opacity:.45; }
.btn { display:inline-block; text-decoration:none; padding:10px 16px; border-radius:12px; background:var(--coral); color:#fff; font-weight:600; }
.primary { background:var(--coral); color:#fff; font-weight:600; }
.brand { display:flex; align-items:center; gap:8px; font-weight:650; letter-spacing:-.02em; }
.brand svg { width:24px; height:24px; }
.brand b { color:var(--coral); }
.signin { display:grid; gap:12px; max-width:340px; margin:18vh auto; padding:0 20px; text-align:center; }
.signin input { padding:12px; border-radius:12px; border:1px solid var(--line); background:var(--card); }
.signin button { background:var(--coral); color:#fff; font-weight:600; padding:12px; }
.err { color:var(--bad); min-height:20px; font-size:14px; }
.mute { color:var(--mute); }
`;

export const LOGO = `<span class="brand">${ICON}<span>person<b>.</b>ai</span></span>`;

export const REMOTE_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#121110">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/remote/manifest.webmanifest">
<link rel="icon" href="/remote/icon.svg">
<link rel="apple-touch-icon" href="/remote/apple-touch-icon.png">
<title>person.ai remote</title>
<style>
${BASE_CSS}
body { min-height:100dvh; display:flex; flex-direction:column; padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom); }
header { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 14px; }
header select { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:7px 9px; max-width:52vw; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--mute); margin-right:6px; }
.dot.on { background:var(--ok); }
#screen { position:relative; margin:0 10px; border-radius:14px; overflow:hidden; background:#000; aspect-ratio:16/10; display:grid; place-items:center; }
#screen img[hidden] { display:none; }
#screen img { width:100%; height:100%; object-fit:contain; display:block; touch-action:manipulation; }
#screen .empty { color:var(--mute); font-size:14px; padding:20px; text-align:center; }
#ping { position:absolute; width:44px; height:44px; margin:-22px 0 0 -22px; border:3px solid var(--coral); border-radius:50%; pointer-events:none; opacity:0; transition:opacity .6s; }
#status { display:flex; gap:8px; align-items:center; justify-content:space-between; padding:8px 14px; font-size:13px; color:var(--mute); }
#log { flex:1; overflow:auto; padding:4px 14px 10px; display:flex; flex-direction:column; gap:6px; min-height:120px; }
.m { padding:8px 11px; border-radius:12px; max-width:88%; white-space:pre-wrap; word-wrap:break-word; }
.m.you { align-self:flex-end; background:#2a2623; }
.m.ai { align-self:flex-start; background:var(--card); }
.m.card { align-self:stretch; background:#1f2a33; border:1px solid #2d3d4a; }
.m.card b { display:block; margin-bottom:2px; }
.m.note { align-self:center; background:none; color:var(--mute); font-size:13px; padding:2px; }
.m.bad { color:var(--bad); }
#controls { padding:8px 12px 12px; display:grid; gap:8px; border-top:1px solid var(--line); background:var(--night); }
.row { display:flex; gap:8px; align-items:center; }
.row input[type=text] { flex:1; min-width:0; padding:11px 12px; border-radius:12px; border:1px solid var(--line); background:var(--card); }
#talk { flex:1; padding:16px; font-size:17px; font-weight:650; background:var(--coral); color:#fff; border-radius:16px; user-select:none; -webkit-user-select:none; touch-action:none; }
#talk.live { background:#c63c22; box-shadow:0 0 0 4px rgba(255,90,60,.25); }
#stop { background:#3a1f1a; color:#ffb4a6; }
.seg { display:flex; background:var(--card); border-radius:10px; padding:2px; }
.seg button { padding:6px 10px; border-radius:8px; background:none; font-size:13px; color:var(--mute); }
.seg button.on { background:#3a3531; color:var(--paper); }
label.tog { display:flex; gap:6px; align-items:center; font-size:13px; color:var(--mute); }
#sheet { position:fixed; inset:auto 0 0 0; background:#201d1b; border-radius:20px 20px 0 0; padding:18px 16px calc(16px + env(safe-area-inset-bottom)); box-shadow:0 -10px 40px rgba(0,0,0,.5); transform:translateY(110%); transition:transform .2s; z-index:5; }
#sheet.open { transform:none; }
#sheet h3 { margin:0 0 4px; font-size:18px; }
#sheet .what { background:var(--night); border-radius:12px; padding:10px; margin:10px 0; font-size:14px; word-break:break-word; }
#sheet .bar { height:4px; border-radius:2px; background:var(--coral); margin:8px 0 14px; transform-origin:left; }
#sheet .row button { flex:1; padding:14px; font-weight:650; }
#approve { background:var(--ok); color:#06150e; }
#panel { position:fixed; inset:0; background:var(--night); z-index:6; overflow:auto; padding:calc(14px + env(safe-area-inset-top)) 16px 30px; display:none; }
#panel.open { display:block; }
#panel h2 { font-size:18px; margin:18px 0 6px; }
#panel textarea { width:100%; min-height:120px; border-radius:12px; border:1px solid var(--line); background:var(--card); padding:10px; }
.mem { display:flex; justify-content:space-between; gap:8px; align-items:center; padding:8px 0; border-bottom:1px solid var(--line); }
.mem button { padding:6px 10px; font-size:13px; }
a.hist { display:block; padding:10px 0; border-bottom:1px solid var(--line); color:var(--paper); text-decoration:none; }
#aprs { margin:6px 10px 0; display:grid; gap:8px; }
#aprs[hidden] { display:none; }
.aprhead { font-size:13px; font-weight:650; color:var(--coral); letter-spacing:.02em; text-transform:uppercase; }
.apr { border:1px solid var(--coral); border-radius:14px; padding:12px; background:#24120e; display:grid; gap:6px; }
.apr pre { margin:0; white-space:pre-wrap; word-break:break-word; font-size:13px; background:var(--night); border-radius:8px; padding:8px; max-height:140px; overflow:auto; }
.apr img { width:100%; max-height:200px; object-fit:contain; border-radius:8px; background:#000; }
.apr .row button { flex:1; padding:12px; font-weight:650; }
.apr .ok { background:var(--ok); color:#06150e; }
#notif .row { margin-top:8px; }
</style>
</head>
<body>
<div id="app">
<header>
  ${LOGO}
  <div class="row"><select id="dev" aria-label="Computer"></select><button id="more" aria-label="Settings">⋯</button></div>
</header>
<div id="screen"><div class="empty" id="empty">Pick a computer and press Talk. You'll see its screen here.</div><img id="img" alt="" hidden><div id="ping"></div></div>
<div id="status"><span id="st">Not connected</span><span id="usage"></span></div>
<div id="aprs" hidden aria-live="polite"></div>
<div id="log" aria-live="polite"></div>
<div id="controls">
  <div class="row">
    <div class="seg" id="speed"><button data-v="careful">Careful</button><button data-v="normal" class="on">Normal</button><button data-v="fast">Fast</button></div>
    <label class="tog"><input type="checkbox" id="spoken"> Voice replies</label>
    <label class="tog"><input type="checkbox" id="handsfree"> Hands-free</label>
  </div>
  <div class="row"><input type="text" id="text" placeholder="Type to your computer" enterkeyhint="send"><button id="send">Send</button></div>
  <div class="row"><button id="talk">Hold to talk</button><button id="stop" hidden>Stop</button></div>
</div>
</div>
<div id="sheet" role="dialog" aria-modal="true">
  <h3 id="sh-title">Approve this step?</h3>
  <div class="mute" id="sh-reason"></div>
  <div class="what" id="sh-what"></div>
  <div class="bar" id="sh-bar"></div>
  <div class="row"><button id="deny">Stop</button><button id="approve">Approve</button></div>
</div>
<div id="panel">
  <div class="row" style="justify-content:space-between">${LOGO}<button id="close">Done</button></div>
  <h2>Standing instructions</h2>
  <p class="mute">Every AI that uses this computer follows these, e.g. "Use Outlook, not Gmail."</p>
  <textarea id="instr" maxlength="4000"></textarea>
  <div class="row" style="margin-top:8px"><button class="primary" id="saveinstr">Save</button><span id="instrmsg" class="mute"></span></div>
  <h2>Memory</h2>
  <p class="mute">Things you asked an AI to remember on this computer.</p>
  <div id="mems"></div>
  <div class="row" style="margin-top:8px"><input type="text" id="newmem" placeholder="Add something to remember"><button id="addmem">Add</button></div>
  <div class="row" style="margin-top:8px"><button id="resetmem">Reset memory</button></div>
  <h2>Notifications</h2>
  <div id="notif"><p class="mute">Checking...</p></div>
  <div id="notifmsg" class="mute"></div>
  <h2>Recent sessions</h2>
  <div id="hist"></div>
</div>
<script>
${AUTH_JS}
const s = { ws: null, rec: null, play: null, playAt: 0, stream: null, node: null, live: false, holding: false, hands: false, starting: false, speaking: false, pending: [], sessionId: null, over: false, resuming: false, wake: null, aiLine: null, aiText: "", view: null, confirm: null, speed: "normal", devs: [] };
function line(cls, html) {
  const d = document.createElement("div"); d.className = "m " + cls; d.innerHTML = html;
  $("log").appendChild(d); $("log").scrollTop = 1e9; return d;
}
function note(t, bad) { line("note" + (bad ? " bad" : ""), esc(t)); }
async function loadDevices() {
  let r;
  try { r = await api("GET", "/v1/devices"); } catch (e) { if (e.signin) return showSignIn($("app"), () => location.reload()); throw e; }
  s.devs = r.data.devices || [];
  const keep = localStorage.getItem("pai_dev");
  $("dev").innerHTML = s.devs.map((d) => '<option value="' + esc(d.id) + '">' + (d.online ? "● " : "○ ") + esc(d.name) + "</option>").join("") || "<option value=''>No computers yet</option>";
  const first = s.devs.find((d) => d.id === keep) || s.devs.find((d) => d.online) || s.devs[0];
  if (first) $("dev").value = first.id;
}
$("dev").onchange = () => localStorage.setItem("pai_dev", $("dev").value);
for (const b of document.querySelectorAll("#speed button")) b.onclick = () => {
  if (s.live) return note("Change the speed before you start.");
  for (const x of document.querySelectorAll("#speed button")) x.classList.toggle("on", x === b);
  s.speed = b.dataset.v;
};
$("handsfree").onchange = () => { $("talk").textContent = $("handsfree").checked ? "Start talking" : "Hold to talk"; };

function playPcm(u) {
  if (!s.play) return;
  const n = Math.floor((u.byteLength - 1) / 2);
  const dv = new DataView(u.buffer, u.byteOffset + 1, n * 2);
  const b = s.play.createBuffer(1, n, 24000);
  const ch = b.getChannelData(0);
  for (let i = 0; i < n; i++) ch[i] = dv.getInt16(i * 2, true) / 32768;
  const src = s.play.createBufferSource(); src.buffer = b; src.connect(s.play.destination);
  const at = Math.max(s.play.currentTime + 0.03, s.playAt); src.start(at); s.playAt = at + b.duration;
}
function showFrame(u) {
  const blob = new Blob([u.subarray(1)]);
  const url = URL.createObjectURL(blob);
  const img = $("img"); const old = s.view; s.view = url;
  img.onload = () => { if (old) URL.revokeObjectURL(old); };
  img.src = url; img.hidden = false; $("empty").hidden = true;
}
$("img").onclick = (e) => {
  if (!s.ws || s.ws.readyState !== 1) return;
  const img = $("img"); const r = img.getBoundingClientRect();
  const k = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
  const ox = (r.width - img.naturalWidth * k) / 2, oy = (r.height - img.naturalHeight * k) / 2;
  const x = (e.clientX - r.left - ox) / k, y = (e.clientY - r.top - oy) / k;
  if (x < 0 || y < 0 || x > img.naturalWidth || y > img.naturalHeight) return;
  s.ws.send(JSON.stringify({ type: "point", x, y }));
  const p = $("ping"); p.style.left = (e.clientX - r.left) + "px"; p.style.top = (e.clientY - r.top) + "px"; p.style.opacity = 1;
  setTimeout(() => (p.style.opacity = 0), 700);
  note("You pointed at the screen.");
};

async function getMic() {
  try { return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch { return null; }
}
// The microphone joins when there is one; without it the session still runs and you type.
async function attachMic() {
  if (!s.stream || !s.rec || s.node) return;
  const per = Math.round(s.rec.sampleRate / 10);
  const code = "class M extends AudioWorkletProcessor{constructor(){super();this.b=[]}process(i){const c=i[0]&&i[0][0];if(c){for(let k=0;k<c.length;k++)this.b.push(c[k]);if(this.b.length>=" + per + "){const o=new Int16Array(this.b.length);for(let k=0;k<this.b.length;k++){const v=Math.max(-1,Math.min(1,this.b[k]));o[k]=v<0?v*32768:v*32767}this.port.postMessage(o.buffer,[o.buffer]);this.b=[]}}return true}}registerProcessor('m',M)";
  await s.rec.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  if (!s.rec || s.node) return;
  s.node = new AudioWorkletNode(s.rec, "m");
  s.node.port.onmessage = (e) => {
    if (!s.ws || s.ws.readyState !== 1 || (!s.hands && !s.holding)) return;
    const pcm = new Uint8Array(e.data); const out = new Uint8Array(pcm.length + 1); out[0] = 1; out.set(pcm, 1); s.ws.send(out);
  };
  s.rec.createMediaStreamSource(s.stream).connect(s.node);
}
async function start(withMic) {
  const dev = $("dev").value;
  if (!dev) { note("Link a computer first.", true); return false; }
  if (s.starting) return false;
  s.starting = true;
  try {
    $("log").innerHTML = "";
    // Audio starts inside the tap (phones refuse it later).
    s.rec = new AudioContext();
    s.play = new AudioContext();
    if (withMic) {
      s.stream = await getMic();
      if (!s.stream) note("Allow the microphone to talk. You can type meanwhile.", true);
    }
    let r;
    try { r = await api("POST", "/v1/talk/sessions", { device_id: dev }); } catch (e) { stopAll(); note("Sign in again.", true); return false; }
    if (r.status !== 201) { stopAll(); note((r.data && r.data.message) || "Couldn't start (" + r.status + ").", true); return false; }
    $("st").textContent = "Connecting...";
    s.sessionId = r.data.session_id; s.over = false;
    s.hands = $("handsfree").checked;
    connectWs(r.data.ws_url);
    return true;
  } finally {
    s.starting = false;
  }
}
function connectWs(url) {
  const ws = new WebSocket(url.replace(/^wss?:\/\/[^/]+/, location.origin.replace(/^http/, "ws")));
  ws.binaryType = "arraybuffer"; s.ws = ws;
  ws.onopen = async () => {
    ws.send(JSON.stringify({ type: "hello", spoken_replies: $("spoken").checked, input: s.hands ? "open_mic" : "push_to_talk", speed: s.speed, view: true, tap_approve: true,
      mic_rate: s.rec ? s.rec.sampleRate : 48000, mic_channels: 1, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: navigator.language }));
    await attachMic().catch(() => note("The microphone couldn't start. You can type.", true));
  };
  ws.onmessage = (e) => {
    if (s.ws !== ws) return;
    if (typeof e.data !== "string") { const u = new Uint8Array(e.data); if (u[0] === 0x11) playPcm(u); else if (u[0] === 0x12) showFrame(u); return; }
    onMsg(JSON.parse(e.data));
  };
  ws.onclose = () => {
    if (s.ws !== ws) return;
    s.ws = null;
    // A dropped connection (lock screen, Wi-Fi to cellular) mid-session: get back in.
    if (s.live && !s.over && s.sessionId) resume(); else stopAll();
  };
}
async function resume() {
  if (s.resuming) return;
  s.resuming = true; s.holding = false; $("talk").classList.remove("live");
  $("st").textContent = "Reconnecting...";
  const until = Date.now() + 55000;
  try {
    while (Date.now() < until && s.live && !s.over) {
      let r = null;
      try { r = await api("POST", "/v1/talk/sessions/" + encodeURIComponent(s.sessionId) + "/resume"); } catch (e) { if (e.signin) break; }
      if (r && r.status === 200) { connectWs(r.data.ws_url); return; }
      if (r && (r.status === 404 || r.status === 409)) break;
      await new Promise((ok) => { s.wake = ok; setTimeout(ok, 2500); });
    }
    note("The connection didn't come back. Press Talk to start again.", true);
    stopAll();
  } finally {
    s.resuming = false; s.wake = null;
  }
}
// Leaving the page (closed, reloaded, navigated away) ends the session; a locked screen doesn't.
addEventListener("pagehide", (e) => { if (!e.persisted && s.ws && s.ws.readyState === 1) { s.over = true; s.ws.send(JSON.stringify({ type: "stop" })); } });
// Back on the page (unlocked, app switched back): retry at once.
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && s.wake) s.wake(); });
// Typed messages wait for the session to be ready instead of getting lost.
function sendText(t) {
  line("you", esc(t));
  if (s.live && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "text", text: t }));
  else s.pending.push(t);
}
function onMsg(m) {
  if (m.type === "ready") {
    const open = s.hands && !!s.stream;
    if (m.resumed) note("Reconnected.");
    s.live = true; $("stop").hidden = false; $("talk").textContent = open ? "Listening..." : "Hold to talk";
    $("talk").classList.toggle("live", open);
    $("st").textContent = "Live" + (m.computer === "mcp" ? " (remote tools, slower)" : "");
    if (m.mcp_reason === "talk_off" && !m.resumed) note("Tip: turn on Talk mode in the person.ai app on this computer (Rules), and each step runs faster.");
    $("usage").textContent = Math.round(m.free_seconds_left / 60) + " free min left";
    if (m.profile && (m.profile.instructions || m.profile.memories)) note("Using your standing instructions" + (m.profile.memories ? " and " + m.profile.memories + " memories" : "") + ".");
    for (const t of s.pending.splice(0)) s.ws.send(JSON.stringify({ type: "text", text: t }));
    // Still holding the button that started the session: the speech starts now.
    if (s.holding && !s.hands) { s.ws.send(JSON.stringify({ type: "activity", state: "start" })); s.speaking = true; }
  } else if (m.type === "transcript" && m.who === "you") { if (m.final) { s.aiLine = null; line("you", esc(m.text)); } }
  else if (m.type === "transcript" && m.who === "ai") {
    if (!s.aiLine) { s.aiText = ""; s.aiLine = line("ai", ""); }
    s.aiText += m.text; s.aiLine.innerHTML = esc(s.aiText); $("log").scrollTop = 1e9;
  }
  else if (m.type === "interrupted") { s.playAt = 0; if (s.play) { s.play.close(); s.play = new AudioContext(); } }
  else if (m.type === "overlay" && m.op === "show_card") { s.aiLine = null; line("card", (m.args.title ? "<b>" + esc(m.args.title) + "</b>" : "") + esc(m.args.body || "")); }
  else if (m.type === "check") {
    if (m.state === "checking") note({ send: "Checking before it sends...", delete: "Checking before it deletes..." }[verb(m.action)] || "Checking this step first...");
    else if (m.state === "blocked") { note("Stopped: " + (m.reason || "not approved"), true); closeSheet(m.id); }
    else closeSheet(m.id);
  }
  else if (m.type === "confirm") openSheet(m);
  else if (m.type === "countdown") note("About to " + verb(m.action) + " in " + m.seconds + " s. Tap Stop to cancel.");
  else if (m.type === "rules") { if (m.rules.length) note("Session rules: " + m.rules.map((x) => "when " + x.when + ", " + x.then).join("; ")); }
  else if (m.type === "memory") note(m.op === "saved" ? "Remembered: " + m.text : "Forgot: " + m.text);
  else if (m.type === "task") note("Task " + m.status + (m.note ? ": " + m.note : ""));
  else if (m.type === "paused") $("st").textContent = m.paused ? "Paused: someone is using the computer" : "Live";
  else if (m.type === "usage") $("usage").textContent = Math.round(m.free_seconds_left / 60) + " free min left";
  else if (m.type === "error") note(m.message, true);
  else if (m.type === "ended") { s.over = true; note(m.message || "Session ended.", !["stopped_by_person", "closed", "ended_by_ai"].includes(m.reason)); }
}
function verb(a) { const n = String(a || "").split(" ")[0]; return /email|send|chat|press/.test(n) ? "send" : /delete/.test(n) ? "delete" : "act"; }
function openSheet(m) {
  s.confirm = m.id;
  $("sh-title").textContent = { send: "Send this?", post: "Post this?", pay: "Pay?", submit: "Submit this?", delete: "Delete this?" }[m.effect] || "Approve this step?";
  $("sh-reason").textContent = m.reason ? "Check: " + m.reason : "";
  $("sh-what").textContent = m.title || m.action;
  const bar = $("sh-bar"); bar.style.transition = "none"; bar.style.transform = "scaleX(1)";
  requestAnimationFrame(() => { bar.style.transition = "transform " + m.timeout_s + "s linear"; bar.style.transform = "scaleX(0)"; });
  $("sheet").classList.add("open");
  if (navigator.vibrate) navigator.vibrate(60);
}
function closeSheet(id) { if (!id || id === s.confirm) { $("sheet").classList.remove("open"); s.confirm = null; } }
$("approve").onclick = () => { if (s.confirm && s.ws) s.ws.send(JSON.stringify({ type: "approve_action", id: s.confirm })); closeSheet(); };
$("deny").onclick = () => { if (s.confirm && s.ws) s.ws.send(JSON.stringify({ type: "cancel_action", id: s.confirm })); closeSheet(); };

function stopAll() {
  try { s.node && s.node.disconnect(); } catch {}
  try { s.stream && s.stream.getTracks().forEach((t) => t.stop()); } catch {}
  try { s.rec && s.rec.close(); } catch {}
  try { s.play && s.play.close(); } catch {}
  const ws = s.ws; s.ws = null; if (ws && ws.readyState <= 1) { try { ws.close(); } catch {} }
  s.rec = s.play = s.stream = s.node = null; s.live = false; s.holding = false; s.speaking = false; s.pending = []; s.sessionId = null;
  $("stop").hidden = true; $("talk").classList.remove("live"); $("talk").textContent = $("handsfree").checked ? "Start talking" : "Hold to talk";
  $("st").textContent = "Not connected"; closeSheet();
}
$("stop").onclick = () => {
  s.over = true;
  if (s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "stop" }));
  else { if (s.sessionId) api("POST", "/v1/talk/sessions/" + encodeURIComponent(s.sessionId) + "/stop").catch(() => {}); stopAll(); }
};
const talk = $("talk");
talk.onpointerdown = async (e) => {
  e.preventDefault();
  if (!s.ws) {
    if (!(await start(true)) || !s.stream) return;
    if (!$("handsfree").checked) { s.holding = true; talk.classList.add("live"); }
    return;
  }
  if (!s.stream) {
    // Started by typing: the microphone joins on the first press.
    s.stream = await getMic();
    if (!s.stream) return note("Allow the microphone to talk. You can still type.", true);
    await attachMic().catch(() => {});
  }
  if (s.hands) return;
  s.holding = true; talk.classList.add("live");
  if (s.live && s.ws.readyState === 1) { s.ws.send(JSON.stringify({ type: "activity", state: "start" })); s.speaking = true; }
};
const release = () => {
  if (s.hands || !s.holding) return;
  s.holding = false; talk.classList.remove("live");
  if (s.speaking && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify({ type: "activity", state: "end" }));
  s.speaking = false;
};
talk.onpointerup = release; talk.onpointercancel = release; talk.onpointerleave = release;
$("send").onclick = async () => {
  const t = $("text").value.trim(); if (!t) return;
  $("text").value = "";
  if (!s.ws && !(await start(false))) { $("text").value = t; return; }
  sendText(t);
};
$("text").onkeydown = (e) => { if (e.key === "Enter") $("send").onclick(); };

// ---- settings: standing instructions, memory, history
$("more").onclick = async () => { $("panel").classList.add("open"); pushState(); await loadProfile(); await loadHistory(); };
$("close").onclick = () => $("panel").classList.remove("open");
async function loadProfile(keepText) {
  const dev = $("dev").value; if (!dev) return;
  if (!keepText) $("instr").disabled = true;
  const r = await api("GET", "/v1/devices/" + encodeURIComponent(dev) + "/profile");
  $("instr").disabled = false;
  if (r.status !== 200) return;
  if (!keepText) $("instr").value = r.data.instructions || "";
  $("mems").innerHTML = (r.data.memories || []).map((m) => '<div class="mem"><span>' + esc(m.text) + '</span><button data-id="' + esc(m.id) + '">Forget</button></div>').join("") || '<p class="mute">Nothing yet. Say "remember that..." while talking.</p>';
  for (const b of document.querySelectorAll("#mems button")) b.onclick = async () => { await api("DELETE", "/v1/devices/" + encodeURIComponent(dev) + "/memories/" + encodeURIComponent(b.dataset.id)); loadProfile(true); };
}
$("saveinstr").onclick = async () => {
  const r = await api("PUT", "/v1/devices/" + encodeURIComponent($("dev").value) + "/instructions", { instructions: $("instr").value });
  $("instrmsg").textContent = r.status === 200 ? "Saved." : (r.data.message || "Couldn't save.");
};
$("addmem").onclick = async () => {
  const t = $("newmem").value.trim(); if (!t) return;
  await api("POST", "/v1/devices/" + encodeURIComponent($("dev").value) + "/memories", { text: t }); $("newmem").value = ""; loadProfile(true);
};
$("resetmem").onclick = async () => { await api("DELETE", "/v1/devices/" + encodeURIComponent($("dev").value) + "/memories"); loadProfile(true); };
async function loadHistory() {
  const [t, k] = await Promise.all([api("GET", "/v1/talk/sessions?limit=10"), api("GET", "/v1/tasks?limit=10").catch(() => ({ data: {} }))]);
  const name = (id) => (s.devs.find((d) => d.id === id) || {}).name || "computer";
  const items = [
    ...((t.data && t.data.sessions) || []).map((x) => ({ at: x.started_at, href: "/replay?talk=" + x.id, label: "Talk on " + name(x.device_id) + " (" + Math.round(x.speech_seconds) + " s)" })),
    ...((k.data && k.data.tasks) || []).map((x) => ({ at: x.created_at, href: "/replay?task=" + x.id, label: "Task: " + (x.prompt || "").slice(0, 60) + " (" + x.status + ")" })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 15);
  $("hist").innerHTML = items.map((i) => '<a class="hist" href="' + i.href + '">' + esc(i.label) + '<br><span class="mute">' + new Date(i.at).toLocaleString() + "</span></a>").join("") || '<p class="mute">No sessions yet.</p>';
}
// ---- approvals: any AI's "are you sure?" step on any of your computers waits for you here
let aprSig = null;
async function loadApprovals(force) {
  if (document.visibilityState !== "visible" || !auth.token) return;
  let r;
  try { r = await api("GET", "/v1/approvals"); } catch { return; }
  if (r.status !== 200) return;
  const list = (r.data && r.data.approvals) || [];
  const sig = list.map((a) => a.id).join(",");
  if (sig === aprSig && force !== true) return;
  const fresh = aprSig !== null && list.some((a) => !aprSig.split(",").includes(a.id));
  aprSig = sig;
  const box = $("aprs");
  box.hidden = !list.length;
  box.innerHTML = list.length ? '<div class="aprhead">Waiting for your OK</div>' + list.map((a) =>
    '<div class="apr"><b>' + esc(a.title) + '</b><div class="mute">' + esc(a.client || "An AI") + " on " + esc(a.device_name) + (a.window ? " · " + esc(a.window) : "") + "</div>" +
    (a.command ? "<pre>" + esc(a.command) + "</pre>" : "") + (a.prompt_text ? "<pre>" + esc(a.prompt_text) + "</pre>" : "") +
    (a.image ? '<img alt="The screen when it asked" src="data:' + esc(a.image.mime) + ";base64," + esc(a.image.base64) + '">' : "") +
    '<div class="row"><button data-apr="' + esc(a.id) + '" data-d="deny">Deny</button><button class="ok" data-apr="' + esc(a.id) + '" data-d="approve">Approve</button></div></div>').join("") : "";
  for (const b of box.querySelectorAll("button[data-apr]")) b.onclick = async () => {
    for (const x of box.querySelectorAll('button[data-apr="' + b.dataset.apr + '"]')) x.disabled = true;
    const d = await api("POST", "/v1/approvals/" + encodeURIComponent(b.dataset.apr) + "/decide", { decision: b.dataset.d }).catch(() => ({ status: 0, data: {} }));
    if (d.status === 200) note(b.dataset.d === "approve" ? "Approved. The computer goes ahead." : "Denied. The computer won't do it.");
    else note(d.status === 409 ? "That was already decided or ran out of time." : (d.data && d.data.message) || "Couldn't send your answer.", true);
    loadApprovals(true);
  };
  if (fresh && navigator.vibrate) navigator.vibrate([60, 40, 60]);
  if (list.length && location.hash === "#approvals") box.scrollIntoView({ block: "start", behavior: "smooth" });
}
setInterval(() => loadApprovals(), 4000);
document.addEventListener("visibilitychange", () => loadApprovals());

// ---- notifications on this phone (Web Push): approvals and long tasks, even with the page closed
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function keyBytes(b64u) { const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4)); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
async function swReg() {
  if (!("serviceWorker" in navigator)) return null;
  try { await navigator.serviceWorker.register("/remote/sw.js", { scope: "/remote" }); return await navigator.serviceWorker.ready; } catch { return null; }
}
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && e.data.type === "opened") loadApprovals(true); });
async function pushState() {
  const box = $("notif"); $("notifmsg").textContent = "";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    box.innerHTML = isIos && !standalone
      ? '<p class="mute">On iPhone, add person.ai to your Home Screen first (Share, then Add to Home Screen). Open it from there and turn notifications on.</p>'
      : '<p class="mute">This browser can\'t show notifications.</p>';
    return;
  }
  const key = await fetch("/v1/push/key").then((r) => r.json()).catch(() => ({}));
  if (!key.enabled) { box.innerHTML = '<p class="mute">Notifications aren\'t set up on this server.</p>'; return; }
  const reg = await swReg();
  const sub = reg && (await reg.pushManager.getSubscription().catch(() => null));
  let on = false;
  if (sub) { const r = await api("GET", "/v1/push/subscriptions?endpoint=" + encodeURIComponent(sub.endpoint)).catch(() => null); on = !!(r && r.data && r.data.on); }
  box.innerHTML = on
    ? '<p>Notifications are on for this phone.</p><div class="row"><button id="ntest">Send a test</button><button id="noff">Turn off</button></div>'
    : '<p class="mute">Get a notification when an AI needs your OK on one of your computers, or a long task finishes, even with this page closed.</p><button class="primary" id="non">Turn on notifications</button>';
  if ($("non")) $("non").onclick = pushOn;
  if ($("noff")) $("noff").onclick = pushOff;
  if ($("ntest")) $("ntest").onclick = async () => {
    const r = await api("POST", "/v1/push/test");
    $("notifmsg").textContent = r.status === 200 && r.data.sent ? "Sent. It should show up in a few seconds." : "Couldn't reach this phone. Try turning notifications off and on.";
  };
}
async function pushOn() {
  const msg = $("notifmsg");
  if (Notification.permission === "denied") { msg.textContent = "Notifications are blocked for this site. Allow them in your browser or phone settings, then try again."; return; }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") { msg.textContent = "Notifications weren't allowed."; return; }
  const reg = await swReg();
  if (!reg) { msg.textContent = "This browser couldn't start notifications."; return; }
  const key = await fetch("/v1/push/key").then((r) => r.json());
  let sub;
  try {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key.public_key) });
  } catch {
    // Subscribed earlier with another server key: start over.
    const old = await reg.pushManager.getSubscription(); if (old) await old.unsubscribe();
    try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key.public_key) }); }
    catch { msg.textContent = "This browser couldn't turn notifications on."; return; }
  }
  const j = sub.toJSON();
  const r = await api("POST", "/v1/push/subscriptions", { endpoint: j.endpoint, keys: j.keys });
  if (r.status !== 201) { msg.textContent = (r.data && r.data.message) || "Couldn't turn notifications on."; return; }
  await pushState();
  $("notifmsg").textContent = "On. Try Send a test.";
}
async function pushOff() {
  const reg = await swReg();
  const sub = reg && (await reg.pushManager.getSubscription());
  if (sub) { await api("DELETE", "/v1/push/subscriptions", { endpoint: sub.endpoint }); await sub.unsubscribe().catch(() => {}); }
  await pushState();
}
swReg();

loadDevices().then(() => loadApprovals());
</script>
</body>
</html>`;

export const REPLAY_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#121110">
<link rel="icon" href="/remote/icon.svg">
<title>person.ai replay</title>
<style>
${BASE_CSS}
main { max-width:720px; margin:0 auto; padding:calc(14px + env(safe-area-inset-top)) 16px 40px; }
header { display:flex; align-items:center; justify-content:space-between; }
h1 { font-size:20px; margin:18px 0 4px; }
.bar { display:flex; gap:8px; align-items:center; margin:14px 0; flex-wrap:wrap; }
.ev { display:grid; grid-template-columns:64px 1fr; gap:10px; padding:9px 10px; border-radius:12px; opacity:.35; transition:opacity .2s, background .2s; }
.ev.shown { opacity:1; }
.ev.now { background:var(--card); }
.ev time { color:var(--mute); font-size:12px; font-variant-numeric:tabular-nums; padding-top:2px; }
.ev .k { font-size:12px; color:var(--mute); text-transform:uppercase; letter-spacing:.04em; }
.ev.act .k { color:#8fc1ff; } .ev.chk .k { color:#f5c26b; } .ev.bad .k { color:var(--bad); } .ev.say .k { color:var(--coral); }
.ev .t { white-space:pre-wrap; word-wrap:break-word; }
#progress { height:4px; background:var(--card); border-radius:2px; overflow:hidden; flex:1; min-width:120px; }
#progress i { display:block; height:100%; width:0; background:var(--coral); }
</style>
</head>
<body>
<main id="app">
<header>${LOGO}<a class="mute" href="/remote">Remote</a></header>
<h1 id="title">Replay</h1>
<div class="mute" id="sub"></div>
<div class="bar"><button class="primary" id="play">▶ Play</button><button id="all">Show all</button><label class="mute"><input type="checkbox" id="acts"> Only what the AI did</label><div id="progress"><i></i></div></div>
<p class="mute" style="font-size:13px">Pictures of each step stay on the computer, in the person.ai app's activity report. This replay is the text log: what was said, checked and done. Audio and screen video are never stored.</p>
<div id="events"></div>
</main>
<script>
${AUTH_JS}
const q = new URLSearchParams(location.search);
let evs = [], timer = null, idx = 0;
function kindOf(e) {
  const k = e.kind;
  if (k === "you") return ["say", e.typed ? "You typed" : "You said", e.text];
  if (k === "ai") return ["say", "AI said", e.text];
  if (k === "card") return ["say", "AI showed", (e.title ? e.title + ": " : "") + (e.body || "")];
  if (k === "action") return [e.ok ? "act" : "bad", (e.ok ? "Did" : "Didn't finish (" + (e.status || "failed") + ")") + secs(e.ms), e.summary || e.name];
  if (k === "steps") return ["act", "Batch", e.done + " of " + e.count + " steps in " + (e.ms / 1000).toFixed(1) + " s"];
  if (k === "check") { const ok = e.approve ?? e.approved; return [ok ? "chk" : "bad", (ok ? (e.kind === "final" ? "Final check, done" : "Checked, OK") : "Blocked") + secs(e.ms), (e.reason || "") + (e.action ? "\n" + e.action + (e.target ? " → " + e.target : "") : "")]; }
  if (k === "tap") return [e.approved ? "chk" : "bad", e.approved ? "You approved" : "Not approved", e.action];
  if (k === "point") return ["say", "You pointed", "at " + e.x + ", " + e.y];
  if (k === "phone_away") return ["", "Phone disconnected", "The session waited for it"];
  if (k === "phone_back") return ["", "Phone back", ""];
  if (k === "memory") return ["chk", e.op === "saved" ? "Remembered" : "Forgot", e.text];
  if (k === "rule") return ["chk", "Session rule", "when " + e.when + ", " + e.then];
  if (k === "hand_off") return ["act", "Handed off", e.goal];
  if (k === "task_finished") return ["act", "Task " + e.status, ""];
  if (k === "started") return ["", "Started", (e.origin === "remote" ? "from a phone or browser" : "on the computer") + (e.speed ? ", " + e.speed : "")];
  if (k === "ended") return ["", "Ended", e.message || e.reason];
  if (k === "speed") return ["", "Speed", (e.steps ? e.steps + " plain steps, usually " + (e.step_median_ms / 1000).toFixed(1) + " s each" : "") + (e.checks ? (e.steps ? "; " : "") + e.checks + " careful check" + (e.checks > 1 ? "s" : "") + ", usually " + (e.check_median_ms / 1000).toFixed(1) + " s" : "")];
  // tasks
  if (k === "plan") return ["say", "Plan", e.title + " (" + e.steps + " steps)"];
  if (k === "step") return [e.outcome === "ok" ? "act" : e.outcome === "held_for_check" ? "chk" : "bad", e.outcome === "ok" ? "Did" : e.outcome === "held_for_check" ? "Held for a check" : "Failed", (e.tool || "") + (e.note ? ": " + e.note : "")];
  if (k === "ask") return ["chk", "Asked you", e.message || ""];
  if (k === "finished") return [e.status === "done" ? "chk" : "bad", "Finished", e.status];
  return null;
}
function secs(ms) { return typeof ms === "number" ? " · " + (ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s") : ""; }
function render() {
  const only = $("acts").checked;
  const t0 = evs.length ? new Date(evs[0].at).getTime() : 0;
  $("events").innerHTML = evs.map((e, i) => {
    const k = kindOf(e); if (!k) return "";
    if (only && !["act", "bad", "chk"].includes(k[0])) return "";
    const sec = Math.max(0, Math.round((new Date(e.at).getTime() - t0) / 1000));
    return '<div class="ev ' + k[0] + '" data-i="' + i + '"><time>' + Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0") + '</time><div><div class="k">' + esc(k[1]) + '</div><div class="t">' + esc(k[2] || "") + "</div></div></div>";
  }).join("");
  showUpTo(timer ? idx : evs.length);
}
function showUpTo(n) {
  for (const d of document.querySelectorAll(".ev")) { const i = Number(d.dataset.i); d.classList.toggle("shown", i < n); d.classList.toggle("now", i === n - 1); }
  $("progress").firstChild.style.width = (evs.length ? (100 * n) / evs.length : 0) + "%";
  const now = document.querySelector(".ev.now"); if (now && timer) now.scrollIntoView({ block: "center", behavior: "smooth" });
}
$("play").onclick = () => {
  if (timer) { clearTimeout(timer); timer = null; $("play").textContent = "▶ Play"; return; }
  idx = 0; $("play").textContent = "❚❚ Pause";
  const step = () => {
    idx++; showUpTo(idx);
    if (idx >= evs.length) { timer = null; $("play").textContent = "▶ Play"; return; }
    const gap = new Date(evs[idx].at) - new Date(evs[idx - 1].at);
    timer = setTimeout(step, Math.max(250, Math.min(1800, gap / 2)));
  };
  timer = setTimeout(step, 200); showUpTo(0);
};
$("all").onclick = () => { if (timer) clearTimeout(timer); timer = null; $("play").textContent = "▶ Play"; showUpTo(evs.length); };
$("acts").onchange = render;
async function load() {
  try {
    if (q.get("talk")) {
      const r = await api("GET", "/v1/talk/sessions/" + encodeURIComponent(q.get("talk")));
      if (r.status !== 200) { $("title").textContent = "Not found"; return; }
      evs = r.data.events; const t = r.data.session;
      $("title").textContent = "Talk session"; $("sub").textContent = new Date(t.started_at).toLocaleString() + " · " + Math.round(t.speech_seconds) + " s of speech · " + (t.end_reason || t.status);
    } else if (q.get("task")) {
      const r = await api("GET", "/v1/tasks/" + encodeURIComponent(q.get("task")));
      if (r.status !== 200) { $("title").textContent = "Not found"; return; }
      evs = r.data.events; const t = r.data.task;
      $("title").textContent = t.prompt ? t.prompt.slice(0, 80) : "Task"; $("sub").textContent = t.status + (t.summary ? " · " + t.summary : "");
    } else { $("title").textContent = "Pick a session in the remote"; return; }
    render();
  } catch (e) { if (e.signin) showSignIn($("app"), () => location.reload()); }
}
load();
</script>
</body>
</html>`;
