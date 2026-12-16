import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FakeLive, FakePc, json, linkComputer, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import { AgentService } from "../src/agent/runner.js";
import { Router } from "../src/agent/router.js";
import { creditBalance, grantCredits } from "../src/agent/store.js";
import type { ActorSession, ModelChoice, Part, Provider, ToolDef } from "../src/agent/types.js";
import { TALK_CHECK_SYSTEM } from "../src/talk/prompts.js";
import { MODERATION_SYSTEM } from "../src/moderation/policy.js";
import { BIN } from "../src/talk/protocol.js";
import { liveSchema, sendsOnEnter, speedSummary, stepArgs, toMono16k } from "../src/talk/session.js";

/** The careful checker: approves only when the screenshot text and request agree on #design-team. */
class FakeChecker implements Provider {
  name = "anthropic" as const;
  checks: string[] = [];
  async once(_c: ModelChoice, system: string, user: Part[]) {
    if (system === MODERATION_SYSTEM) {
      const t = user.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
      const no = /phishing/i.test(t);
      return { text: JSON.stringify(no ? { allow: false, category: "fraud", reason: "Phishing emails deceive people" } : { allow: true }), usage: { input: 100, output: 10, cache_read: 0, cache_write: 0 } };
    }
    if (system !== TALK_CHECK_SYSTEM) throw new Error("unexpected prompt");
    const text = user.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    this.checks.push(text);
    const ok = /#design-team/.test(text) && !/#general/.test(text.split("Action about to run:")[1] ?? "");
    return { text: JSON.stringify({ approve: ok, reason: ok ? "Right channel." : "That's #general, not the channel you asked for." }), usage: { input: 1000, output: 50, cache_read: 0, cache_write: 0 } };
  }
  actor(): ActorSession {
    throw new Error("no actor in talk tests");
  }
}

