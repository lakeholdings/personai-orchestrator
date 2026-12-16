/**
 * Freemium credits (decided 2026-12-14; figures still proposals): credits the website posts,
 * the credits_low event that drives auto-refill, and how many hosted tasks may run at once.
 * 1 credit = 1 US cent at customer prices. The website (Replit) owns Stripe; we own the ledger.
 */
import type { Ctx } from "./context.js";
import type { Db } from "./db/pool.js";
import { creditBalance } from "./agent/store.js";
import { autoRefillFor, concurrentTasksAllowed } from "./store/accounts.js";
import { newId } from "./util/crypto.js";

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
