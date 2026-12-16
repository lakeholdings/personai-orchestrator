import type { Db } from "../db/pool.js";
import { newId, randomString, sha256Hex, userCode } from "../util/crypto.js";
import { FREE_TIER } from "./accounts.js";

export const LINK_TTL_S = 600;
export const LINK_POLL_INTERVAL_S = 3;

export interface DeviceRow {
  id: string;
  account_id: string;
  name: string;
  os: string;
  os_version: string;
  app_version: string;
  created_at: Date;
  last_seen_at: Date | null;
  last_status: Record<string, unknown> | null;
  last_jobs: { jobs: unknown[] } | null;
  jobs_as_of: Date | null;
}

const DEVICE_COLS =
  "id, account_id, name, os, os_version, app_version, created_at, last_seen_at, last_status, last_jobs, jobs_as_of";

export async function startLink(
  db: Db,
  req: { device_name: string; os: string; os_version: string; app_version: string },
): Promise<{ user_code: string; poll_token: string }> {
  // Retry on the (very unlikely) user-code collision.
  for (let i = 0; i < 5; i++) {
    const poll = randomString(48);
    const code = userCode();
    try {
      await db.query(
        `insert into device_links (poll_token_sha256, user_code, device_name, os, os_version, app_version, expires_at)
         values ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))`,
        [sha256Hex(poll), code, req.device_name, req.os, req.os_version, req.app_version, LINK_TTL_S],
      );
      return { user_code: code, poll_token: poll };
    } catch (e: unknown) {
      if ((e as { code?: string }).code !== "23505") throw e;
    }
  }
  throw new Error("could not allocate a link code");
}

export type PollResult =
  | { status: "pending" | "denied" | "expired" }
  | { status: "linked"; device_id: string; device_token: string; device_name: string; account_id: string };

