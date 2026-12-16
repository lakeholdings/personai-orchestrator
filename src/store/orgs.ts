/**
 * Organizations (enterprise fleets). An organization is a tenant with its own account row (same
 * id), so its computers, keys, tasks, usage and credits are scoped exactly like any account's.
 * People reach it only through an active membership.
 */
import type { Db } from "../db/pool.js";
import { newId, randomString, sha256Hex } from "../util/crypto.js";
import type { OrgRole } from "./userTokens.js";

export interface OrgRow {
  id: string;
  name: string;
  created_by: string;
  settings: Record<string, unknown>;
  created_at: Date;
}

export interface MemberRow {
  account_id: string;
  email: string;
  display_name: string | null;
  role: OrgRole;
  added_at: Date;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().replace(/\.\d{3}Z$/, "Z") : null);

/** Creates an organization with its own account and entitlements, and makes `ownerId` its owner. */
export async function createOrg(
  db: Db,
  p: { id?: string; name: string; owner_id: string; computers_allowed: number },
): Promise<OrgRow> {
  const id = p.id ?? newId("org", 14);
  const client = await db.connect();
  try {
    await client.query("begin");
    const owner = await client.query<{ email: string }>("select email from accounts where id = $1", [p.owner_id]);
    if (!owner.rows[0]) throw new Error("unknown owner");
    await client.query(
      `insert into accounts (id, email, display_name, status) values ($1,$2,$3,'active')
       on conflict (id) do update set display_name = excluded.display_name, updated_at = now()`,
      [id, owner.rows[0].email, p.name],
    );
    await client.query(
      // A fleet runs one task per PC at a time, so tasks at once follows the computer count.
      `insert into entitlements (account_id, plan, status, computers_allowed, concurrent_tasks, source_event_at)
       values ($1, 'enterprise', 'active', $2, greatest(1, least($2, 1000)), to_timestamp(0)) on conflict (account_id) do nothing`,
      [id, p.computers_allowed],
    );
    const r = await client.query<OrgRow>(
      `insert into orgs (id, name, created_by) values ($1,$2,$3)
       on conflict (id) do update set name = excluded.name, deleted_at = null
       returning id, name, created_by, settings, created_at`,
      [id, p.name, p.owner_id],
    );
    await client.query(
      `insert into org_members (org_id, account_id, role, added_by) values ($1,$2,'owner',$2)
       on conflict (org_id, account_id) do update set role = 'owner', removed_at = null`,
      [id, p.owner_id],
    );
    await client.query("commit");
    return r.rows[0]!;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function getOrg(db: Db, id: string): Promise<OrgRow | null> {
  const r = await db.query<OrgRow>(
    "select id, name, created_by, settings, created_at from orgs where id = $1 and deleted_at is null",
    [id],
  );
  return r.rows[0] ?? null;
}

export async function renameOrg(db: Db, id: string, name: string): Promise<void> {
  await db.query("update orgs set name = $2 where id = $1", [id, name]);
  await db.query("update accounts set display_name = $2, updated_at = now() where id = $1", [id, name]);
}

/** The person's role in an organization right now, or null (not a member, removed, or no such org). */
export async function roleIn(db: Db, orgId: string, personId: string): Promise<OrgRole | null> {
  const r = await db.query<{ role: OrgRole }>(
    `select m.role from org_members m join orgs o on o.id = m.org_id
      where m.org_id = $1 and m.account_id = $2 and m.removed_at is null and o.deleted_at is null`,
    [orgId, personId],
  );
  return r.rows[0]?.role ?? null;
}

export async function orgsForPerson(db: Db, personId: string): Promise<(OrgRow & { role: OrgRole })[]> {
  const r = await db.query<OrgRow & { role: OrgRole }>(
    `select o.id, o.name, o.created_by, o.settings, o.created_at, m.role
       from org_members m join orgs o on o.id = m.org_id
      where m.account_id = $1 and m.removed_at is null and o.deleted_at is null order by o.created_at`,
    [personId],
  );
  return r.rows;
}

export async function membersOf(db: Db, orgId: string): Promise<MemberRow[]> {
  const r = await db.query<MemberRow>(
    `select m.account_id, a.email, a.display_name, m.role, m.added_at
       from org_members m join accounts a on a.id = m.account_id
      where m.org_id = $1 and m.removed_at is null order by m.added_at`,
    [orgId],
  );
  return r.rows;
}

export function toWireMember(m: MemberRow) {
  return { account_id: m.account_id, email: m.email, display_name: m.display_name, role: m.role, added_at: iso(m.added_at) };
}

export async function accountByEmail(db: Db, email: string): Promise<{ id: string; email: string } | null> {
  const r = await db.query<{ id: string; email: string }>(
    `select a.id, a.email from accounts a where lower(a.email) = lower($1) and a.status = 'active'
        and not exists (select 1 from orgs o where o.id = a.id)
      order by a.created_at limit 1`,
    [email.trim()],
  );
  return r.rows[0] ?? null;
}

export async function setMember(db: Db, orgId: string, personId: string, role: OrgRole, by: string): Promise<void> {
  await db.query(
    `insert into org_members (org_id, account_id, role, added_by) values ($1,$2,$3,$4)
     on conflict (org_id, account_id) do update set role = excluded.role, removed_at = null,
       added_by = case when org_members.removed_at is null then org_members.added_by else excluded.added_by end,
       added_at = case when org_members.removed_at is null then org_members.added_at else now() end`,
    [orgId, personId, role, by],
  );
}

/** Removes a member and ends every organization token they hold. */
export async function removeMember(db: Db, orgId: string, personId: string): Promise<boolean> {
  const r = await db.query(
    "update org_members set removed_at = now() where org_id = $1 and account_id = $2 and removed_at is null",
    [orgId, personId],
  );
  await db.query(
    "update user_tokens set revoked_at = now() where org_id = $1 and via_account = $2 and revoked_at is null",
    [orgId, personId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function ownerCount(db: Db, orgId: string): Promise<number> {
  const r = await db.query<{ n: string }>(
    "select count(*) as n from org_members where org_id = $1 and role = 'owner' and removed_at is null",
    [orgId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

// ---- Enrollment tokens ------------------------------------------------------------------------

export const ENROLL_PREFIX = "pet_";

export interface EnrollTokenRow {
  id: string;
  org_id: string;
  prefix: string;
  label: string;
  max_uses: number | null;
  uses: number;
  expires_at: Date;
  revoked_at: Date | null;
  created_by: string;
  created_at: Date;
  last_used_at: Date | null;
}

const ET_COLS = "id, org_id, prefix, label, max_uses, uses, expires_at, revoked_at, created_by, created_at, last_used_at";

export function toWireEnrollToken(t: EnrollTokenRow) {
  const expired = new Date(t.expires_at).getTime() <= Date.now();
  const used_up = t.max_uses != null && t.uses >= t.max_uses;
  return {
    id: t.id, prefix: t.prefix, label: t.label, max_uses: t.max_uses, uses: t.uses,
    expires_at: iso(t.expires_at), revoked_at: iso(t.revoked_at), created_at: iso(t.created_at),
    last_used_at: iso(t.last_used_at),
    state: t.revoked_at ? "revoked" : expired ? "expired" : used_up ? "used_up" : "active",
  };
}

/** Mints an enrollment token. The full token is returned only here; only its hash is stored. */
export async function createEnrollToken(
  db: Db,
  p: { org_id: string; label: string; expires_at: Date; max_uses: number | null; created_by: string },
): Promise<{ token: string; record: ReturnType<typeof toWireEnrollToken> }> {
  const token = `${ENROLL_PREFIX}${randomString(40)}`;
  const r = await db.query<EnrollTokenRow>(
    `insert into enrollment_tokens (id, org_id, token_sha256, prefix, label, max_uses, expires_at, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning ${ET_COLS}`,
    [newId("enr", 12), p.org_id, sha256Hex(token), token.slice(0, 10), p.label, p.max_uses, p.expires_at, p.created_by],
  );
  return { token, record: toWireEnrollToken(r.rows[0]!) };
}

export async function enrollTokensFor(db: Db, orgId: string): Promise<EnrollTokenRow[]> {
  const r = await db.query<EnrollTokenRow>(
    `select ${ET_COLS} from enrollment_tokens where org_id = $1 order by created_at desc limit 200`,
    [orgId],
  );
  return r.rows;
}

export async function revokeEnrollToken(db: Db, orgId: string, id: string): Promise<EnrollTokenRow | null> {
  const r = await db.query<EnrollTokenRow>(
    `update enrollment_tokens set revoked_at = coalesce(revoked_at, now()) where id = $1 and org_id = $2 returning ${ET_COLS}`,
    [id, orgId],
  );
  return r.rows[0] ?? null;
}

export type EnrollResult =
  | { ok: true; org_id: string; device_id: string; device_token: string; device_name: string; reused: boolean }
  | { ok: false; reason: "invalid_token" | "expired" | "revoked" | "used_up" | "computer_limit" };

/**
 * A PC joins an organization with an enrollment token (silent install). The token alone decides the
 * organization. A PC that is already in that organization (same machine id) keeps its computer
 * record and gets a fresh device token, so reinstalling never adds a duplicate.
 */
export async function enrollDevice(
  db: Db,
  p: { token: string; machine_id: string | null; device_name: string; os: string; os_version: string; app_version: string },
): Promise<EnrollResult> {
  if (!p.token.startsWith(ENROLL_PREFIX) || p.token.length > 200) return { ok: false, reason: "invalid_token" };
  const client = await db.connect();
  try {
    await client.query("begin");
    const t = (await client.query<EnrollTokenRow & { org_live: boolean }>(
      `select ${ET_COLS.split(", ").map((c) => `e.${c}`).join(", ")}, (o.deleted_at is null) as org_live
         from enrollment_tokens e join orgs o on o.id = e.org_id where e.token_sha256 = $1 for update of e`,
      [sha256Hex(p.token)],
    )).rows[0];
    const fail = async (reason: Extract<EnrollResult, { ok: false }>["reason"]) => {
      await client.query("rollback");
      return { ok: false as const, reason };
    };
    if (!t) return await fail("invalid_token");
    if (t.revoked_at || !t.org_live) return await fail("revoked");
    if (new Date(t.expires_at).getTime() <= Date.now()) return await fail("expired");
    // Serialize enrollments per organization so the computer limit holds under a mass rollout.
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [t.org_id]);
    const token = `pdt_${randomString(48)}`;
    if (p.machine_id) {
      const existing = (await client.query<{ id: string; name: string }>(
        "select id, name from devices where account_id = $1 and machine_id = $2 and unlinked_at is null for update",
        [t.org_id, p.machine_id],
      )).rows[0];
      if (existing) {
        await client.query(
          `update devices set token_sha256 = $2, os = $3, os_version = $4, app_version = $5, enrolled_via = $6 where id = $1`,
          [existing.id, sha256Hex(token), p.os, p.os_version, p.app_version, t.id],
        );
        await client.query("update enrollment_tokens set last_used_at = now() where id = $1", [t.id]);
        await client.query("commit");
        return { ok: true, org_id: t.org_id, device_id: existing.id, device_token: token, device_name: existing.name, reused: true };
      }
    }
    if (t.max_uses != null && t.uses >= t.max_uses) return await fail("used_up");
    const lim = (await client.query<{ allowed: number | null; linked: string }>(
      `select (select computers_allowed from entitlements where account_id = $1) as allowed,
              (select count(*) from devices where account_id = $1 and unlinked_at is null) as linked`,
      [t.org_id],
    )).rows[0];
    if (Number(lim?.linked ?? 0) >= (lim?.allowed ?? 0)) return await fail("computer_limit");
    const deviceId = newId("dev", 12);
    await client.query(
      `insert into devices (id, account_id, name, token_sha256, os, os_version, app_version, machine_id, enrolled_via)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [deviceId, t.org_id, p.device_name, sha256Hex(token), p.os, p.os_version, p.app_version, p.machine_id, t.id],
    );
    await client.query("update enrollment_tokens set uses = uses + 1, last_used_at = now() where id = $1", [t.id]);
    await client.query("commit");
    return { ok: true, org_id: t.org_id, device_id: deviceId, device_token: token, device_name: p.device_name, reused: false };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
