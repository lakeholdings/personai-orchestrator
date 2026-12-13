#!/usr/bin/env node
// Tells the orchestrator about a signed desktop build so installed apps update to it.
// Node 18+, no dependencies. Run by the desktop release workflow after the build is uploaded,
// or by hand.
//
//   PAI_RELEASES_SECRET=... node scripts/announce-release.mjs release.json \
//     [--api https://staging-api.person.ai] [--rollout <0-100>] [--required] [--min 0.1.0] \
//     [--notes https://...] [--unpublished]
//
// To change a live release instead (pause, widen the rollout, raise the minimum):
//   PAI_RELEASES_SECRET=... node scripts/announce-release.mjs --set 0.1.2 paused=true rollout_percent=25
//   PAI_RELEASES_SECRET=... node scripts/announce-release.mjs --list
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const bool = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};

const api = (flag("--api") ?? process.env.PAI_API_URL ?? "https://staging-api.person.ai").replace(/\/$/, "");
const secret = process.env.PAI_RELEASES_SECRET;
if (!secret) die("Set PAI_RELEASES_SECRET (the orchestrator's INTERNAL_SECRET_RELEASES).");

async function call(method, path, body) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const bodyHash = createHash("sha256").update(raw).digest("hex");
  const sig = createHmac("sha256", secret).update(`${ts}.${method}.${path}.${bodyHash}`).digest("hex");
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(api + path, {
        method,
        headers: {
          ...(raw ? { "content-type": "application/json" } : {}),
          "x-pai-timestamp": String(ts),
          "x-pai-signature": `v1=${sig}`,
        },
        body: raw || undefined,
      });
      const text = await res.text();
      if (res.status >= 500 && attempt < 4) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) die(`${method} ${path} -> ${res.status}: ${text}`);
      return text ? JSON.parse(text) : null;
    } catch (e) {
      if (attempt >= 4) die(`${method} ${path} failed: ${e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
}

function die(msg) {
  console.error(msg);
  process.exit(1);
}

if (bool("--list")) {
  console.log(JSON.stringify(await call("GET", "/internal/v1/app-releases"), null, 2));
} else if (args.includes("--set")) {
  const version = flag("--set");
  const patch = {};
  for (const kv of args) {
    const [k, v] = kv.split("=");
    if (!k || v === undefined) die(`expected key=value, got ${kv}`);
    patch[k] = v === "true" ? true : v === "false" ? false : v === "null" ? null : /^\d+$/.test(v) ? Number(v) : v;
  }
  console.log(JSON.stringify(await call("PATCH", `/internal/v1/app-releases/${version}`, patch), null, 2));
} else {
  const rollout = flag("--rollout");
  const min = flag("--min");
  const notes = flag("--notes");
  const required = bool("--required");
  const unpublished = bool("--unpublished");
  const file = args[0] ?? die("usage: announce-release.mjs <release.json> [options]");
  const rel = JSON.parse(readFileSync(file, "utf8"));
  const version = rel.latest_version ?? die("release.json has no latest_version");
  const body = {
    ...rel,
    // Only what was asked for: re-running never undoes a pause or a smaller rollout.
    ...(rollout !== undefined ? { rollout_percent: Number(rollout) } : {}),
    ...(required ? { required: true } : {}),
    ...(unpublished ? { publish: false } : {}),
    ...(min ? { min_supported_version: min } : {}),
    ...(notes ? { release_notes_url: notes } : {}),
  };
  const out = await call("PUT", `/internal/v1/app-releases/${version}`, body);
  console.log(`Announced person.ai ${out.version} to ${api}: rollout ${out.rollout_percent}%${out.published ? "" : " (not published)"}${out.required ? ", required" : ""}.`);
}