/** Answers a poll. "linked" is returned once per poll token; after that the link reads as expired. */
export async function pollLink(db: Db, pollToken: string): Promise<PollResult> {
  const client = await db.connect();
  try {
    await client.query("begin");
    const r = await client.query<{
      status: string; account_id: string | null; device_name: string; approved_name: string | null;
      os: string; os_version: string; app_version: string; expired: boolean;
    }>(
      `select status, account_id, device_name, approved_name, os, os_version, app_version, expires_at < now() as expired
         from device_links where poll_token_sha256 = $1 for update`,
      [sha256Hex(pollToken)],
    );
    const link = r.rows[0];
    if (!link || link.status === "delivered") {
      await client.query("commit");
      return { status: "expired" };
    }
    if (link.status === "denied") {
      await client.query("commit");
      return { status: "denied" };
    }
    if (link.status === "pending") {
      await client.query("commit");
      return { status: link.expired ? "expired" : "pending" };
    }
    // approved: create the device now, hand the token over exactly once.
    const deviceId = newId("dev", 12);
    const token = `pdt_${randomString(48)}`;
    const name = link.approved_name ?? link.device_name;
    await client.query(
      `insert into devices (id, account_id, name, token_sha256, os, os_version, app_version)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [deviceId, link.account_id, name, sha256Hex(token), link.os, link.os_version, link.app_version],
    );
    await client.query("update device_links set status = 'delivered' where poll_token_sha256 = $1", [
      sha256Hex(pollToken),
    ]);
    await client.query("commit");
    return { status: "linked", device_id: deviceId, device_token: token, device_name: name, account_id: link.account_id! };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export interface PendingLink {
  user_code: string;
  device_name: string;
  os: string;
  os_version: string;
  app_version: string;
  status: string;
  expires_at: Date;
}

export async function findLinkByCode(db: Db, code: string): Promise<PendingLink | null> {
  const r = await db.query<PendingLink>(
    `select user_code, device_name, os, os_version, app_version, status, expires_at
       from device_links where user_code = $1 and expires_at > now()`,
    [code.trim().toUpperCase()],
  );
  return r.rows[0] ?? null;
}

export type DecideLinkResult = "ok" | "not_found" | "already_decided" | "computer_limit";

/** The signed-in owner approves (or denies) a link code. Enforces the plan's computer limit. */
export async function decideLink(
  db: Db,
  code: string,
  accountId: string,
  decision: "approve" | "deny",
  name?: string,
): Promise<DecideLinkResult> {
  const client = await db.connect();
  try {
    await client.query("begin");
    // Serialize approvals per account so two at once can't both slip under the limit.
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [accountId]);
    const r = await client.query<{ status: string }>(
      "select status from device_links where user_code = $1 and expires_at > now() for update",
      [code.trim().toUpperCase()],
    );
    const link = r.rows[0];
    if (!link) {
      await client.query("rollback");
      return "not_found";
    }
    if (link.status !== "pending") {
      await client.query("rollback");
      return "already_decided";
    }
    if (decision === "approve") {
      const lim = await client.query<{ allowed: number | null; linked: string }>(
        `select (select computers_allowed from entitlements where account_id = $1) as allowed,
                (select count(*) from devices where account_id = $1 and unlinked_at is null) as linked`,
        [accountId],
      );
      const allowed = lim.rows[0]?.allowed ?? FREE_TIER.computers;
      if (Number(lim.rows[0]?.linked ?? 0) >= allowed) {
        await client.query("rollback");
        return "computer_limit";
      }
    }
    await client.query(
      `update device_links set status = $2, account_id = $3, approved_name = $4 where user_code = $1`,
      [code.trim().toUpperCase(), decision === "approve" ? "approved" : "denied", accountId, name ?? null],
    );
    await client.query("commit");
    return "ok";
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function deviceByToken(db: Db, token: string): Promise<DeviceRow | null> {
  const r = await db.query<DeviceRow>(
    `select ${DEVICE_COLS} from devices where token_sha256 = $1 and unlinked_at is null`,
    [sha256Hex(token)],
  );
  return r.rows[0] ?? null;
}

export async function deviceById(db: Db, id: string): Promise<DeviceRow | null> {
  const r = await db.query<DeviceRow>(`select ${DEVICE_COLS} from devices where id = $1 and unlinked_at is null`, [id]);
  return r.rows[0] ?? null;
}

export async function devicesForAccount(db: Db, accountId: string): Promise<DeviceRow[]> {
  const r = await db.query<DeviceRow>(
    `select ${DEVICE_COLS} from devices where account_id = $1 and unlinked_at is null order by created_at`,
    [accountId],
  );
  return r.rows;
}

/** Unlinking also revokes every key of the computer. */
export async function unlinkDevice(db: Db, deviceId: string): Promise<void> {
  await db.query("update devices set unlinked_at = now() where id = $1 and unlinked_at is null", [deviceId]);
  await db.query("update api_keys set revoked_at = now() where device_id = $1 and revoked_at is null", [deviceId]);
}

export async function renameDevice(db: Db, deviceId: string, name: string): Promise<void> {
  await db.query("update devices set name = $2 where id = $1", [deviceId, name]);
}

export async function recordStatus(db: Db, deviceId: string, status: Record<string, unknown>): Promise<void> {
  // The app reports its version in every status, so an automatic update shows up here.
  const v = typeof status.app_version === "string" && status.app_version ? status.app_version.slice(0, 40) : null;
  await db.query(
    "update devices set last_status = $2, last_seen_at = now(), app_version = coalesce($3, app_version) where id = $1",
    [deviceId, status, v],
  );
}

export async function recordJobs(db: Db, deviceId: string, jobs: unknown[]): Promise<void> {
  await db.query("update devices set last_jobs = $2, jobs_as_of = now(), last_seen_at = now() where id = $1", [
    deviceId,
    JSON.stringify({ jobs }),
  ]);
}

export async function touchDevice(db: Db, deviceId: string, appVersion?: string): Promise<void> {
  await db.query(
    "update devices set last_seen_at = now(), app_version = coalesce($2, app_version) where id = $1",
    [deviceId, appVersion ?? null],
  );
}
