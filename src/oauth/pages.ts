/** The sign-in pages AI apps send people to. Plain HTML, nothing loaded from elsewhere. */

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `
  body { margin:0; min-height:100vh; display:grid; place-items:center; font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; color:#1d1b19; background:#faf8f6; }
  .card { background:#fff; border:1px solid #e6e1dc; border-radius:14px; padding:28px; width:min(400px, 92vw); display:grid; gap:14px; }
  .brand { display:flex; align-items:center; gap:8px; font-weight:600; } .brand i { width:12px; height:12px; border-radius:50%; background:#f2674a; display:inline-block; }
  h1 { font-size:19px; margin:0; } p { margin:0; color:#6b6560; font-size:14px; }
  label { display:flex; gap:10px; align-items:center; padding:10px 12px; border:1px solid #e6e1dc; border-radius:10px; cursor:pointer; }
  label:has(input:checked) { border-color:#1d1b19; }
  input[type=password] { font:inherit; padding:9px 11px; border:1px solid #e6e1dc; border-radius:8px; }
  .row { display:flex; gap:10px; } button { flex:1; font:inherit; padding:10px 14px; border-radius:8px; border:0; background:#1d1b19; color:#fff; cursor:pointer; }
  button.ghost { background:#fff; color:#1d1b19; border:1px solid #e6e1dc; }
  .err { color:#c0392b; font-size:14px; min-height:20px; } small { color:#6b6560; }
`;

export function errorPage(message: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>person.ai</title><style>${STYLE}</style></head><body><div class="card"><div class="brand"><i></i>person.ai</div>
<h1>Can't connect</h1><p>${esc(message)}</p></div></body></html>`;
}

export function authorizePage(p: {
  appName: string;
  redirectHost: string;
  devices: { id: string; name: string }[];
  needsPassword: boolean;
  params: Record<string, string | undefined>;
}): string {
  const devices = p.devices.length
    ? p.devices
        .map((d, i) => `<label><input type="radio" name="device" value="${esc(d.id)}"${i === 0 ? " checked" : ""}> ${esc(d.name)}</label>`)
        .join("")
    : `<p>No computers are connected to this account yet. Connect one in the person.ai app first.</p>`;
  // The request goes back to the server as JSON; nothing secret is in it.
  const params = JSON.stringify(p.params).replace(/</g, "\\u003c");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${esc(p.appName)} to person.ai</title><style>${STYLE}</style></head><body>
<form class="card" id="f">
  <div class="brand"><i></i>person.ai</div>
  <h1>Let ${esc(p.appName)} use your computer?</h1>
  <p>It will be able to see the screen and use the mouse and keyboard on the computer you pick, under the rules you set in the person.ai app. You can remove it any time in the app's key list.</p>
  ${devices}
  ${p.needsPassword ? `<input id="pw" type="password" placeholder="Test server password" autocomplete="current-password"><small>TEST_CONSOLE_PASSWORD in Render, under personai-test, Environment.</small>` : ""}
  <small>You'll go back to ${esc(p.redirectHost)}.</small>
  <div class="row"><button type="button" class="ghost" id="deny">Cancel</button><button${p.devices.length ? "" : " disabled"}>Allow</button></div>
  <div class="err" id="err"></div>
</form>
<script>
const params = ${params};
document.getElementById("deny").onclick = () => {
  const u = new URL(params.redirect_uri);
  u.searchParams.set("error", "access_denied");
  if (params.state) u.searchParams.set("state", params.state);
  location.href = u.toString();
};
document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const dev = document.querySelector("input[name=device]:checked");
  if (!dev) return;
  const pw = document.getElementById("pw");
  const r = await fetch("/oauth/authorize", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...params, device_id: dev.value, ...(pw ? { password: pw.value.trim() } : {}) }) });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.redirect) { location.href = j.redirect; return; }
  document.getElementById("err").textContent = j.message || "Couldn't connect. Try again.";
};
</script>
</body></html>`;
}
