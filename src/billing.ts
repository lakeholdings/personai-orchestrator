/**
 * Freemium credits (decided 2026-12-14; figures still proposals): credits the website posts,
 * the credits_low event that drives auto-refill, and how many hosted tasks may run at once.
 * 1 credit = 1 US cent at customer prices. The website (Replit) owns Stripe; we own the ledger.
 */
import type { Ctx } from "./context.js";
import type { Db } from "./db/pool.js";
import { creditBalance } from "./agent/store.js";
import { autoRefillFor, concurrentTasksAllowed } from "./store/accounts.js";
import { newId, sha256Hex } from "./util/crypto.js";
import { randomInt } from "node:crypto";
import { normalizePhone } from "./sms/sendblue.js";

export const CREDIT_REASONS = ["purchase", "auto_topup", "refund", "goodwill", "welcome", "monthly"] as const;
export type CreditReason = (typeof CREDIT_REASONS)[number];

/**
 * Posts credits the website sold or granted. `credit_id` (a Stripe session/payment id, or
 * welcome_<account>, monthly_<account>_<yyyymm>) counts once: sending it again adds nothing.
 */
export async function postCredits(
  db: Db,
  p: { account_id: string; credit_id: string; credits: number; reason: CreditReason; at?: string | null },
): Promise<{ applied: boolean; balance: number }> {
  const r = await db.query(
    `insert into credit_ledger (account_id, credits, kind, ref, created_at)
     values ($1, $2, $3, $4, coalesce($5::timestamptz, now()))
     on conflict do nothing`,
    [p.account_id, p.credits, p.reason, p.credit_id, p.at ?? null],
  );
  // A new month's free grant closes out the month before (leftover free credits don't roll over).
  if (p.reason === "monthly" && (r.rowCount ?? 0) > 0) await expireMonthlyCredits(db, p.account_id, prevMonth(monthOf(p.at ? new Date(p.at) : new Date())));
  const balance = await creditBalance(db, p.account_id);
  if (p.credits > 0 && (r.rowCount ?? 0) > 0) await db.query(`delete from credit_alerts where account_id = $1`, [p.account_id]);
  return { applied: (r.rowCount ?? 0) > 0, balance };
}

/**
 * After a charge: when the balance has dropped under the line, tell the website once
 * (credits_low) so it can auto-refill or email. Sent again only after credits are added.
 */
export async function checkCreditsLow(ctx: Ctx, accountId: string): Promise<boolean> {
  const refill = await autoRefillFor(ctx.db, accountId);
  const below = Number(refill.when_below_credits ?? ctx.config.CREDITS_LOW_BELOW);
  const balance = await creditBalance(ctx.db, accountId);
  if (!(balance < below)) return false;
  const r = await ctx.db.query(
    `insert into credit_alerts (account_id, low_sent_at) values ($1, now())
     on conflict (account_id) do update set low_sent_at = now() where credit_alerts.low_sent_at is null`,
    [accountId],
  );
  if (!r.rowCount) return false;
  const at = new Date().toISOString();
  await ctx.replit
    .sendEvents([{
      id: newId("evt"), type: "credits_low", account_id: accountId, at,
      data: {
        balance_cents: Math.floor(balance * 100) / 100,
        auto_refill: refill.enabled === true,
        topup_cents: Number(refill.amount_cents ?? 1000),
        when_below_credits: below,
      },
    }])
    .catch(async (e: Error) => {
      // Not delivered: let the next charge try again.
      await ctx.db.query(`delete from credit_alerts where account_id = $1`, [accountId]).catch(() => {});
      ctx.log.warn({ account: accountId, err: e.message }, "credits_low event not delivered");
    });
  return true;
}

/** Why a new hosted task can't start on this computer now, or null when it can. */
export async function taskSlotProblem(db: Db, accountId: string, deviceId: string): Promise<string | null> {
  const busy = await db.query(
    `select 1 from agent_tasks where device_id = $1 and status in ('queued','running','waiting_for_you') limit 1`, [deviceId],
  );
  if (busy.rows.length) return "That computer is already running a task. Wait for it or cancel it.";
  const allowed = await concurrentTasksAllowed(db, accountId);
  const r = await db.query<{ n: string }>(
    `select count(*) as n from agent_tasks where account_id = $1 and status in ('queued','running','waiting_for_you')`, [accountId],
  );
  if (Number(r.rows[0]?.n ?? 0) >= allowed) {
    return allowed === 1
      ? "Your plan runs one task at a time. Wait for the running task or cancel it. Any credit purchase allows 3 at once."
      : `Your plan runs ${allowed} tasks at a time. Wait for one to finish or cancel it.`;
  }
  return null;
}

