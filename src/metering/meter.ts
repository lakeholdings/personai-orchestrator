/**
 * The usage ledger writer. Events are buffered and written in batches so metering never
 * slows a request down. On shutdown the buffer is flushed.
 */
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../db/pool.js";

export interface UsageEvent {
  account_id: string;
  device_id?: string | null;
  key_id?: string | null;
  kind: "mcp_session" | "mcp_request" | "tool_call";
  tool?: string | null;
  outcome?: "ok" | "error" | "refused" | "timeout" | "offline" | "closed" | null;
  bytes_in?: number;
  bytes_out?: number;
  duration_ms?: number | null;
  client?: string | null;
  /** Refusal code or error for a failed call (no screen contents). */
  reason?: string | null;
  /** MCP session kind: existing | implicit | new | restored. */
  session?: string | null;
  at?: Date;
}

const COLS = ["at", "account_id", "device_id", "key_id", "kind", "tool", "outcome", "bytes_in", "bytes_out", "duration_ms", "client", "reason", "session"];

export class Meter {
  private buf: UsageEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private db: Db, private log: FastifyBaseLogger, private maxBatch = 500, private everyMs = 1000) {}

  start(): void {
    this.timer = setInterval(() => void this.flush(), this.everyMs);
    this.timer.unref();
  }

  record(e: UsageEvent): void {
    this.buf.push({ ...e, at: e.at ?? new Date() });
    if (this.buf.length >= this.maxBatch) void this.flush();
  }

  /** Writes everything buffered so far. Safe to call concurrently. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      while (this.buf.length) {
        const batch = this.buf.splice(0, this.maxBatch);
        const values: unknown[] = [];
        const rows = batch.map((e, i) => {
          values.push(
            e.at, e.account_id, e.device_id ?? null, e.key_id ?? null, e.kind, e.tool ?? null, e.outcome ?? null,
            e.bytes_in ?? 0, e.bytes_out ?? 0, e.duration_ms ?? null, e.client ?? null, e.reason ?? null, e.session ?? null,
          );
          const b = i * COLS.length;
          return `(${COLS.map((_, j) => `$${b + j + 1}`).join(",")})`;
        });
        try {
          await this.db.query(`insert into usage_events (${COLS.join(",")}) values ${rows.join(",")}`, values);
        } catch (err) {
          // Put the batch back and stop; the next tick retries. Usage is never dropped silently.
          this.buf.unshift(...batch);
          this.log.error({ err, pending: this.buf.length }, "usage ledger write failed");
          return;
        }
      }
    });
    return this.flushing;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }
}
