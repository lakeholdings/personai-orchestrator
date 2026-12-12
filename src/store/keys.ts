import type { Db } from "../db/pool.js";
import { KEY_PREFIX, type KeyRecord, type Scope } from "../contracts.js";
import { newId, randomString, sha256Hex } from "../util/crypto.js";

interface KeyRow {
  id: string;
  account_id: string;
  device_id: string;
  name: string;
  prefix: string;
  sha256: string;
  scopes: Scope[];
  allowed_clients: string[];
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

const COLS = "id, account_id, device_id, name, prefix, sha256, scopes, allowed_clients, created_at, expires_at, revoked_at, last_used_at";
const iso = (d: Date | null) => (d ? d.toISOString().replace(/\.\d{3}Z$/, "Z") : null);

export function toRecord(k: KeyRow): KeyRecord {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    sha256: k.sha256,
    scopes: k.scopes,
    created_at: iso(k.created_at)!,
    expires_at: iso(k.expires_at),
    allowed_clients: k.allowed_clients,
    revoked_at: iso(k.revoked_at),
    last_used_at: iso(k.last_used_at),
  };
}

/** Mints a key. The full key is returned only here; only its sha256 is stored. */
export async function createKey(
  db: Db,
  p: { account_id: string; device_id: string; name: string; scopes: Scope[]; expires_at: string | null; allowed_clients: string[] },
): Promise<{ key: string; record: KeyRecord }> {
  const key = `${KEY_PREFIX}${randomString(40)}`;
  const r = await db.query<KeyRow>(
    `insert into api_keys (id, account_id, device_id, name, prefix, sha256, scopes, allowed_clients, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning ${COLS}`,
    [
      newId("key", 12), p.account_id, p.device_id, p.name, key.slice(0, 12), sha256Hex(key),
      p.scopes.length ? p.scopes : ["full"], p.allowed_clients, p.expires_at,
    ],
  );
  return { key, record: toRecord(r.rows[0]!) };
}

export async function keysForDevice(db: Db, deviceId: string): Promise<KeyRecord[]> {
  const r = await db.query<KeyRow>(`select ${COLS} from api_keys where device_id = $1 order by created_at`, [deviceId]);
  return r.rows.map(toRecord);
}

export async function keysForAccount(db: Db, accountId: string): Promise<(KeyRecord & { device_id: string })[]> {
  const r = await db.query<KeyRow>(`select ${COLS} from api_keys where account_id = $1 order by created_at`, [accountId]);
  return r.rows.map((k) => ({ ...toRecord(k), device_id: k.device_id }));
}

/** Revokes a key that belongs to the given account (and device, when given). */
export async function revokeKey(
  db: Db,
  keyId: string,
  owner: { account_id: string; device_id?: string },
): Promise<(KeyRecord & { device_id: string }) | null> {
  const r = await db.query<KeyRow>(
    `update api_keys set revoked_at = coalesce(revoked_at, now())
      where id = $1 and account_id = $2 and ($3::text is null or device_id = $3)
      returning ${COLS}`,
    [keyId, owner.account_id, owner.device_id ?? null],
  );
  const k = r.rows[0];
  return k ? { ...toRecord(k), device_id: k.device_id } : null;
}

export interface KeyAuth {
  key_id: string;
  account_id: string;
  device_id: string;
  sha256: string;
  allowed_clients: string[];
}

export type KeyCheck = { ok: true; key: KeyAuth } | { ok: false; reason: "unknown" | "revoked" | "expired" };

/** Looks a presented `pai_` key up by hash. */
export async function checkKey(db: Db, presented: string): Promise<KeyCheck> {
  if (!presented.startsWith(KEY_PREFIX) || presented.length > 200) return { ok: false, reason: "unknown" };
  const hash = sha256Hex(presented);
  const r = await db.query<KeyRow & { device_live: boolean }>(
    `select k.id, k.account_id, k.device_id, k.sha256, k.allowed_clients, k.expires_at, k.revoked_at,
            (d.unlinked_at is null) as device_live
       from api_keys k join devices d on d.id = k.device_id where k.sha256 = $1`,
    [hash],
  );
  const k = r.rows[0];
  if (!k || !k.device_live) return { ok: false, reason: k ? "revoked" : "unknown" };
  if (k.revoked_at) return { ok: false, reason: "revoked" };
  if (k.expires_at && k.expires_at.getTime() <= Date.now()) return { ok: false, reason: "expired" };
  return {
    ok: true,
    key: { key_id: k.id, account_id: k.account_id, device_id: k.device_id, sha256: hash, allowed_clients: k.allowed_clients },
  };
}

/** Marks a key used. Returns true the first time this client name + IP is seen for the key. */
export async function noteKeyUse(db: Db, keyId: string, clientName: string, ip: string): Promise<boolean> {
  await db.query("update api_keys set last_used_at = now() where id = $1", [keyId]);
  const r = await db.query(
    "insert into key_clients (key_id, client_name, ip) values ($1,$2,$3) on conflict do nothing",
    [keyId, clientName.slice(0, 100), ip.slice(0, 64)],
  );
  return (r.rowCount ?? 0) > 0;
}
