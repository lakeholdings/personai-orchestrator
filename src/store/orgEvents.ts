/**
 * Organization events: one record in the organization's audit log, and one signed webhook delivery
 * per matching endpoint. Events carry names, ids and outcomes only, never prompts, typed text,
 * commands or pictures.
 *
 * Webhook requests are POSTed as JSON with:
 *   X-PAI-Event-Id:  evt_...   (the same on every retry: receivers drop duplicates by it)
 *   X-PAI-Event-Type: device.enrolled
 *   X-PAI-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" with the endpoint secret>
 * Retries back off over about a day (30 s, 2 min, 10 min, 1 h, 6 h, 24 h), then give up.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Ctx } from "../context.js";
import type { Db } from "../db/pool.js";
import { hmacHex, newId } from "../util/crypto.js";

export const ORG_EVENT_TYPES = [
  "device.enrolled", "device.removed",
  "key.created", "key.revoked",
  "member.added", "member.removed", "member.role_changed",
  "enrollment_token.created", "enrollment_token.revoked",
  "approval.requested", "approval.decided",
  "task.finished",
  "ai_key.set", "ai_key.removed", "ai_key.failed",
  "webhook.test",
] as const;
export type OrgEventType = (typeof ORG_EVENT_TYPES)[number];

const RETRY_S = [30, 120, 600, 3600, 6 * 3600, 24 * 3600];

/** Is this account an organization? (Personal accounts have no audit log or webhooks.) */
async function isOrg(db: Db, accountId: string): Promise<boolean> {
  if (!accountId.startsWith("org_")) return false;
  return ((await db.query("select 1 from orgs where id = $1", [accountId])).rowCount ?? 0) > 0;
}

/**
 * Records an event for an organization and queues its webhooks. Does nothing for personal
 * accounts. Never throws: an audit or webhook problem must not fail the action itself.
 */
export async function orgEvent(
  ctx: Pick<Ctx, "db" | "log">,
  accountId: string,
  type: OrgEventType,
  p: { actor?: string | null; device_id?: string | null; data?: Record<string, unknown> } = {},
): Promise<string | null> {
  try {
    if (!(await isOrg(ctx.db, accountId))) return null;
    const eventId = newId("evt", 20);
    const at = new Date();
    await ctx.db.query(
      "insert into org_audit (org_id, at, event_id, type, actor, device_id, data) values ($1,$2,$3,$4,$5,$6,$7)",
      [accountId, at, eventId, type, p.actor ?? null, p.device_id ?? null, JSON.stringify(p.data ?? {})],
    );
    await queueDeliveries(ctx.db, accountId, { id: eventId, type, at, actor: p.actor ?? null, device_id: p.device_id ?? null, data: p.data ?? {} });
    return eventId;
  } catch (e) {
    ctx.log.warn({ err: e, type }, "org event not recorded");
    return null;
  }
}

async function queueDeliveries(
  db: Db,
  orgId: string,
  e: { id: string; type: string; at: Date; actor: string | null; device_id: string | null; data: Record<string, unknown> },
  onlyWebhook?: string,
): Promise<void> {
  const hooks = await db.query<{ id: string }>(
    `select id from org_webhooks where org_id = $1 and disabled_at is null
        and (cardinality(events) = 0 or $2 = any(events) or $2 = 'webhook.test') and ($3::text is null or id = $3)`,
    [orgId, e.type, onlyWebhook ?? null],
  );
  if (!hooks.rows.length) return;
  const body = JSON.stringify({
    id: e.id, type: e.type, created_at: e.at.toISOString(), org_id: orgId,
    actor: e.actor, device_id: e.device_id, data: e.data,
  });
  for (const h of hooks.rows) {
    await db.query(
      "insert into webhook_deliveries (webhook_id, event_id, type, body) values ($1,$2,$3,$4) on conflict do nothing",
      [h.id, e.id, e.type, body],
    );
  }
}

/** Sends a test event to one endpoint only. */
export async function testWebhook(db: Db, orgId: string, webhookId: string, actor: string): Promise<string> {
  const id = newId("evt", 20);
  await queueDeliveries(db, orgId, { id, type: "webhook.test", at: new Date(), actor, device_id: null, data: { message: "Test event from person.ai" } }, webhookId);
  return id;
}