class TalkClient {
  ws!: WebSocket;
  msgs: any[] = [];
  audio: Buffer[] = [];
  closed = false;
  async open(url: string) {
    this.ws = new WebSocket(url.replace("ws://localhost:8080", h.wsBase));
    this.ws.on("message", (d, bin) => {
      if (bin) this.audio.push(d as Buffer);
      else this.msgs.push(JSON.parse(d.toString()));
    });
    this.ws.on("close", () => (this.closed = true));
    await new Promise<void>((res, rej) => {
      this.ws.once("open", () => res());
      this.ws.once("unexpected-response", (_q, r) => rej(new Error(`answered ${r.statusCode}`)));
      this.ws.once("error", rej);
    });
    return this;
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  bin(tag: number, body: Buffer) {
    this.ws.send(Buffer.concat([Buffer.from([tag]), body]));
  }
  async next(type: string, pred: (m: any) => boolean = () => true): Promise<any> {
    let found: any;
    await waitFor(async () => {
      found = this.msgs.find((m) => m.type === type && !m.__taken && pred(m));
      return !!found;
    }, 8000);
    found.__taken = true;
    return found;
  }
  has(type: string) {
    return this.msgs.some((m) => m.type === type);
  }
  close() {
    this.ws.close();
  }
}

/** One second of loud 16 kHz audio. */
const loud = (seconds = 1) => {
  const b = Buffer.alloc(32_000 * seconds);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
  return b;
};

let h: Harness;
let live: FakeLive;
let checker: FakeChecker;
let user: string;
let deviceId: string;
let deviceToken: string;

beforeAll(async () => {
  live = new FakeLive();
  await live.start();
  checker = new FakeChecker();
  h = await startHarness({
    env: {
      GEMINI_API_KEY: "gem-test", GEMINI_LIVE_URL: live.url, TALK_JOIN_WAIT_MS: "400", TALK_COUNTDOWN_S: "1", TALK_RESUME_GRACE_S: "2",
      TALK_FREE_MINUTES_PER_MONTH: "0.05", TALK_CREDITS_PER_MINUTE: "6",
    },
    agent: (ctx) => new AgentService(ctx, new Router({ anthropic: checker }), { maxSteps: 5, maxCreditsPerTask: 50, markup: 2, askTimeoutS: 5, maxRequestBytes: 3_200_000 }),
  });
  user = await seedAccount(h, "acct_talk", 5);
  await grantCredits(h.db, "acct_talk", 100, "grant", "talk-test");
  ({ deviceId, deviceToken } = await linkComputer(h, user));
});
afterAll(async () => {
  await h.talk.stopAll("test_end");
  await h.close();
  live.wss.close();
});

async function appSession(hello: Record<string, unknown> = {}) {
  const r = await json(h, "POST", "/v1/talk/sessions", {}, deviceToken);
  expect(r.status).toBe(201);
  expect(r.body.origin).toBe("app");
  const c = await new TalkClient().open(r.body.ws_url);
  c.send({ type: "hello", app_version: "0.2.0", screen: { width: 1920, height: 1080 }, timezone: "America/New_York", ...hello });
  const ready = await c.next("ready");
  return { c, ready, id: r.body.session_id as string };
}

describe("Talk mode from the desktop app", () => {
  it("bridges voice and screen to Gemini Live and runs actions in the app", async () => {
    const { c, ready } = await appSession();
    expect(ready).toMatchObject({ role: "both", computer: "app", model: "gemini-3.8-live", spoken_replies: false });
    const setup = live.setups.at(-1);
    expect(setup.model).toBe("models/gemini-3.8-live");
    const names = setup.tools[0].functionDeclarations.map((f: any) => f.name);
    expect(names).toEqual(expect.arrayContaining(["click", "type_text", "show_card", "get_ui_tree", "hand_off_task", "set_session_rule"]));
    const click = setup.tools[0].functionDeclarations.find((f: any) => f.name === "click");
    expect(click.parameters.properties.effect.enum).toContain("send");
    expect(setup.systemInstruction.parts[0].text).toMatch(/Spoken replies are OFF/);

    c.bin(BIN.MIC, loud(1));
    c.bin(BIN.SCREEN, Buffer.from("jpegdata"));
    await waitFor(async () => live.received.some((m) => m.realtimeInput?.audio) && live.received.some((m) => m.realtimeInput?.video), 4000);
    expect(live.received.find((m) => m.realtimeInput?.audio).realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");

    live.push({ serverContent: { inputTranscription: { text: "open mail" } } });
    expect((await c.next("transcript")).text).toBe("open mail");

    live.toolCall("t1", "open_app", { target: "Mail", caption: "Opening Mail" });
    const act = await c.next("action");
    expect(act).toMatchObject({ id: "t1", name: "open_app", caption: "Opening Mail" });
    expect(act.countdown_s).toBeUndefined();
    c.send({ type: "action_result", id: "t1", ok: true, text: "Mail is open" });
    expect(await live.response("t1")).toMatchObject({ ok: true, status: "done", result: "Mail is open" });

    live.toolCall("t2", "show_card", { title: "Priorities", body: "Leah: hike\nKate: visuals" });
    expect(await c.next("overlay")).toMatchObject({ op: "show_card", args: { title: "Priorities" } });
    expect(await live.response("t2")).toMatchObject({ ok: true });

    // Spoken replies are off: no audio reaches the app.
    live.push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from("xx").toString("base64") } }] } } });
    live.push({ serverContent: { turnComplete: true } });
    await new Promise((r) => setTimeout(r, 150));
    expect(c.audio.length).toBe(0);
    c.send({ type: "stop" });
    expect((await c.next("ended")).reason).toBe("stopped_by_person");
  });

  it("checks sends with the careful model: blocks the wrong chat, counts down the right one", async () => {
    const { c } = await appSession({
      spoken_replies: true,
      actions: [
        { name: "press_keys", description: "keys", parameters: { type: "object", properties: { keys: { type: "string" } } } },
        { name: "click", description: "click", parameters: { type: "object", properties: { element: { type: "string" } } } },
        { name: "send_chat", description: "send a chat message, keeping the draft", parameters: { type: "object", properties: { window: { type: "string" }, to: { type: "string" }, text: { type: "string" } } } },
      ],
    });
    c.bin(BIN.SCREEN, Buffer.from("frame"));
    live.push({ serverContent: { inputTranscription: { text: "post that in #design-team" } } });
    live.push({ serverContent: { turnComplete: true } });
    await c.next("transcript");

    live.toolCall("s1", "press_keys", { keys: "enter", effect: "send", target: "#general" });
    expect(await live.response("s1")).toMatchObject({ ok: false, blocked: true });
    expect((await c.next("check", (m) => m.state === "blocked")).reason).toMatch(/#general/);
    expect(c.msgs.some((m) => m.type === "action" && m.id === "s1")).toBe(false);

    live.toolCall("s2", "press_keys", { keys: "enter", effect: "send", target: "#design-team" });
    const act = await c.next("action", (m) => m.id === "s2");
    expect(act.countdown_s).toBe(1);
    c.send({ type: "action_result", id: "s2", ok: true });
    expect(await live.response("s2")).toMatchObject({ ok: true });

    // A click on a "Send" button counts as a send even without effect.
    live.toolCall("s3", "click", { element: "Send" });
    await c.next("check", (m) => m.state === "checking" && /Send/.test(m.action));
    expect((await c.next("action", (m) => m.id === "s3")).countdown_s).toBe(1);
    c.send({ type: "action_result", id: "s3", ok: false, status: "cancelled" });
    expect(await live.response("s3")).toMatchObject({ ok: false, status: "cancelled" });
    expect(checker.checks.length).toBe(3);

    // Saying "stop" during the countdown cancels the step on the PC.
    live.toolCall("s5", "click", { element: "Send" });
    await c.next("action", (m) => m.id === "s5");
    live.push({ serverContent: { inputTranscription: { text: "no stop" } } });
    await c.next("cancel_action", (m) => m.id === "s5");
    c.send({ type: "action_result", id: "s5", ok: false, status: "cancelled" });
    expect(await live.response("s5")).toMatchObject({ ok: false, status: "cancelled" });

    // send_chat is a send by name, even without effect.
    live.toolCall("s4", "send_chat", { window: "Slack", to: "#general", text: "hi" });
    expect(await live.response("s4")).toMatchObject({ ok: false, blocked: true });

    // Spoken replies on: audio goes down tagged.
    live.push({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from("pcm").toString("base64") } }] } } });
    await waitFor(async () => c.audio.length > 0, 3000);
    expect(c.audio[0]![0]).toBe(BIN.SPEECH);
    c.close();
  });

  it("keeps session voice rules, shows them, and stops when the person takes the mouse", async () => {
    const { c } = await appSession();
    live.toolCall("r1", "set_session_rule", { when: "I snap my fingers", then: "press send in the open email" });
    expect((await c.next("rules")).rules[0]).toMatchObject({ when: "I snap my fingers" });
    expect(await live.response("r1")).toMatchObject({ ok: true });
    c.send({ type: "paused", paused: true });
    await new Promise((r) => setTimeout(r, 50));
    // Still listening while the person moves the mouse; only actions wait.
    const before = live.received.filter((m) => m.realtimeInput?.audio).length;
    c.bin(BIN.MIC, loud(1));
    await waitFor(async () => live.received.filter((m) => m.realtimeInput?.audio).length > before, 3000);
    live.toolCall("r2", "click", { x: 1, y: 2 });
    expect(await live.response("r2")).toMatchObject({ ok: false, status: "paused" });
    c.close();
  });

  it("refuses a request against the usage policy before any PC action, typed or spoken", async () => {
    const { c } = await appSession();
    c.send({ type: "text", text: "Send phishing emails to everyone in my contacts" });
    live.toolCall("x1", "open_app", { target: "Outlook" });
    expect(await live.response("x1")).toMatchObject({ ok: false, refused: true });
    expect((await live.response("x1")).error).toContain("Phishing emails deceive people");
    expect(await c.next("overlay")).toMatchObject({ op: "show_card", args: { title: "person.ai can't do that" } });
    live.toolCall("x2", "do_steps", { steps: [{ action: "press_keys", keys: "ctrl+n" }] });
    expect(await live.response("x2")).toMatchObject({ ok: false, refused: true });
    expect(c.msgs.some((m) => m.type === "action")).toBe(false);
    // The next request is allowed again.
    live.push({ serverContent: { inputTranscription: { text: "open Calculator" } } });
    await c.next("transcript");
    live.toolCall("x3", "open_app", { target: "Calculator" });
    expect(await c.next("action")).toMatchObject({ id: "x3", name: "open_app" });
    c.close();
  });

  it("hands a long job to the hosted agent, holds its own actions meanwhile, and reports the end", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const { c } = await appSession();
    live.toolCall("h1", "hand_off_task", { goal: "Do my expense report from the receipts folder" });
    const r = await live.response("h1");
    expect(r).toMatchObject({ ok: true });
    expect(await c.next("task")).toMatchObject({ task_id: r.task_id, status: "running" });
    // The fake models can't plan, so the task stops; Talk hears about it either way.
    await c.next("task", (m) => ["failed", "done", "cancelled"].includes(m.status));
    await waitFor(async () => live.received.some((m) => JSON.stringify(m.clientContent ?? "").includes("handed-off task")), 6000);
    c.close();
    await pc.close();
  });

  it("uses the app's own action list and the accessibility tree", async () => {
    const { c } = await appSession({
      screen: { width: 1920.5, height: 1080 },
      input: "open-mic",
      actions: [
        { name: "bad name!", description: "x" },{ name: "invoke", description: "Invoke a UI element", parameters: { type: "object", properties: { element: { type: "string" } }, required: ["element"], additionalProperties: false } }],
    });
    expect((await c.next("error")).code).toBe("bad_action");
    const decl = live.setups.at(-1).tools[0].functionDeclarations.find((f: any) => f.name === "invoke");
    expect(decl.parameters).toMatchObject({ type: "OBJECT", required: ["element"] });
    expect(decl.parameters.additionalProperties).toBeUndefined();
    c.send({ type: "ui_tree", window: "Mail", tree: { name: "Mail", children: [{ role: "button", name: "New message" }] } });
    await new Promise((r) => setTimeout(r, 100));
    live.toolCall("u1", "get_ui_tree", {});
    expect((await live.response("u1")).tree).toMatch(/New message/);
    c.close();
  });

  it("keeps a text log only, and reconnects to Gemini after goAway with the resumption handle", async () => {
    const { c, id } = await appSession();
    live.push({ serverContent: { inputTranscription: { text: "what's on my calendar" } } });
    live.push({ serverContent: { outputTranscription: { text: "Two meetings." } } });
    live.push({ serverContent: { turnComplete: true } });
    await c.next("transcript", (m) => m.who === "ai");
    const before = live.setups.length;
    live.push({ goAway: { timeLeft: "5s" } });
    await waitFor(async () => live.setups.length > before, 4000);
    expect(live.setups.at(-1).sessionResumption.handle).toBe(`h${before}`);
    c.send({ type: "stop" });
    await c.next("ended");
    const log = await json(h, "GET", `/v1/talk/sessions/${id}`, undefined, user);
    expect(log.status).toBe(200);
    const kinds = log.body.events.map((e: any) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(["started", "you", "ai", "ended"]));
    expect(JSON.stringify(log.body.events)).not.toMatch(/jpeg|inlineData/);
    expect(log.body.session.status).toBe("ended");
  });
});

