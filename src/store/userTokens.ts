import type { Db } from "../db/pool.js";
import { randomString, sha256Hex } from "../util/crypto.js";

export const USER_TOKEN_TTL_S = 15 * 60;
export type UserScope = "owner" | "approve";

export async function mintUserToken(
  db: Db,
  p: { account_id: string; session_id: string; scopes: UserScope[] },
): Promise<{ token: string; expires_at: Date }> {
  const token = `put_${randomString(48)}`;
  const r = await db.query<{ expires_at: Date }>(
    `insert into user_tokens (token_sha256, account_id, session_id, scopes, expires_at)
     values ($1,$2,$3,$4, now() + make_interval(secs => $5)) returning expires_at`,
    [sha256Hex(token), p.account_id, p.session_id, p.scopes, USER_TOKEN_TTL_S],
  );
  return { token, expires_at: r.rows[0]!.expires_at };
}

export interface UserAuth {
  account_id: string;
  session_id: string;
  scopes: UserScope[];
}

export async function checkUserToken(db: Db, token: string): Promise<UserAuth | null> {
  if (!token.startsWith("put_")) return null;
  const r = await db.query<UserAuth>(
    `select t.account_id, t.session_id, t.scopes from user_tokens t join accounts a on a.id = t.account_id
      where t.token_sha256 = $1 and t.revoked_at is null and t.expires_at > now() and a.status = 'active'`,
    [sha256Hex(token)],
  );
  return r.rows[0] ?? null;
}

export async function revokeSession(db: Db, sessionId: string): Promise<number> {
  const r = await db.query("update user_tokens set revoked_at = now() where session_id = $1 and revoked_at is null", [
    sessionId,
  ]);
  return r.rowCount ?? 0;
}
