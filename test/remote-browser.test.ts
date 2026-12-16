/**
 * The phone remote (/remote) in a real browser, against this server, a pretend PC and a pretend
 * Gemini Live: sign-in with "Stay signed in", picking the computer, typing without a microphone,
 * the PC's screen on the phone, approving a send with a tap, pointing at the screen, hold-to-talk
 * with a (fake) microphone, and the settings panel (standing instructions and memory).
 *
 * Needs Playwright with Chromium; skipped where it isn't installed.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeLive, FakePc, json, linkComputer, startHarness, waitFor, type Harness } from "./helpers.js";
import { AgentService } from "../src/agent/runner.js";
import { Router } from "../src/agent/router.js";
import type { ActorSession, ModelChoice, Part, Provider } from "../src/agent/types.js";

const require = createRequire(import.meta.url);
let chromium: any = null;
try {
  chromium = require("playwright").chromium;
} catch {
  chromium = null;
}
const browser = chromium
  ? await chromium
      .launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] })
      .catch(() => null)
  : null;

/** An 8x5 coral picture: what the pretend PC's screen looks like. */
const SCREEN_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAAEUlEQVR4nGP4H2WDFTHQQQIAkuo/SZ/tkUgAAAAASUVORK5CYII=";
const PASSWORD = "e2e-password-0123456789";

/** The careful model: approves, and keeps what it was shown. */
class OkChecker implements Provider {
  name = "anthropic" as const;
  checks: string[] = [];
  async once(_c: ModelChoice, _system: string, user: Part[]) {
    this.checks.push(user.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"));
    return { text: JSON.stringify({ approve: true, reason: "It's the chat you asked for." }), usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 } };
  }
  actor(): ActorSession {
    throw new Error("no actor in browser tests");
  }
}

let h: Harness;
let live: FakeLive;
let pc: FakePc;
let deviceId: string;
let deviceToken: string;
const calls: { name: string; args: any }[] = [];

