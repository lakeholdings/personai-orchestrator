import type { Db } from "../db/pool.js";
import type { Account, Subscription, SubscriptionStatus } from "../contracts.js";

export interface AccountRow {
  id: string;
  email: string;
  display_name: string | null;
  status: "active" | "suspended" | "deleted";
  stripe_customer_id: string | null;
}

export async function getAccount(db: Db, id: string): Promise<AccountRow | null> {
  const r = await db.query<AccountRow>(
    "select id, email, display_name, status, stripe_customer_id from accounts where id = $1",
    [id],
  );
  return r.rows[0] ?? null;
}

export function toWireAccount(a: AccountRow): Account {
  return { id: a.id, email: a.email, display_name: a.display_name };
}

export async function upsertAccount(
  db: Db,
  a: { id: string; email: string; display_name: string | null; status: AccountRow["status"]; stripe_customer_id: string | null },
): Promise<void> {
  await db.query(
    `insert into accounts (id, email, display_name, status, stripe_customer_id)
     values ($1,$2,$3,$4,$5)
     on conflict (id) do update set email = excluded.email, display_name = excluded.display_name,
       status = excluded.status, stripe_customer_id = excluded.stripe_customer_id, updated_at = now()`,
    [a.id, a.email, a.display_name, a.status, a.stripe_customer_id],
  );
}

export interface Entitlements {
  plan: string;
  status: SubscriptionStatus;
  current_period_start: string | null;
  current_period_end: string | null;
  grace_ends_at: string | null;
  cancel_at_period_end: boolean;
  computers_allowed: number;
  hosted_ai: Record<string, unknown>;
  byok_allowed: boolean;
  max_file_mb: number;
  source_event_at: string;
  /** Tasks the hosted agent may run at once across the account (free 1, Plus 3). */
  concurrent_tasks?: number;
  /** { enabled, amount_cents, when_below_credits, monthly_cap_cents }, as the website sends it. */
  auto_refill?: Record<string, unknown>;
}

/**
 * The free tier: what an account gets before the website sends entitlements (freemium, 2026-12-14).
 * Set from config at startup (FREE_COMPUTERS, FREE_CONCURRENT_TASKS).
 */
export const FREE_TIER = { computers: 1, tasks: 1 };

/** Tasks the hosted agent may run at once across this account. */
export async function concurrentTasksAllowed(db: Db, accountId: string): Promise<number> {
  const r = await db.query<{ n: number }>(`select concurrent_tasks as n from entitlements where account_id = $1`, [accountId]);
  return r.rows[0]?.n ?? FREE_TIER.tasks;
}

/** Auto-refill settings the website sent, or {} (off). */
export async function autoRefillFor(db: Db, accountId: string): Promise<Record<string, unknown>> {
  const r = await db.query<{ a: Record<string, unknown> }>(`select auto_refill as a from entitlements where account_id = $1`, [accountId]);
  return r.rows[0]?.a ?? {};
}

/** Applies entitlements unless a newer Stripe event was already applied. Returns whether it applied. */
export async function setEntitlements(db: Db, accountId: string, e: Entitlements): Promise<boolean> {
  const r = await db.query(
    `insert into entitlements (account_id, plan, status, current_period_start, current_period_end, grace_ends_at,
        cancel_at_period_end, computers_allowed, hosted_ai, byok_allowed, max_file_mb, source_event_at,
        concurrent_tasks, auto_refill)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     on conflict (account_id) do update set plan = excluded.plan, status = excluded.status,
        current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
        grace_ends_at = excluded.grace_ends_at, cancel_at_period_end = excluded.cancel_at_period_end,
        computers_allowed = excluded.computers_allowed, hosted_ai = excluded.hosted_ai,
        byok_allowed = excluded.byok_allowed, max_file_mb = excluded.max_file_mb,
        source_event_at = excluded.source_event_at, concurrent_tasks = excluded.concurrent_tasks,
        auto_refill = excluded.auto_refill, updated_at = now()
      where entitlements.source_event_at <= excluded.source_event_at`,
    [
      accountId, e.plan, e.status, e.current_period_start, e.current_period_end, e.grace_ends_at,
      e.cancel_at_period_end, e.computers_allowed, JSON.stringify(e.hosted_ai), e.byok_allowed, e.max_file_mb,
      e.source_event_at, e.concurrent_tasks ?? FREE_TIER.tasks, JSON.stringify(e.auto_refill ?? {}),
    ],
  );
  return (r.rowCount ?? 0) > 0;
}

const iso = (d: Date | null) => (d ? d.toISOString().replace(/\.\d{3}Z$/, "Z") : null);

export async function subscriptionFor(db: Db, accountId: string): Promise<Subscription> {
  const r = await db.query<{
    plan: string; status: SubscriptionStatus; current_period_end: Date | null; grace_ends_at: Date | null;
    cancel_at_period_end: boolean; computers_allowed: number;
  }>(
    `select plan, status, current_period_end, grace_ends_at, cancel_at_period_end, computers_allowed
       from entitlements where account_id = $1`,
    [accountId],
  );
  const linked = await countLinkedDevices(db, accountId);
  const e = r.rows[0];
  if (!e) {
    return {
      // Freemium: no entitlements yet means the free tier, which is active (not "no plan").
      status: "active", plan: "free", current_period_end: null, grace_ends_at: null,
      cancel_at_period_end: false, computers_allowed: FREE_TIER.computers, computers_linked: linked,
    };
  }
  return {
    status: e.status,
    plan: e.plan,
    current_period_end: iso(e.current_period_end),
    grace_ends_at: iso(e.grace_ends_at),
    cancel_at_period_end: e.cancel_at_period_end,
    computers_allowed: e.computers_allowed,
    computers_linked: linked,
  };
}

export async function countLinkedDevices(db: Db, accountId: string): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from devices where account_id = $1 and unlinked_at is null",
    [accountId],
  );
  return Number(r.rows[0]?.n ?? 0);
}
