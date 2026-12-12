import type { Db } from "../db/pool.js";
import type { ServerNotification } from "../contracts.js";

/** Notifications shown on a computer: sent to everyone, to its account, or to it alone. */
export async function notificationsFor(db: Db, accountId: string, deviceId: string): Promise<ServerNotification[]> {
  const r = await db.query<{ body: ServerNotification }>(
    `select body from notifications
      where (account_id is null or account_id = $1) and (device_id is null or device_id = $2)
        and (expires_at is null or expires_at > now())
      order by created_at desc limit 50`,
    [accountId, deviceId],
  );
  return r.rows.map((x) => x.body);
}

export async function addNotification(
  db: Db,
  n: ServerNotification,
  target: { account_id?: string | null; device_id?: string | null },
): Promise<void> {
  await db.query(
    `insert into notifications (id, account_id, device_id, body, expires_at) values ($1,$2,$3,$4,$5)
     on conflict (id) do nothing`,
    [n.id, target.account_id ?? null, target.device_id ?? null, JSON.stringify(n), n.expires_at ?? null],
  );
}