const monthOf = (d = new Date()) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const monthStart = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(4)) - 1, 1));
const prevMonth = (m: string) => monthOf(new Date(monthStart(m).getTime() - 86400_000));

/**
 * MCP billing: an outside AI's tool calls are free up to MCP_FREE_ACTIONS_PER_MONTH a month per
 * account; after that each started group of 10 costs MCP_CREDITS_PER_10_ACTIONS. The person's own
 * AI pays its model provider; this is only for the computer actions. Refused (nothing runs) when a
 * new group can't be paid for.
 */
export async function chargeMcpAction(ctx: Ctx, accountId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const per = ctx.config.MCP_CREDITS_PER_10_ACTIONS;
  const free = ctx.config.MCP_FREE_ACTIONS_PER_MONTH;
  const month = monthOf();
  const r = await ctx.db.query<{ n: number }>(
    `insert into mcp_action_counts (account_id, month, n) values ($1, $2, 1)
     on conflict (account_id, month) do update set n = mcp_action_counts.n + 1 returning n`,
    [accountId, month],
  );
  const n = r.rows[0]!.n;
  if (per <= 0 || n <= free) return { ok: true };
  const billable = n - free;
  if ((billable - 1) % 10 !== 0) return { ok: true };
  const group = Math.ceil(billable / 10);
  if ((await creditBalance(ctx.db, accountId)) < per) {
    await ctx.db.query(`update mcp_action_counts set n = n - 1 where account_id = $1 and month = $2`, [accountId, month]);
    return {
      ok: false,
      message: `Out of credits. This account has used its ${free.toLocaleString("en-US")} free AI actions this month; more cost ${per} credit${per === 1 ? "" : "s"} per 10. Add credits at person.ai to keep going.`,
    };
  }
  await ctx.db.query(
    `insert into credit_ledger (account_id, credits, kind, ref) values ($1, $2, 'mcp_use', $3) on conflict do nothing`,
    [accountId, -per, `mcp:${month}:${group}`],
  );
  void checkCreditsLow(ctx, accountId).catch(() => {});
  return { ok: true };
}

/**
 * Monthly free credits don't roll over and are spent first: when a month ends, what's left of that
 * month's free grant (grant minus that month's use, never below 0) is taken back once.
 */
export async function expireMonthlyCredits(db: Db, accountId: string, month: string): Promise<number> {
  if (month >= monthOf()) return 0;
  const from = monthStart(month);
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  const r = await db.query<{ granted: string | null; used: string | null }>(
    `select sum(credits) filter (where kind = 'monthly') as granted,
            -sum(credits) filter (where kind in ('model_use', 'mcp_use')) as used
       from credit_ledger where account_id = $1 and created_at >= $2 and created_at < $3`,
    [accountId, from, to],
  );
  const granted = Number(r.rows[0]?.granted ?? 0);
  const left = Math.min(granted, Math.max(0, granted - Number(r.rows[0]?.used ?? 0)));
  if (left <= 0) return 0;
  const ins = await db.query(
    `insert into credit_ledger (account_id, credits, kind, ref) values ($1, $2, 'expire', $3) on conflict do nothing`,
    [accountId, -left, `expire_monthly_${month}`],
  );
  return ins.rowCount ? left : 0;
}

/** Expires last month's leftover free credits for every account that had some (hourly, any server copy). */
export async function expireAllMonthly(db: Db): Promise<number> {
  const last = prevMonth(monthOf());
  const from = monthStart(last);
  const rows = await db.query<{ account_id: string }>(
    `select distinct account_id from credit_ledger l where kind = 'monthly' and created_at >= $1 and created_at < $2
        and not exists (select 1 from credit_ledger e where e.account_id = l.account_id and e.kind = 'expire' and e.ref = $3)`,
    [from, monthStart(monthOf()), `expire_monthly_${last}`],
  );
  let n = 0;
  for (const { account_id } of rows.rows) if (await expireMonthlyCredits(db, account_id, last)) n++;
  return n;
}

export { monthOf, prevMonth };

// ---- phone verification for the welcome bonus (the website asks; we text the code)

export type PhoneStart =
  | { ok: true; phone: string; test_code?: string }
  | { ok: false; status: number; error: string; message: string };

