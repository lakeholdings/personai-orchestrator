import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import { grantCredits, updateTask, type TaskRow } from "../src/agent/store.js";
import type { AgentService } from "../src/agent/runner.js";
import { normalizePhone } from "../src/sms/sendblue.js";

const SECRET = "sendblue-webhook-secret-0123456789";
const PHONE = "+15551230001";

/** Records texts instead of sending them. */
const sent: { to: string; text: string }[] = [];
const sender = { send: async (to: string, text: string) => void sent.push({ to, text }) };
const started: TaskRow[] = [];

let h: Harness;
let token: string;
let pcs: FakePc[] = [];

/** A hosted agent that finishes every task at once with a fixed summary. */
const fakeAgent = (ctx: { db: Harness["db"] }) =>
  ({
    router: { prepare: async () => {}, ready: true },
    start: async (task: TaskRow) => {
      started.push(task);
      await updateTask(ctx.db, task.id, { status: "done", summary: "Calculator is open.", finished: true });
    },
    cancel: () => false,
    isRunning: () => false,
  }) as unknown as AgentService;

const hook = (body: unknown, secret = SECRET) =>
  fetch(`${h.base}/v1/sms/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-webhook-secret": secret }, body: JSON.stringify(body) });
const lastText = () => sent[sent.length - 1]?.text ?? "";
let n = 0;
const text = async (content: string, from = PHONE) => {
  const before = sent.length;
  expect((await hook({ message_handle: `m${n++}`, from_number: from, content, is_outbound: false })).status).toBe(200);
  return before;
};

beforeAll(async () => {
  h = await startHarness({
    env: { SENDBLUE_API_KEY_ID: "k", SENDBLUE_API_SECRET_KEY: "s", SENDBLUE_FROM_NUMBER: "+15550000000", SENDBLUE_WEBHOOK_SECRET: SECRET },
    smsSender: sender,
    agent: (ctx) => fakeAgent(ctx),
  });
  token = await seedAccount(h, "acct_sms", 3);
  await grantCredits(h.db, "acct_sms", 500, "grant", "welcome");
  for (const name of ["Office PC", "Home PC"]) {
    const { deviceToken } = await linkComputer(h, token, name);
    pcs.push(await new FakePc(h.wsBase, deviceToken).connect());
  }
});
afterAll(async () => {
  for (const p of pcs) p.close?.();
  await h.close();
});

describe("SMS requests via Sendblue", () => {
  it("normalizes phone numbers", () => {
    expect(normalizePhone("(555) 123-0001")).toBe(PHONE);
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("12")).toBeNull();
  });

  it("refuses webhook calls without the secret", async () => {
    expect((await hook({ from_number: PHONE, content: "hi" }, "wrong-secret-wrong-secret")).status).toBe(401);
  });

  it("starts nothing for a number nobody confirmed, and says nothing back", async () => {
    const before = await text("open Calculator");
    await new Promise((r) => setTimeout(r, 200));
    expect(sent.length).toBe(before);
    expect(started.length).toBe(0);
  });

  it("confirms a phone with a texted code", async () => {
    const add = await json(h, "POST", "/v1/sms/phones", { phone: "555-123-0001" }, token);
    expect(add.status).toBe(202);
    const code = /code is (\d{6})/.exec(lastText())![1]!;
    expect((await json(h, "POST", "/v1/sms/phones/confirm", { phone: PHONE, code: "000000" === code ? "111111" : "000000" }, token)).status).toBe(400);
    expect((await json(h, "POST", "/v1/sms/phones/confirm", { phone: PHONE, code }, token)).status).toBe(200);
    const list = await json(h, "GET", "/v1/sms", undefined, token);
    expect(list.body.phones).toEqual([{ phone: PHONE, verified: true, device_id: null }]);
    // Another account can't take a confirmed number.
    const other = await seedAccount(h, "acct_sms_other", 1);
    expect((await json(h, "POST", "/v1/sms/phones", { phone: PHONE }, other)).status).toBe(409);
  });

  it("asks which PC when there are several, then runs the request there and texts the result", async () => {
    let before = await text("open Calculator");
    await waitFor(() => sent.length > before);
    expect(lastText()).toContain("Which computer?");
    expect(lastText()).toContain("1. Office PC, 2. Home PC");
    expect(started.length).toBe(0);
    before = await text("2");
    await waitFor(() => sent.length >= before + 2);
    expect(started).toHaveLength(1);
    expect(started[0]!.prompt).toBe("open Calculator");
    expect(started[0]!.device_id).toBe((await json(h, "GET", "/v1/devices", undefined, token)).body.devices.find((d: { name: string }) => d.name === "Home PC").id);
    expect(sent[before]!.text).toContain("Running on Home PC");
    expect(sent[before + 1]!.text).toBe("Done on Home PC: Calculator is open.");
  });

  it("sends a named request to that PC, and a retried webhook runs nothing twice", async () => {
    const body = { message_handle: "dup-1", from_number: PHONE, content: "Office PC: open Notepad" };
    const before = sent.length;
    await hook(body);
    await hook(body);
    await waitFor(() => sent.length >= before + 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(started).toHaveLength(2);
    expect(started[1]!.prompt).toBe("open Notepad");
    expect(lastText()).toBe("Done on Office PC: Calculator is open.");
  });

  it("lists computers and answers status", async () => {
    let before = await text("pcs");
    await waitFor(() => sent.length > before);
    expect(lastText()).toContain("2. Home PC (current)");
    before = await text("status");
    await waitFor(() => sent.length > before);
    expect(lastText()).toBe("Nothing is running right now.");
  });
});
