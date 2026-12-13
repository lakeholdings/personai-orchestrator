import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, seedAccount, startHarness, type Harness } from "./helpers.js";
import { signHeaders } from "../src/util/signing.js";
import { rolloutBucket } from "../src/store/releases.js";

const RELEASE_SECRET = "test-release-secret-0123456789abcdef0123";
const PREFIX = "https://f005.backblazeb2.com/file/personai-downloads/desktop/";

/** release.json exactly as the signed build of 0.1.1 wrote it. */
const release = (v: string, sha = "c5f7ab4d80976316d23e9940bb0911e580cd5e86767047794312f392587116ac") => ({
  latest_version: v,
  installer: {
    file: `person.ai_${v}_x64-setup.exe`,
    sha256: sha,
    size: 10649944,
    needs_admin: false,
    url: `${PREFIX}${v}/person.ai_${v}_x64-setup.exe`,
  },
});

let h: Harness;
let pcs: { deviceId: string; deviceToken: string }[] = [];

async function rel(method: string, path: string, body?: unknown, secret = RELEASE_SECRET) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const res = await fetch(h.base + path, {
    method,
    headers: { ...(raw ? { "content-type": "application/json" } : {}), ...signHeaders(secret, method, path, raw) },
    body: raw || undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const stateOf = async (pc: { deviceToken: string }) => (await json(h, "GET", "/v1/device/state", undefined, pc.deviceToken)).body;

beforeAll(async () => {
  h = await startHarness({ env: { INTERNAL_SECRET_RELEASES: RELEASE_SECRET, RELEASE_BROADCAST_SPREAD_MS: "0", ROLLOUT_PAUSE_AFTER_FAILURES: "2" } });
  const user = await seedAccount(h, "acct_rel", 6);
  for (let i = 0; i < 6; i++) pcs.push(await linkComputer(h, user, `PC ${i}`));
});
afterAll(async () => h.close());

describe("desktop app updates", () => {
  it("offers the configured version and no installer before any release is announced", async () => {
    const s = await stateOf(pcs[0]!);
    expect(s.app).toMatchObject({ latest_version: "0.1.0", min_supported_version: "0.1.0", installer: null, required: false });
  });

  it("refuses unsigned, wrongly signed, or Replit-signed announcements", async () => {
    const res = await fetch(`${h.base}/internal/v1/app-releases/0.1.1`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(release("0.1.1")),
    });
    expect(res.status).toBe(401);
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", release("0.1.1"), "test-secret-replit-to-orch-0123456789abcdef")).status).toBe(401);
  });

  it("checks the installer before accepting it", async () => {
    const elsewhere = release("0.1.1");
    elsewhere.installer.url = "https://evil.example.com/person.ai_0.1.1_x64-setup.exe";
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", elsewhere)).status).toBe(400);
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", { ...release("0.1.1"), latest_version: "0.1.2" })).status).toBe(400);
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", release("0.1.1", "nothex"))).status).toBe(400);
    expect((await rel("PUT", "/internal/v1/app-releases/latest", release("0.1.1"))).status).toBe(400);
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.2", release("0.1.1"))).status).toBe(400); // url lacks 0.1.2
  });

  it("announces release.json, tells connected PCs, and offers the installer", async () => {
    const pc = await new FakePc(h.wsBase, pcs[0]!.deviceToken).connect();
    const put = await rel("PUT", "/internal/v1/app-releases/0.1.1", release("0.1.1"));
    expect(put.status).toBe(201);
    await pc.next("state_changed");
    await pc.close();

    const s = await stateOf(pcs[0]!);
    expect(s.app).toEqual({
      latest_version: "0.1.1",
      min_supported_version: "0.1.0",
      download_url: "https://person.ai/download/windows",
      release_notes_url: null,
      installer: { url: `${PREFIX}0.1.1/person.ai_0.1.1_x64-setup.exe`, sha256: release("0.1.1").installer.sha256, size: 10649944, needs_admin: false },
      required: false,
    });
    // Announcing the same build again is harmless; a different file for the same version is not.
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", release("0.1.1"))).status).toBe(200);
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.1", release("0.1.1", "a".repeat(64)))).status).toBe(409);
  });

  it("rolls out to a stable share of computers and can pause", async () => {
    expect((await rel("PUT", "/internal/v1/app-releases/0.1.2", { ...release("0.1.2"), rollout_percent: 50 })).status).toBe(201);
    for (const pc of pcs) {
      const s = await stateOf(pc);
      expect(s.app.latest_version).toBe("0.1.2");
      expect(s.app.installer !== null).toBe(rolloutBucket(pc.deviceId) < 50);
    }
    expect((await rel("PATCH", "/internal/v1/app-releases/0.1.2", { paused: true })).body.paused).toBe(true);
    for (const pc of pcs) expect((await stateOf(pc)).app.installer).toBeNull();
    expect((await rel("PATCH", "/internal/v1/app-releases/0.1.2", { paused: false, rollout_percent: 100, min_supported_version: "0.1.1", required: true })).status).toBe(200);
    const s = await stateOf(pcs[1]!);
    expect(s.app).toMatchObject({ latest_version: "0.1.2", min_supported_version: "0.1.1", required: true });
    expect(s.app.installer).not.toBeNull();
    expect((await rel("PATCH", "/internal/v1/app-releases/0.1.2", { bogus: 1 })).status).toBe(400);
    expect((await rel("PATCH", "/internal/v1/app-releases/9.9.9", { paused: true })).status).toBe(404);
  });

  it("re-running the release workflow keeps a pause, a smaller rollout and the minimum", async () => {
    expect((await rel("PATCH", "/internal/v1/app-releases/0.1.2", { rollout_percent: 30, paused: true })).status).toBe(200);
    const again = await rel("PUT", "/internal/v1/app-releases/0.1.2", release("0.1.2"));
    expect(again.body).toMatchObject({ rollout_percent: 30, paused: true, required: true, min_supported_version: "0.1.1" });
    expect((await rel("PATCH", "/internal/v1/app-releases/0.1.2", { rollout_percent: 100, paused: false })).status).toBe(200);
  });

  it("an unpublished release is stored but not offered", async () => {
    expect((await rel("PUT", "/internal/v1/app-releases/0.2.0", { ...release("0.2.0"), publish: false })).status).toBe(201);
    expect((await stateOf(pcs[0]!)).app.latest_version).toBe("0.1.2");
  });

  it("pauses a rollout on its own after repeated rollbacks", async () => {
    const report = (pc: { deviceToken: string }, result: string) =>
      json(h, "POST", "/v1/device/updates/report", { from: "0.1.1", to: "0.1.2", result, detail: "the new version didn't start", at: new Date().toISOString() }, pc.deviceToken);
    expect((await report(pcs[0]!, "updated")).body).toEqual({ ok: true });
    expect((await report(pcs[1]!, "rolled_back")).status).toBe(200);
    expect((await report(pcs[1]!, "rolled_back")).status).toBe(200); // same PC twice counts once
    expect((await rel("GET", "/internal/v1/app-releases/0.1.2")).body.paused).toBe(false);
    expect((await report(pcs[2]!, "failed")).status).toBe(200);
    const r = (await rel("GET", "/internal/v1/app-releases/0.1.2")).body;
    expect(r).toMatchObject({ paused: true, reports: { updated: 1, rolled_back: 1, failed: 1 } });
    expect(r.paused_reason).toContain("2 computers");
    expect((await stateOf(pcs[3]!)).app.installer).toBeNull();

    const list = (await rel("GET", "/internal/v1/app-releases")).body;
    expect(list.current).toBe("0.1.2");
    expect(list.releases.map((x: any) => x.version)).toEqual(["0.2.0", "0.1.2", "0.1.1"]);

    expect((await json(h, "POST", "/v1/device/updates/report", { from: "x", to: "y", result: "exploded", at: new Date().toISOString() }, pcs[0]!.deviceToken)).status).toBe(400);
    expect((await json(h, "POST", "/v1/device/updates/report", { from: "x", to: "y", result: "updated", at: new Date().toISOString() })).status).toBe(401);
  });
});

describe("without a release secret", () => {
  it("answers 503 instead of accepting anything", async () => {
    const h2 = await startHarness({ db: h.db });
    try {
      const raw = JSON.stringify(release("0.3.0"));
      const res = await fetch(`${h2.base}/internal/v1/app-releases/0.3.0`, {
        method: "PUT", headers: { "content-type": "application/json", ...signHeaders(RELEASE_SECRET, "PUT", "/internal/v1/app-releases/0.3.0", raw) }, body: raw,
      });
      expect(res.status).toBe(503);
    } finally {
      await h2.close();
    }
  });
});
