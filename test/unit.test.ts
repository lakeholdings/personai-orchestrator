import { describe, expect, it } from "vitest";
import { signHeaders, verify, splitSecrets } from "../src/util/signing.js";
import { randomString, userCode } from "../src/util/crypto.js";
import { MemoryRateLimiter } from "../src/metering/rateLimit.js";

describe("internal API signing", () => {
  const body = '{"a":1}';
  it("accepts a correct signature", () => {
    const h = signHeaders("s1", "PUT", "/internal/v1/accounts/x", body);
    expect(verify(["s1"], { timestamp: h["X-PAI-Timestamp"], signature: h["X-PAI-Signature"] }, "PUT", "/internal/v1/accounts/x", body)).toBe("ok");
  });
  it("accepts either secret during a rotation", () => {
    const h = signHeaders("new", "PUT", "/p", body);
    expect(verify(["old", "new"], { timestamp: h["X-PAI-Timestamp"], signature: h["X-PAI-Signature"] }, "PUT", "/p", body)).toBe("ok");
  });
  it("rejects a changed body, path, method or secret", () => {
    const h = signHeaders("s1", "PUT", "/p", body);
    const hh = { timestamp: h["X-PAI-Timestamp"], signature: h["X-PAI-Signature"] };
    expect(verify(["s1"], hh, "PUT", "/p", '{"a":2}')).toBe("bad_signature");
    expect(verify(["s1"], hh, "PUT", "/q", body)).toBe("bad_signature");
    expect(verify(["s1"], hh, "POST", "/p", body)).toBe("bad_signature");
    expect(verify(["s2"], hh, "PUT", "/p", body)).toBe("bad_signature");
  });
  it("rejects old or missing timestamps", () => {
    const h = signHeaders("s1", "PUT", "/p", body, Date.now() - 10 * 60_000);
    expect(verify(["s1"], { timestamp: h["X-PAI-Timestamp"], signature: h["X-PAI-Signature"] }, "PUT", "/p", body)).toBe("stale");
    expect(verify(["s1"], {}, "PUT", "/p", body)).toBe("missing");
  });
  it("splits rotation secrets", () => {
    expect(splitSecrets(" a , b ,")).toEqual(["a", "b"]);
  });
});

describe("random values", () => {
  it("makes strings of the right length and alphabet", () => {
    const s = randomString(40);
    expect(s).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(userCode()).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  });
});

describe("rate limiter", () => {
  it("allows a burst then asks to wait", async () => {
    const l = new MemoryRateLimiter();
    for (let i = 0; i < 5; i++) expect(await l.take("k", 5)).toBe(0);
    expect(await l.take("k", 5)).toBeGreaterThan(0);
    expect(await l.take("other", 5)).toBe(0);
  });
});
