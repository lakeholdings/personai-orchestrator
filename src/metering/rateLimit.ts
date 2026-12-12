/** Token-bucket rate limits, shared through Redis when several copies run. */
import type { Redis } from "ioredis";

export interface RateLimiter {
  /** Takes one token. Returns 0 when allowed, otherwise seconds to wait. */
  take(key: string, perMinute: number): Promise<number>;
}

export class MemoryRateLimiter implements RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  async take(key: string, perMinute: number): Promise<number> {
    const now = Date.now();
    const rate = perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.buckets.set(key, b);
      return 0;
    }
    this.buckets.set(key, b);
    return Math.ceil((1 - b.tokens) / rate / 1000);
  }
}

// KEYS[1] bucket; ARGV: capacity, refill per ms, now ms. Returns ms to wait (0 = allowed).
const LUA = `
local cap = tonumber(ARGV[1]); local rate = tonumber(ARGV[2]); local now = tonumber(ARGV[3])
local v = redis.call('hmget', KEYS[1], 't', 'a')
local tokens = tonumber(v[1]) or cap; local at = tonumber(v[2]) or now
tokens = math.min(cap, tokens + (now - at) * rate)
local wait = 0
if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) / rate) end
redis.call('hset', KEYS[1], 't', tokens, 'a', now)
redis.call('pexpire', KEYS[1], math.ceil(cap / rate) + 1000)
return wait`;

export class RedisRateLimiter implements RateLimiter {
  constructor(private r: Redis) {}
  async take(key: string, perMinute: number): Promise<number> {
    const waitMs = (await this.r.eval(LUA, 1, `pai:rl:${key}`, perMinute, perMinute / 60_000, Date.now())) as number;
    return waitMs > 0 ? Math.ceil(waitMs / 1000) : 0;
  }
}