describe.skipIf(!browser)("Phone remote in a browser", () => {
  beforeAll(async () => {
    live = new FakeLive();
    await live.start();
    h = await startHarness({
      env: {
        TEST_MODE: "1", TEST_CONSOLE_PASSWORD: PASSWORD,
        GEMINI_API_KEY: "gem-test", GEMINI_LIVE_URL: live.url, TALK_JOIN_WAIT_MS: "300", TALK_COUNTDOWN_S: "1",
      },
      agent: (ctx) => new AgentService(ctx, new Router({ anthropic: new OkChecker() }), { maxSteps: 5, maxCreditsPerTask: 50, markup: 2, askTimeoutS: 5, maxRequestBytes: 3_200_000 }),
    });
    // The test account (as the console's sign-in makes it) with one linked computer.
    const login = await fetch(`${h.base}/test/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const session = await (await fetch(`${h.base}/test/api/session`, { method: "POST", headers: { cookie } })).json();
    const linked = await linkComputer(h, session.token, "Travel PC");
    deviceId = linked.deviceId;
    deviceToken = linked.deviceToken;
    pc = await new FakePc(h.wsBase, linked.deviceToken).connect();
    // The PC answers through MCP (its app doesn't join Talk sessions in this test).
    pc.answer = (_s, msg) => {
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/list") {
        return {
          jsonrpc: "2.0", id: msg.id,
          result: { tools: ["ghost_screenshot", "ghost_click", "ghost_type", "pai_email"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: { x: { type: "number" }, op: { type: "string" } } } })) },
        };
      }
      if (msg.method === "tools/call") {
        calls.push({ name: msg.params.name, args: msg.params.arguments });
        if (msg.params.name === "ghost_screenshot") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: SCREEN_PNG, mimeType: "image/png" }] } };
        return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params.name}` }] } };
      }
      return null;
    };
  });

  afterAll(async () => {
    await h?.talk.stopAll("test_end");
    await pc?.close();
    await browser?.close();
    await h?.close();
    live?.wss.close();
  });

  it("signs in once and stays signed in", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.goto(`${h.base}/remote`);
    await page.fill("#spw", "wrong");
    await page.click("#sf button");
    await expect.poll(() => page.textContent("#serr")).toMatch(/isn't the password/);
    expect(await page.isChecked("#srem")).toBe(true);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });
    expect(await page.textContent("#dev")).toContain("● Travel PC");
    const cookie = (await ctx.cookies()).find((c: any) => c.name === "pai_test_console");
    // A lasting cookie (about a year), not one that ends with the browser.
    expect(cookie.expires - Date.now() / 1000).toBeGreaterThan(300 * 86400);
    // A new tab later: straight in, no password.
    const again = await ctx.newPage();
    await again.goto(`${h.base}/remote`);
    await again.waitForSelector("#dev option", { state: "attached" });
    expect(await again.$("#spw")).toBeNull();
    await ctx.close();
  });

  it("types without a microphone, shows the PC's screen, and asks before a send", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    // No microphone on this phone.
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    });
    await page.goto(`${h.base}/remote`);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });
    expect(await page.inputValue("#dev")).toBe(deviceId);

    // The PC says its Talk mode is off: the session starts on the remote tools at once, and the
    // phone says how to make steps faster.
    pc.send({ type: "status", paused: false, user_active: false, sessions: 0, app_version: "0.1.6", talk: false });
    await waitFor(async () => (await h.db.query("select last_status from devices where id = $1", [deviceId])).rows[0]?.last_status?.talk === false, 3000);

    // Typing starts a session; the message waits for it and reaches the AI.
    const setups = live.setups.length;
    await page.fill("#text", "email the #design-team notes");
    await page.click("#send");
    await expect.poll(() => page.textContent("#st"), { timeout: 8000 }).toMatch(/Live \(remote tools, slower\)/);
    await expect.poll(() => page.textContent("#log")).toMatch(/turn on Talk mode in the person\.ai app on this computer/);
    expect(live.setups.length).toBe(setups + 1);
    await waitFor(async () => live.received.some((m) => JSON.stringify(m).includes("email the #design-team notes")), 5000);

    // The PC's screen shows on the phone.
    await page.waitForSelector("#img:not([hidden])", { timeout: 8000 });
    await expect.poll(() => page.evaluate(() => (document.getElementById("img") as HTMLImageElement).naturalWidth)).toBe(8);

    // A send waits for a tap on the phone; Approve runs it.
    live.toolCall("e1", "pai_email", { op: "send" });
    await page.waitForSelector("#sheet.open", { timeout: 8000 });
    expect(await page.textContent("#sh-title")).toBe("Send this?");
    expect(calls.some((c) => c.name === "pai_email")).toBe(false);
    await page.click("#approve");
    expect(await live.response("e1")).toMatchObject({ ok: true });
    expect(calls.some((c) => c.name === "pai_email")).toBe(true);
    await expect.poll(() => page.evaluate(() => document.getElementById("sheet")!.classList.contains("open"))).toBe(false);

    // Stop says no.
    live.toolCall("e2", "pai_email", { op: "send" });
    await page.waitForSelector("#sheet.open", { timeout: 8000 });
    await page.click("#deny");
    expect(await live.response("e2")).toMatchObject({ ok: false, status: "cancelled" });

    // Tapping the screen points at it: the AI is told where.
    await page.click("#img");
    await waitFor(async () => live.received.some((m) => JSON.stringify(m).includes("The person tapped the screen")), 5000);

    // An AI card and its words show in the log.
    live.toolCall("e3", "show_card", { title: "Sent", body: "Notes went to #design-team" });
    await expect.poll(() => page.textContent("#log")).toContain("Notes went to #design-team");

    await page.click("#stop");
    await expect.poll(() => page.textContent("#st")).toBe("Not connected");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("reconnects when the phone's connection drops, with a waiting approval", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    });
    await page.goto(`${h.base}/remote`);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });
    await page.fill("#text", "email the #design-team notes");
    await page.click("#send");
    await expect.poll(() => page.textContent("#st"), { timeout: 8000 }).toMatch(/Live/);

    // The network drops; getting back in takes a moment, and meanwhile the AI wants to send.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/v1/talk/sessions/*/resume", async (route: any) => {
      await held;
      await route.continue();
    });
    await page.evaluate("s.ws.close()");
    await expect.poll(() => page.textContent("#st")).toBe("Reconnecting...");
    live.toolCall("rs1", "pai_email", { op: "send" });
    await new Promise((r) => setTimeout(r, 500));
    expect(calls.filter((c) => c.name === "pai_email").length).toBe(1); // only the earlier test's send
    release();
    await expect.poll(() => page.textContent("#log"), { timeout: 8000 }).toContain("Reconnected.");
    await expect.poll(() => page.textContent("#st")).toMatch(/Live/);
    // The waiting send shows up again on the phone; Approve runs it.
    await page.waitForSelector("#sheet.open", { timeout: 8000 });
    await page.click("#approve");
    expect(await live.response("rs1")).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.name === "pai_email").length).toBe(2);

    await page.click("#stop");
    await expect.poll(() => page.textContent("#st")).toBe("Not connected");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("holds to talk: the microphone's sound reaches the AI only while held", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["microphone"] });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(`${h.base}/remote`);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });

    const audioBefore = live.received.filter((m) => m.realtimeInput?.audio).length;
    const box = await page.locator("#talk").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect.poll(() => page.textContent("#st"), { timeout: 8000 }).toMatch(/Live/);
    await waitFor(async () => live.received.filter((m) => m.realtimeInput?.audio).length > audioBefore + 3, 8000);
    // Push-to-talk: the AI is told when the speech starts (even on the press that started the
    // session) and when it ends.
    const startAt = live.received.findIndex((m, i) => i >= 0 && m.realtimeInput?.activityStart);
    expect(startAt).toBeGreaterThanOrEqual(0);
    await page.mouse.up();
    await waitFor(async () => live.received.some((m) => m.realtimeInput?.activityEnd), 3000);
    // Released: the sound stops.
    await new Promise((r) => setTimeout(r, 400));
    const afterRelease = live.received.filter((m) => m.realtimeInput?.audio).length;
    await new Promise((r) => setTimeout(r, 700));
    expect(live.received.filter((m) => m.realtimeInput?.audio).length).toBe(afterRelease);

    await page.click("#stop");
    await expect.poll(() => page.textContent("#st")).toBe("Not connected");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("shows any AI's waiting approvals and sends the decision from the phone", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(`${h.base}/remote#approvals`);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });
    expect(await page.isHidden("#aprs")).toBe(true);

    // An outside AI on the PC wants to send something: the desktop app asks the owner.
    const ask = (id: string) => json(h, "POST", "/v1/device/approvals", {
      id, nonce: "n0nce-123456", kind: "action", action_sha256: "ef".repeat(32), title: "Send the reply to Leah in Outlook",
      category: "send", window: "Outlook - Inbox", image_base64: SCREEN_PNG, image_mime: "image/png",
      key_id: "key_x", client: "Claude", expires_at: Math.floor(Date.now() / 1000) + 600,
    }, deviceToken);
    expect((await ask("apr_phone0001")).status).toBe(200);
    await page.waitForSelector("#aprs .apr", { timeout: 8000 });
    const card = await page.textContent("#aprs");
    expect(card).toContain("Waiting for your OK");
    expect(card).toContain("Send the reply to Leah in Outlook");
    expect(card).toContain("Claude on Travel PC · Outlook - Inbox");
    await expect.poll(() => page.evaluate(() => (document.querySelector("#aprs img") as HTMLImageElement | null)?.naturalWidth ?? 0)).toBe(8);
    await page.click('#aprs button[data-d="approve"]');
    await expect.poll(async () => (await json(h, "GET", "/v1/device/approvals/apr_phone0001", undefined, deviceToken)).body.state).toBe("approved");
    await expect.poll(() => page.isHidden("#aprs")).toBe(true);
    expect(await page.textContent("#log")).toContain("Approved. The computer goes ahead.");

    // Deny works the same way.
    expect((await ask("apr_phone0002")).status).toBe(200);
    await page.waitForSelector('#aprs button[data-d="deny"]', { timeout: 8000 });
    await page.click('#aprs button[data-d="deny"]');
    await expect.poll(async () => (await json(h, "GET", "/v1/device/approvals/apr_phone0002", undefined, deviceToken)).body.state).toBe("denied");

    // Notifications: the service worker runs and Settings offers to turn them on.
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration("/remote")))).toBe(true);
    await page.click("#more");
    await page.waitForSelector("#non", { timeout: 5000 });
    expect(await page.textContent("#notif")).toContain("Turn on notifications");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("edits the computer's standing instructions and memory", async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await page.goto(`${h.base}/remote`);
    await page.fill("#spw", PASSWORD);
    await page.click("#sf button");
    await page.waitForSelector("#dev option", { state: "attached" });
    await page.click("#more");
    await page.fill("#instr", "Use Outlook, not Gmail.");
    await page.click("#saveinstr");
    await expect.poll(() => page.textContent("#instrmsg")).toBe("Saved.");
    await page.fill("#newmem", "My manager is Leah");
    await page.click("#addmem");
    await expect.poll(() => page.textContent("#mems")).toContain("My manager is Leah");
    // Earlier sessions are listed with a replay link, newest first (the typed one is the oldest).
    await expect.poll(() => page.locator("#hist a.hist").count()).toBe(3);
    const href = await page.locator("#hist a.hist").last().getAttribute("href");
    expect(href).toMatch(/^\/replay\?talk=tlk_/);

    // Every AI on the computer gets them: they're in the device's profile.
    const session = await page.evaluate(() => sessionStorage.getItem("pai_t"));
    const prof = await json(h, "GET", `/v1/devices/${deviceId}/profile`, undefined, session!);
    expect(prof.body.instructions).toBe("Use Outlook, not Gmail.");
    expect(prof.body.memories.map((m: any) => m.text)).toContain("My manager is Leah");

    // Forget it again.
    await page.click("#mems button");
    await expect.poll(() => page.textContent("#mems")).not.toContain("My manager is Leah");

    // The replay page plays the session back.
    await page.goto(`${h.base}${href}`);
    await expect.poll(() => page.textContent("#events").catch(() => ""), { timeout: 5000 }).toContain("email the #design-team notes");
    const steps = await page.textContent("#events");
    expect(steps).toMatch(/Notes went to #design-team/);
    expect(steps).toMatch(/Not approved|didn't approve/i);
    // Each check and step shows how long it took, and the session's speed is summed up.
    expect(steps).toMatch(/Checked, OK · \d+ (ms|s)/);
    expect(steps).toMatch(/Speed2 careful checks, usually \d/);
    await ctx.close();
  });
});