/** Texts a 6-digit code (10 minutes). Test servers without Sendblue return the code instead. */
export async function startPhoneVerification(
  ctx: Ctx, accountId: string, rawPhone: string, sender: { send(to: string, text: string): Promise<void> } | null,
): Promise<PhoneStart> {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { ok: false, status: 400, error: "bad_phone", message: "That doesn't look like a mobile number." };
  const recent = await ctx.db.query<{ n: string }>(
    `select count(*) as n from phone_verifications where account_id = $1 and created_at > now() - interval '1 hour'`, [accountId],
  );
  if (Number(recent.rows[0]?.n ?? 0) >= 5) return { ok: false, status: 429, error: "too_many", message: "Too many codes. Try again in an hour." };
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await ctx.db.query(
    `insert into phone_verifications (phone, account_id, code_sha256, expires_at, attempts, created_at)
     values ($1, $2, $3, now() + interval '10 minutes', 0, now())
     on conflict (phone, account_id) do update set code_sha256 = excluded.code_sha256, expires_at = excluded.expires_at,
        attempts = 0, created_at = now()`,
    [phone, accountId, sha256Hex(`${phone}:${code}`)],
  );
  const configured = !!(ctx.config.SENDBLUE_API_KEY_ID && ctx.config.SENDBLUE_API_SECRET_KEY && ctx.config.SENDBLUE_FROM_NUMBER);
  if (sender && configured) {
    try {
      await sender.send(phone, `Your person.ai code is ${code}. It expires in 10 minutes.`);
    } catch (e) {
      ctx.log.warn({ err: (e as Error).message }, "phone code not sent");
      return { ok: false, status: 502, error: "sms_failed", message: "We couldn't text that number. Check it and try again." };
    }
    return { ok: true, phone };
  }
  if (ctx.config.TEST_MODE || ctx.config.NODE_ENV === "test") return { ok: true, phone, test_code: code };
  return { ok: false, status: 503, error: "sms_not_configured", message: "Texting isn't set up on this server." };
}

export type PhoneCheck =
  | { ok: true; phone: string; welcome_granted: boolean; balance: number }
  | { ok: false; status: number; error: string; message: string };

/**
 * Checks the code. On success the number is verified for this account, may text the account's
 * PCs (SMS requests), and the account gets the welcome bonus once per phone number, ever.
 */
export async function checkPhoneVerification(ctx: Ctx, accountId: string, rawPhone: string, code: string): Promise<PhoneCheck> {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { ok: false, status: 400, error: "bad_phone", message: "That doesn't look like a mobile number." };
  const r = await ctx.db.query<{ code_sha256: string | null; expires_at: Date | null; attempts: number; verified_at: Date | null }>(
    `update phone_verifications set attempts = attempts + 1 where phone = $1 and account_id = $2
     returning code_sha256, expires_at, attempts, verified_at`,
    [phone, accountId],
  );
  const v = r.rows[0];
  const wrong = { ok: false as const, status: 400, error: "bad_code", message: "That code isn't right or has expired. Ask for a new one." };
  if (!v) return wrong;
  if (!v.verified_at) {
    if (!v.code_sha256 || !v.expires_at || v.expires_at.getTime() < Date.now() || v.attempts > 5) return wrong;
    if (v.code_sha256 !== sha256Hex(`${phone}:${code.trim()}`)) return wrong;
    await ctx.db.query(
      `update phone_verifications set verified_at = now(), code_sha256 = null where phone = $1 and account_id = $2`, [phone, accountId],
    );
    // The same number may text this account's PCs, unless another account already holds it.
    await ctx.db.query(
      `insert into sms_senders (phone, account_id, verified_at) values ($1, $2, now()) on conflict (phone) do nothing`, [phone, accountId],
    ).catch(() => {});
  }
  let granted = false;
  if (ctx.config.WELCOME_CREDITS > 0) {
    const w = await ctx.db.query(
      `insert into welcome_grants (phone_sha256, account_id) values ($1, $2) on conflict do nothing`, [sha256Hex(phone), accountId],
    );
    if (w.rowCount) {
      await postCredits(ctx.db, { account_id: accountId, credit_id: `welcome_${accountId}`, credits: ctx.config.WELCOME_CREDITS, reason: "welcome" });
      granted = true;
    }
  }
  return { ok: true, phone, welcome_granted: granted, balance: await creditBalance(ctx.db, accountId) };
}