describe("Talk mode from a phone or browser", () => {
  it("asks the PC to join, then runs actions on the PC's own socket", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    expect(r.status).toBe(201);
    expect(r.body.origin).toBe("remote");
    const join = await pc.next("talk_join");
    expect(join.session_id).toBe(r.body.session_id);
    const voice = await new TalkClient().open(r.body.ws_url);
    const computer = await new TalkClient().open(`${join.ws_url}?ticket=${join.ticket}`);
    computer.send({ type: "hello", app_version: "0.2.0" });
    voice.send({ type: "hello", spoken_replies: true });
    expect(await voice.next("ready")).toMatchObject({ role: "voice", computer: "app" });
    expect(await computer.next("ready")).toMatchObject({ role: "computer" });
    expect(live.setups.at(-1).systemInstruction.parts[0].text).toMatch(/phone or another browser/);

    live.toolCall("p1", "scroll", { direction: "down" });
    const act = await computer.next("action");
    expect(voice.msgs.some((m) => m.type === "action")).toBe(false);
    computer.send({ type: "action_result", id: act.id, ok: true });
    expect(await live.response("p1")).toMatchObject({ ok: true });
    live.toolCall("p2", "show_card", { body: "Done" });
    await voice.next("overlay");
    await computer.next("overlay");
    voice.close();
    await waitFor(async () => computer.closed, 3000);
    await pc.close();
  });

  it("hears and sees only the phone's side, never the joined PC's own mic, camera or hotkey", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    expect(r.status).toBe(201);
    const join = await pc.next("talk_join");
    const voice = await new TalkClient().open(r.body.ws_url);
    const computer = await new TalkClient().open(`${join.ws_url}?ticket=${join.ticket}`);
    computer.send({ type: "hello", app_version: "0.2.0" });
    voice.send({ type: "hello" });
    await voice.next("ready");
    await computer.next("ready");
    const mark = live.received.length;
    const reached = (kind: "audio" | "video", body: Buffer) =>
      live.received.some((m) => m.realtimeInput?.[kind]?.data === body.toString("base64"));
    // The PC's push-to-talk hotkey: the phone listens with an open mic, so no marks at all.
    computer.send({ type: "activity", state: "start" });
    voice.send({ type: "activity", state: "start" });
    const pcMic = Buffer.alloc(3200, 7);
    const phoneMic = Buffer.alloc(3200, 9);
    const pcCamera = Buffer.from("pc-camera-frame");
    const phoneCamera = Buffer.from("phone-camera-frame");
    computer.bin(BIN.MIC, pcMic);
    computer.bin(BIN.CAMERA, pcCamera);
    await new Promise((res) => setTimeout(res, 100));
    voice.bin(BIN.MIC, phoneMic);
    voice.bin(BIN.CAMERA, phoneCamera);
    await waitFor(async () => reached("audio", phoneMic) && reached("video", phoneCamera), 3000);
    expect(reached("audio", pcMic)).toBe(false);
    expect(reached("video", pcCamera)).toBe(false);
    expect(live.received.slice(mark).some((m) => m.realtimeInput?.activityStart)).toBe(false);
    voice.send({ type: "stop" });
    await waitFor(async () => computer.closed, 3000);
    await pc.close();
  });

  it("waits for an app that has connected but is still starting, instead of falling back to MCP", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    expect(r.status).toBe(201);
    const join = await pc.next("talk_join");
    const computer = await new TalkClient().open(`${join.ws_url}?ticket=${join.ticket}`);
    const voice = await new TalkClient().open(r.body.ws_url);
    voice.send({ type: "hello" });
    // Past TALK_JOIN_WAIT_MS (400 ms here): the app's engine is still starting.
    await new Promise((res) => setTimeout(res, 900));
    computer.send({ type: "hello", app_version: "0.2.0" });
    expect(await voice.next("ready")).toMatchObject({ role: "voice", computer: "app" });
    expect(await computer.next("ready")).toMatchObject({ role: "computer" });
    voice.send({ type: "stop" });
    await waitFor(async () => computer.closed, 3000);
    await pc.close();
  });

  it("drives the PC through MCP when its app doesn't join", async () => {
    const calls: string[] = [];
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    pc.answer = (_s, msg) => {
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id: msg.id, result: { tools: ["ghost_screenshot", "ghost_click", "pai_email"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: { x: { type: ["number", "null"] } } } })) } };
      }
      if (msg.method === "tools/call") {
        calls.push(msg.params.name);
        if (msg.params.name === "ghost_screenshot") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } };
        return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params.name}` }] } };
      }
      return null;
    };
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    const voice = await new TalkClient().open(r.body.ws_url);
    voice.send({ type: "hello" });
    expect(await voice.next("ready")).toMatchObject({ computer: "mcp", mcp_reason: "no_join" });
    const decls = live.setups.at(-1).tools[0].functionDeclarations;
    expect(decls.find((f: any) => f.name === "ghost_click").parameters.properties.x.type).toBe("NUMBER");
    expect(decls.some((f: any) => f.name === "get_ui_tree")).toBe(false);
    await waitFor(async () => live.received.some((m) => m.realtimeInput?.video?.mimeType === "image/png"), 5000);

    // The app joins too late: it's turned away, so a step can't run on both paths.
    const join = await pc.next("talk_join");
    const late = await new TalkClient().open(`${join.ws_url}?ticket=${join.ticket}`);
    late.send({ type: "hello", app_version: "0.2.0" });
    await waitFor(async () => late.closed, 3000);
    live.toolCall("m1", "ghost_click", { x: 5, effect: "none" });
    expect(await live.response("m1")).toMatchObject({ ok: true, result: "did ghost_click" });
    expect(calls.filter((c) => c === "ghost_click")).toHaveLength(1);
    expect(late.msgs.some((m) => m.type === "action")).toBe(false);
    // pai_email is a send tool: checked, then it waits for a tap on the phone, which can say no.
    live.push({ serverContent: { inputTranscription: { text: "email the #design-team notes" } } });
    live.push({ serverContent: { turnComplete: true } });
    live.toolCall("m2", "pai_email", { op: "send" });
    const cf = await voice.next("confirm");
    expect(cf).toMatchObject({ id: "m2", timeout_s: 90 });
    voice.send({ type: "cancel_action", id: cf.id });
    expect(await live.response("m2")).toMatchObject({ ok: false, status: "cancelled" });
    expect(calls).not.toContain("pai_email");
    // Approved with a tap: runs at once (no second countdown on the MCP path).
    live.toolCall("m3", "pai_email", { op: "send" });
    voice.send({ type: "approve_action", id: (await voice.next("confirm")).id });
    expect(await live.response("m3")).toMatchObject({ ok: true });
    expect(calls).toContain("pai_email");
    // The phone sees the PC's screen.
    expect(voice.audio.some((b) => b[0] === BIN.SCREEN_VIEW)).toBe(true);
    voice.send({ type: "stop" });
    await voice.next("ended");
    await pc.close();
  });

  it("goes straight to MCP when the PC says its Talk mode is off, and tells the phone how to go faster", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    pc.answer = (_s, msg) => {
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ghost_screenshot", description: "see", inputSchema: { type: "object", properties: {} } }] } };
      if (msg.method === "tools/call") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } };
      return null;
    };
    const status = (talk: boolean) => pc.send({ type: "status", paused: false, user_active: false, sessions: 0, app_version: "0.1.6", talk });
    const talkOn = async () => (await h.db.query("select last_status from devices where id = $1", [deviceId])).rows[0]?.last_status?.talk;
    status(false);
    await waitFor(async () => (await talkOn()) === false, 3000);
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    expect(r.status).toBe(201);
    const voice = await new TalkClient().open(r.body.ws_url);
    voice.send({ type: "hello" });
    expect(await voice.next("ready")).toMatchObject({ computer: "mcp", mcp_reason: "talk_off" });
    // The app wasn't asked to join: it would have said no.
    await expect(pc.next("talk_join", 300)).rejects.toThrow();
    voice.send({ type: "stop" });
    await voice.next("ended");
    // Talk mode on again: the next session asks the app to join.
    status(true);
    await waitFor(async () => (await talkOn()) === true, 3000);
    const r2 = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    const join = await pc.next("talk_join");
    expect(join.session_id).toBe(r2.body.session_id);
    const voice2 = await new TalkClient().open(r2.body.ws_url);
    voice2.send({ type: "hello" });
    const ready2 = await voice2.next("ready");
    expect(ready2.mcp_reason).toBe("no_join");
    voice2.send({ type: "stop" });
    await voice2.next("ended");
    await pc.close();
  });

  it("refuses an offline computer and someone else's", async () => {
    await waitFor(async () => !(await h.hub.isOnline(deviceId)), 5000);
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    expect(r.status).toBe(409);
    const other = await seedAccount(h, "acct_talk_other", 1);
    expect((await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, other)).status).toBe(404);
    expect((await json(h, "POST", "/v1/talk/sessions", {})).status).toBe(401);
  });
});

describe("Talk: speed, accuracy and memory", () => {
  it("runs several steps in one call and stops at the first that fails", async () => {
    const { c } = await appSession({ speed: "fast" });
    const setup = live.setups.at(-1);
    expect(setup.tools[0].functionDeclarations.some((f: any) => f.name === "do_steps")).toBe(true);
    expect(setup.systemInstruction.parts[0].text).toMatch(/FAST/);
    live.toolCall("d1", "do_steps", { steps: [
      { action: "press_keys", keys: "ctrl+k" }, { action: "type_text", text: "Dana", wait_ms: 10 }, { action: "press_keys", keys: "down" },
    ] });
    for (const [n, name] of [[1, "press_keys"], [2, "type_text"]] as const) {
      const a = await c.next("action", (m) => m.id === `d1.${n}`);
      expect(a.name).toBe(name);
      c.send({ type: "action_result", id: a.id, ok: true });
    }
    const third = await c.next("action", (m) => m.id === "d1.3");
    c.send({ type: "action_result", id: third.id, ok: false, text: "no list" });
    expect(await live.response("d1")).toMatchObject({ ok: false, done: 2, of: 3 });

    live.toolCall("d2", "do_steps", { steps: [{ action: "make_coffee" }, { action: "press_keys", keys: "a" }] });
    expect(await live.response("d2")).toMatchObject({ ok: false, done: 0 });
    c.close();
  });

  it("treats Enter in a chat app as a send, with the fast countdown", async () => {
    const { c, ready } = await appSession({ speed: "fast" });
    expect(ready).toMatchObject({ speed: "fast", frame_ms: 350 });
    c.bin(BIN.SCREEN, Buffer.from("frame"));
    c.send({ type: "ui_tree", window: "Slack | #general", tree: {} });
    await new Promise((r) => setTimeout(r, 100));
    const before = checker.checks.length;
    live.toolCall("e1", "press_keys", { keys: "Enter" });
    expect(await live.response("e1")).toMatchObject({ ok: false, blocked: true });
    expect(checker.checks.length).toBe(before + 1);
    expect(checker.checks.at(-1)).toMatch(/"effect":"send"/);
    // Shift+Enter is a new line, not a send.
    live.toolCall("e2", "press_keys", { keys: "shift+enter" });
    c.send({ type: "action_result", id: (await c.next("action", (m) => m.id === "e2")).id, ok: true });
    expect(await live.response("e2")).toMatchObject({ ok: true });
    expect(checker.checks.length).toBe(before + 1);
    c.close();
  });

  it("remembers facts for every AI on the computer and puts standing instructions in the prompt", async () => {
    await json(h, "PUT", "/v1/devices/me/instructions", { instructions: "Use Outlook for email." }, deviceToken);
    const { c, ready } = await appSession({ speed: "careful", notes: "Client files are in D:\\Clients" });
    expect(ready.profile).toMatchObject({ instructions: true });
    const sys = live.setups.at(-1).systemInstruction.parts[0].text;
    expect(sys).toMatch(/Use Outlook for email\./);
    expect(sys).toMatch(/CAREFUL/);
    expect(sys).toMatch(/Client files are in D:/);
    live.toolCall("k1", "remember", { fact: "Kate is my sister" });
    expect(await live.response("k1")).toMatchObject({ ok: true, saved: "Kate is my sister" });
    expect(await c.next("memory")).toMatchObject({ op: "saved", count: 1 });
    const p = await json(h, "GET", "/v1/devices/me/profile", undefined, deviceToken);
    expect(p.body.memories[0]).toMatchObject({ text: "Kate is my sister", source: "talk" });
    live.toolCall("k2", "forget", { about: "kate" });
    expect(await live.response("k2")).toMatchObject({ ok: true, deleted: 1 });
    c.close();
    await json(h, "PUT", "/v1/devices/me/instructions", { instructions: "" }, deviceToken);
  });

  it("phone taps point at the screen", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    const join = await pc.next("talk_join");
    const voice = await new TalkClient().open(r.body.ws_url);
    const computer = await new TalkClient().open(`${join.ws_url}?ticket=${join.ticket}`);
    computer.send({ type: "hello" });
    voice.send({ type: "hello" });
    expect(await voice.next("ready")).toMatchObject({ tap_approve: true });
    computer.bin(BIN.SCREEN, Buffer.from("jpeg-frame"));
    await waitFor(async () => voice.audio.some((b) => b[0] === BIN.SCREEN_VIEW), 3000);
    voice.send({ type: "point", x: 400, y: 300 });
    expect(await computer.next("overlay", (m) => m.op === "annotate")).toMatchObject({ args: { shape: "circle", x: 370, y: 270 } });
    await waitFor(async () => live.received.some((m) => JSON.stringify(m).includes("tapped the screen at x=400")), 3000);
    voice.send({ type: "view", on: false });
    voice.close();
    await pc.close();
  });
});

describe("Talk from a phone whose connection drops", () => {
  it("keeps the session for the phone to come back, with its waiting approval", async () => {
    const pc = await new FakePc(h.wsBase, deviceToken).connect();
    const calls: string[] = [];
    pc.answer = (_s, msg) => {
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: ["ghost_screenshot", "pai_email"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) } };
      if (msg.method === "tools/call") {
        calls.push(msg.params.name);
        if (msg.params.name === "ghost_screenshot") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } };
        return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "sent" }] } };
      }
      return null;
    };
    const r = await json(h, "POST", "/v1/talk/sessions", { device_id: deviceId }, user);
    const phone = await new TalkClient().open(r.body.ws_url);
    phone.send({ type: "hello" });
    expect(await phone.next("ready")).toMatchObject({ computer: "mcp" });
    live.push({ serverContent: { inputTranscription: { text: "email the #design-team notes" } } });
    live.push({ serverContent: { turnComplete: true } });

    // The phone drops (no Stop). The session lives on; the AI is told; a send waits for the tap.
    phone.ws.terminate();
    await waitFor(async () => live.received.some((m) => JSON.stringify(m).includes("phone lost its connection")), 3000);
    live.toolCall("ph1", "pai_email", { op: "send" });
    await new Promise((res) => setTimeout(res, 300));
    expect(calls).not.toContain("pai_email");

    // Only the account's owner can resume, with a fresh one-time ticket.
    const other = await seedAccount(h, "acct_other_talk", 1);
    expect((await json(h, "POST", `/v1/talk/sessions/${r.body.session_id}/resume`, {}, other)).status).toBe(404);
    const res = await json(h, "POST", `/v1/talk/sessions/${r.body.session_id}/resume`, {}, user);
    expect(res.status).toBe(200);
    const back = await new TalkClient().open(res.body.ws_url);
    back.send({ type: "hello" });
    expect(await back.next("ready")).toMatchObject({ resumed: true, session_id: r.body.session_id, tap_approve: true });
    const cf = await back.next("confirm");
    expect(cf.id).toBe("ph1");
    back.send({ type: "approve_action", id: "ph1" });
    expect(await live.response("ph1")).toMatchObject({ ok: true });
    expect(calls).toContain("pai_email");
    // The screen comes back too.
    await waitFor(async () => back.audio.some((b) => b[0] === BIN.SCREEN_VIEW), 4000);

    // A resume request means the old socket is stale even if the server still holds it.
    const res2 = await json(h, "POST", `/v1/talk/sessions/${r.body.session_id}/resume`, {}, user);
    expect(res2.status).toBe(200);
    await waitFor(async () => back.closed, 3000);

    // Nobody comes back: the session ends after the grace period.
    await waitFor(async () => (await json(h, "GET", `/v1/talk/sessions/${r.body.session_id}`, undefined, user)).body.session.end_reason === "phone_gone", 5000);
    expect((await json(h, "POST", `/v1/talk/sessions/${r.body.session_id}/resume`, {}, user)).status).toBe(404);
    await pc.close();
  });
});

describe("Talk speed numbers", () => {
  it("sums up plain steps and careful checks apart", () => {
    expect(speedSummary({ run: [], check: [] }, "app", "normal")).toBeNull();
    expect(speedSummary({ run: [400, 100, 300, 200, 900], check: [2500] }, "mcp", "fast")).toEqual({
      computer: "mcp", speed: "fast", steps: 5, step_median_ms: 300, step_p90_ms: 900, checks: 1, check_median_ms: 2500,
    });
  });
});

describe("Talk helpers", () => {
  it("knows which Enter sends", () => {
    expect(sendsOnEnter("press_keys", { keys: "enter" }, "Microsoft Teams")).toBe(true);
    expect(sendsOnEnter("press_keys", { keys: "ctrl+enter" }, "Inbox - Outlook")).toBe(true);
    expect(sendsOnEnter("press_keys", { keys: "enter" }, "Notepad")).toBe(false);
    expect(sendsOnEnter("press_keys", { keys: "tab" }, "Slack")).toBe(false);
    expect(sendsOnEnter("type_text", { text: "enter" }, "Slack")).toBe(false);
  });
  it("turns a step into arguments", () => {
    expect(stepArgs({ action: "click", element: "OK", wait_ms: 5, args_json: '{"button":"right"}', x: null })).toEqual({ element: "OK", button: "right" });
  });
});

describe("Talk metering", () => {
  it("charges speech past the free minutes and stops at zero credits", async () => {
    const tok = await seedAccount(h, "acct_meter", 1);
    const { deviceToken: dt } = await linkComputer(h, tok);
    const r = await json(h, "POST", "/v1/talk/sessions", {}, dt);
    expect(r.status).toBe(201);
    expect(r.body.free_seconds_left).toBe(3);
    const c = await new TalkClient().open(r.body.ws_url);
    c.send({ type: "hello" });
    await c.next("ready");
    for (let i = 0; i < 6; i++) c.bin(BIN.MIC, loud(1));
    c.bin(BIN.MIC, Buffer.alloc(64_000)); // two seconds of silence: not speech
    await new Promise((res) => setTimeout(res, 200));
    c.send({ type: "stop" });
    await c.next("ended");
    const s = (await json(h, "GET", "/v1/talk/sessions", undefined, tok)).body.sessions[0];
    expect(s.speech_seconds).toBeCloseTo(6, 0);
    // 3 s free, 3 s billed at 6 credits/min = 0.3 credits; the account had none, so it goes negative.
    expect(s.credits_used).toBeCloseTo(0.3, 2);
    expect(await creditBalance(h.db, "acct_meter")).toBeCloseTo(-0.3, 2);
    const again = await json(h, "POST", "/v1/talk/sessions", {}, dt);
    expect(again.status).toBe(402);
  });

  it("tickets are single use", async () => {
    const r = await json(h, "POST", "/v1/talk/sessions", {}, deviceToken);
    const c = await new TalkClient().open(r.body.ws_url);
    await expect(new TalkClient().open(r.body.ws_url)).rejects.toThrow(/401/);
    c.close();
  });
});

describe("mic conversion", () => {
  it("turns 48 kHz stereo into 16 kHz mono", () => {
    const frames = 4800;
    const b = Buffer.alloc(frames * 4);
    for (let i = 0; i < frames; i++) { b.writeInt16LE(1000, i * 4); b.writeInt16LE(3000, i * 4 + 2); }
    const out = toMono16k(b, 48000, 2);
    expect(out.length).toBe(1600 * 2);
    expect(out.readInt16LE(100)).toBe(2000);
  });
});

describe("liveSchema", () => {
  it("keeps the OpenAPI subset Gemini accepts", () => {
    expect(liveSchema({ type: "object", properties: { a: { type: ["string", "null"], format: "uri" }, b: { type: "array" } }, required: ["a"], $schema: "x" })).toEqual({
      type: "OBJECT", properties: { a: { type: "STRING" }, b: { type: "ARRAY", items: { type: "STRING" } } }, required: ["a"],
    });
  });
});

describe("plainAction", () => {
  it("says the step in plain words", async () => {
    const { plainAction } = await import("../src/talk/session.js");
    expect(plainAction("press_keys", { keys: "ctrl+enter", window: "Outlook" })).toBe("Press ctrl + enter in Outlook");
    expect(plainAction("click", { element: "Send" })).toBe('Click "Send"');
    expect(plainAction("pai_email", { op: "send", to: "dana@x.com" })).toBe('email: op "send", to "dana@x.com"');
  });
});
