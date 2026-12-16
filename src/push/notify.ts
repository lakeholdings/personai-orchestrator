/**
 * Phone notifications (docs/push.md): the person's browsers that turned them on in the phone
 * remote get a push when an approval waits for them, when a task needs them, and when a task
 * they started finishes. Each push is encrypted to the browser (RFC 8291); push services only
 * relay ciphertext.
 */
import type { Ctx } from "../context.js";
import { randomString, sha256Hex } from "../util/crypto.js";
import { allowedEndpoint, sendPush, vapidFromPrivate, type Vapid } from "./webpush.js";

export interface PushMessage {
  title: string;
  body: string;
  /** Page to open on a tap (same site), e.g. /remote#approvals. */
  url: string;
  /** Same tag = replaces the earlier notification instead of stacking. */
  tag?: string;
  urgency?: "low" | "normal" | "high";
  /** Seconds the push service keeps it for a phone that's offline. */
  ttl_s?: number;
}

export interface PushRow {
  id: string;
  account_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
  can_approve: boolean;
  created_at: Date;
  last_ok_at: Date | null;
  failures: number;
}

const MAX_PER_ACCOUNT = 10;
const keys = new WeakMap<object, Vapid | null>();

/** The server's VAPID key: VAPID_PRIVATE_KEY, or on test servers one derived from its secret. */
export function vapid(config: Ctx["config"]): Vapid | null {
  if (keys.has(config)) return keys.get(config)!;
  let v: Vapid | null = null;
  try {
    if (config.VAPID_PRIVATE_KEY) v = vapidFromPrivate(Buffer.from(config.VAPID_PRIVATE_KEY, "base64url"));
    else if (config.TEST_MODE) {
      // Re-hash in the (2^-32) case that a hash isn't a valid P-256 private key.
      for (let i = 0; !v && i < 4; i++) {
        try {
          v = vapidFromPrivate(Buffer.from(sha256Hex(`vapid-test-key|${i}|${config.INTERNAL_SECRET_REPLIT_TO_ORCH}`), "hex"));
        } catch {
          v = null;
        }
      }
    }
  } catch {
    v = null;
  }
  keys.set(config, v);
  return v;
}

const extraHosts = (config: Ctx["config"]) => config.PUSH_EXTRA_HOSTS.split(",").map((h) => h.trim()).filter(Boolean);

export function endpointOk(config: Ctx["config"], endpoint: string): boolean {
  return allowedEndpoint(endpoint, extraHosts(config));
}

export async function addSubscription(
  ctx: Ctx,
  accountId: string,
  s: { endpoint: string; p256dh: string; auth: string; label?: string | null; can_approve: boolean },
): Promise<PushRow> {
  // A browser that subscribes again (or moves to another account) keeps one row.
  const r = await ctx.db.query<PushRow>(
    `insert into push_subscriptions (id, account_id, endpoint, p256dh, auth, label, can_approve)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (endpoint) do update set account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth,
       label = excluded.label, can_approve = excluded.can_approve, failures = 0
     returning *`,
    [`psh_${randomString(16)}`, accountId, s.endpoint, s.p256dh, s.auth, s.label?.slice(0, 80) ?? null, s.can_approve],
  );
  // Keep the newest few per account.
  await ctx.db.query(
    `delete from push_subscriptions where account_id = $1 and id not in (
       select id from push_subscriptions where account_id = $1 order by created_at desc limit $2)`,
    [accountId, MAX_PER_ACCOUNT],
  );
  return r.rows[0]!;
}

export async function removeSubscription(ctx: Ctx, accountId: string, endpoint: string): Promise<number> {
  const r = await ctx.db.query(`delete from push_subscriptions where account_id = $1 and endpoint = $2`, [accountId, endpoint]);
  return r.rowCount ?? 0;
}

export async function subscriptionsFor(ctx: Ctx, accountId: string): Promise<PushRow[]> {
  return (await ctx.db.query<PushRow>(`select * from push_subscriptions where account_id = $1 order by created_at desc`, [accountId])).rows;
}

/**
 * Sends a notification to every browser of the account that turned them on. Never throws:
 * a phone that can't be reached never holds up the work that triggered it.
 */
export async function notifyAccount(
  ctx: Ctx,
  accountId: string,
  m: PushMessage,
  opts: { approversOnly?: boolean } = {},
): Promise<{ sent: number; failed: number }> {
  const v = vapid(ctx.config);
  if (!v) return { sent: 0, failed: 0 };
  let subs: PushRow[];
  try {
    subs = (await subscriptionsFor(ctx, accountId)).filter((s) => !opts.approversOnly || s.can_approve);
  } catch {
    return { sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  const payload = {
    title: m.title.slice(0, 120),
    body: m.body.slice(0, 600),
    url: m.url.startsWith("/") ? m.url : "/remote",
    ...(m.tag ? { tag: m.tag.slice(0, 64) } : {}),
  };
  await Promise.all(
    subs.map(async (s) => {
      if (!endpointOk(ctx.config, s.endpoint)) return;
      try {
        const status = await sendPush(v, s, payload, {
          subject: ctx.config.VAPID_SUBJECT,
          ttlS: m.ttl_s ?? 900,
          urgency: m.urgency ?? "normal",
          ...(m.tag ? { topic: sha256Hex(m.tag).slice(0, 32) } : {}),
        });
        if (status === 404 || status === 410) {
          // The browser unsubscribed or the subscription expired.
          await ctx.db.query(`delete from push_subscriptions where id = $1`, [s.id]);
          failed++;
        } else if (status >= 200 && status < 300) {
          await ctx.db.query(`update push_subscriptions set last_ok_at = now(), failures = 0 where id = $1`, [s.id]);
          sent++;
        } else {
          await ctx.db.query(`update push_subscriptions set failures = failures + 1 where id = $1`, [s.id]);
          ctx.log.warn({ push: s.id, status }, "push refused");
          failed++;
        }
      } catch (e) {
        await ctx.db.query(`update push_subscriptions set failures = failures + 1 where id = $1`, [s.id]).catch(() => {});
        ctx.log.warn({ push: s.id, err: (e as Error).message }, "push failed");
        failed++;
      }
    }),
  );
  // Gone for good after many failures in a row.
  await ctx.db.query(`delete from push_subscriptions where account_id = $1 and failures >= 20`, [accountId]).catch(() => {});
  return { sent, failed };
}
