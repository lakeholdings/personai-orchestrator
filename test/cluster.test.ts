import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisBus } from "../src/relay/bus.js";
import { RedisRateLimiter } from "../src/metering/rateLimit.js";
import { FakePc, REDIS_URL, freshDb, json, linkComputer, mcp, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import type { Db } from "../src/db/pool.js";

/** Two orchestrator copies sharing Postgres and Redis, as in production behind a load balancer. */
let db: Db;
let a: Harness;
let b: Harness;
let busA: RedisBus;
let busB: RedisBus;

beforeAll(async () => {
  const r = new Redis(REDIS_URL);
  await r.flushdb();
  r.disconnect();
  db = await freshDb();
  busA = RedisBus.connect(REDIS_URL);
  busB = RedisBus.connect(REDIS_URL);
  a = await startHarness({ db, bus: busA, instance: "copy_a", limiter: new RedisRateLimiter(new Redis(REDIS_URL)) });
  b = await startHarness({ db, bus: busB, instance: "copy_b", limiter: new RedisRateLimiter(new Redis(REDIS_URL)) });
});
afterAll(async () => {
  await a.close();
  await b.close();
  await busA.close();
  await busB.close();
  await db.end();
});

describe("two copies", () => {
  it("routes an AI request that lands on B to a computer connected to A", async () => {
    const user = await seedAccount(a, "acct_cluster", 3);
    const { deviceToken } = await linkComputer(a, user);
    const pc = await new FakePc(a.wsBase, deviceToken).connect();
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { from: "pc", method: msg.method } });
    const k = await json(b, "POST", "/v1/device/keys", { name: "k" }, deviceToken);
    await pc.next("state_changed"); // B told A's computer about the new key

    const init = await mcp(b, k.body.key, { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "Claude" } } });
    expect(init.body.result).toEqual({ from: "pc", method: "initialize" });
    // Next request for the same session lands on A.
    const call = await mcp(a, k.body.key, { jsonrpc: "2.0", id: 2, method: "tools/list" }, init.session!, "application/json");
    expect(call.body.result.method).toBe("tools/list");

    // The computer moves to B: A's socket is kicked, traffic follows.
    const pc2 = await new FakePc(b.wsBase, deviceToken).connect();
    pc2.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { from: "pc2" } });
    await waitFor(() => pc.ws.readyState === pc.ws.CLOSED);
    const moved = await mcp(a, k.body.key, { jsonrpc: "2.0", id: 3, method: "tools/list" }, init.session!, "application/json");
    expect(moved.body.result).toEqual({ from: "pc2" });

    // A session closed on one copy fails waiters on the other.
    pc2.answer = (sid) => {
      setTimeout(() => pc2.send({ type: "mcp_close", session_id: sid, reason: "paused" }), 50);
      return null;
    };
    const closed = await mcp(a, k.body.key, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "x" } }, init.session!, "application/json");
    expect(closed.body.error.code).toBe(-32001);
    await pc2.close();
  });
});