export function signature(secret: string, body: string, t: number): string {
  return `t=${t},v1=${hmacHex(secret, `${t}.${body}`)}`;
}

/** Only public https addresses (test servers may also use http and private addresses). */
export async function checkWebhookUrl(url: string, testMode: boolean): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "That isn't a web address.";
  }
  if (u.protocol !== "https:" && !(testMode && u.protocol === "http:")) return "Webhook addresses must use https.";
  if (u.username || u.password) return "Leave the user name and password out of the address.";
  if (testMode) return null;
  try {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => privateAddress(a.address))) return "Webhook addresses must be on the public internet.";
  } catch {
    return "That address doesn't resolve.";
  }
  return null;
}

export function privateAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
}

/**
 * Delivers due webhooks. Each copy of the server runs this; rows are claimed with SKIP LOCKED so a
 * delivery is attempted by one copy at a time.
 */
export class WebhookWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private ctx: Pick<Ctx, "db" | "log" | "config">, private everyMs = 5000, private fetchImpl: typeof fetch = fetch) {}

  start() {
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      for (;;) {
        const client = await this.ctx.db.connect();
        let row: { id: string; body: string; event_id: string; type: string; attempts: number; url: string; secret: string } | undefined;
        try {
          await client.query("begin");
          row = (await client.query<{ id: string; body: string; event_id: string; type: string; attempts: number; url: string; secret: string }>(
            `select d.id, d.body, d.event_id, d.type, d.attempts, w.url, w.secret
               from webhook_deliveries d join org_webhooks w on w.id = d.webhook_id
              where d.status = 'pending' and d.next_attempt_at <= now() and w.disabled_at is null
              order by d.next_attempt_at limit 1 for update of d skip locked`,
          )).rows[0];
          if (!row) {
            await client.query("commit");
            break;
          }
          // Push the next attempt out first, so a crash mid-send retries later instead of at once.
          await client.query("update webhook_deliveries set next_attempt_at = now() + interval '5 minutes' where id = $1", [row.id]);
          await client.query("commit");
        } catch (e) {
          await client.query("rollback").catch(() => {});
          throw e;
        } finally {
          client.release();
        }
        await this.send(row);
        sent++;
      }
    } catch (e) {
      this.ctx.log.warn({ err: e }, "webhook worker");
    } finally {
      this.running = false;
    }
    return sent;
  }

  private async send(d: { id: string; body: string; event_id: string; type: string; attempts: number; url: string; secret: string }) {
    const attempt = d.attempts + 1;
    let status: number | null = null;
    let error: string | null = null;
    const blocked = await checkWebhookUrl(d.url, this.ctx.config.TEST_MODE);
    if (blocked) error = blocked;
    else {
      try {
        const t = Math.floor(Date.now() / 1000);
        const res = await this.fetchImpl(d.url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
          headers: {
            "content-type": "application/json",
            "user-agent": "person.ai-webhooks/1",
            "x-pai-event-id": d.event_id,
            "x-pai-event-type": d.type,
            "x-pai-signature": signature(d.secret, d.body, t),
          },
          body: d.body,
        });
        status = res.status;
        await res.arrayBuffer().catch(() => undefined);
      } catch (e) {
        error = (e as Error).name === "TimeoutError" ? "timed out" : "could not connect";
      }
    }
    const ok = status !== null && status >= 200 && status < 300;
    if (ok) {
      await this.ctx.db.query(
        "update webhook_deliveries set status = 'delivered', attempts = $2, last_status = $3, last_error = null, delivered_at = now() where id = $1",
        [d.id, attempt, status],
      );
      return;
    }
    const wait = RETRY_S[attempt - 1];
    await this.ctx.db.query(
      `update webhook_deliveries set attempts = $2, last_status = $3, last_error = $4,
          status = case when $5::int is null then 'failed' else 'pending' end,
          next_attempt_at = case when $5::int is null then next_attempt_at else now() + make_interval(secs => $5::int) end
        where id = $1`,
      [d.id, attempt, status, error ?? `answered ${status}`, wait ?? null],
    );
  }
}
