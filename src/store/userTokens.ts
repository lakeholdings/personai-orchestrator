import type { Db } from "../db/pool.js";
import { randomString, sha256Hex } from "../util/crypto.js";

export const USER_TOKEN_TTL_S = 15 * 60;
/** owner = full control of the account; approve = may answer approvals; use = may use the computers. */
export type UserScope = "owner" | "approve" | "use";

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
  /** The account the token acts for: the person's own, or an organization's. */
  account_id: string;
  session_id: string;
  scopes: UserScope[];
  /** The person behind the token (same as account_id unless it acts for an organization). */
  person_id: string;
  /** Set when the token acts for an organization, with the person's role there right now. */
  org_id: string | null;
  org_role: OrgRole | null;
}

export type OrgRole = "owner" | "admin" | "member";

/** What a role may do with the organization's computers. Members use them; only owners and admins approve. */
export function scopesForRole(role: OrgRole): UserScope[] {
  return role === "member" ? ["use"] : ["owner", "approve"];
}

export async function checkUserToken(db: Db, token: string): Promise<UserAuth | null> {
  if (!token.startsWith("put_")) return null;
  // An organization token is good only while the person is still an active member of a live
  // organization: removing them ends their access at once. Its scopes follow their current role.
  const r = await db.query<{ account_id: string; session_id: string; scopes: UserScope[]; via_account: string | null; org_id: string | null; role: OrgRole | null }>(
    `select t.account_id, t.session_id, t.scopes, t.via_account, t.org_id, m.role
       from user_tokens t join accounts a on a.id = t.account_id
       left join org_members m on t.org_id is not null and m.org_id = t.org_id and m.account_id = t.via_account
            and m.removed_at is null
       left join orgs o on o.id = m.org_id and o.deleted_at is null
       left join accounts p on p.id = t.via_account
      where t.token_sha256 = $1 and t.revoked_at is null and t.expires_at > now() and a.status = 'active'
        and (t.org_id is null or (m.role is not null and o.id is not null and p.status = 'active'))`,
    [sha256Hex(token)],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (row.org_id) {
    return {
      account_id: row.account_id, session_id: row.session_id, scopes: scopesForRole(row.role!),
      person_id: row.via_account!, org_id: row.org_id, org_role: row.role,
    };
  }
  return { account_id: row.account_id, session_id: row.session_id, scopes: row.scopes, person_id: row.account_id, org_id: null, org_role: null };
}

/** A token that acts for an organization on behalf of one of its members. */
export async function mintOrgToken(
  db: Db,
  p: { org_id: string; person_id: string; session_id: string },
): Promise<{ token: string; expires_at: Date }> {
  const token = `put_${randomString(48)}`;
  const r = await db.query<{ expires_at: Date }>(
    `insert into user_tokens (token_sha256, account_id, session_id, scopes, expires_at, via_account, org_id)
     values ($1,$2,$3,$4, now() + make_interval(secs => $5), $6, $2) returning expires_at`,
    [sha256Hex(token), p.org_id, p.session_id, [], USER_TOKEN_TTL_S, p.person_id],
  );
  return { token, expires_at: r.rows[0]!.expires_at };
}

export async function revokeSession(db: Db, sessionId: string): Promise<number> {
  const r = await db.query("update user_tokens set revoked_at = now() where session_id = $1 and revoked_at is null", [
    sessionId,
  ]);
  return r.rowCount ?? 0;
}
