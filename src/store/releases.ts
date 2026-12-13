/** Desktop app releases and the rollout rules of api-contracts §25. */
import type { Db } from "../db/pool.js";
import { sha256Hex } from "../util/crypto.js";

export interface ReleaseRow {
  version: string;
  installer_url: string;
  sha256: string;
  size: string; // bigint comes back as text
  needs_admin: boolean;
  release_notes_url: string | null;
  min_supported_version: string | null;
  required: boolean;
  rollout_percent: number;
  paused: boolean;
  paused_reason: string | null;
  published: boolean;
  created_at: Date;
  updated_at: Date;
}

export const SEMVER = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/;

export function parseVersion(v: string): [number, number, number] | null {
  const m = SEMVER.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a) ?? [0, 0, 0];
  const y = parseVersion(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

export interface ReleaseInput {
  version: string;
  installer_url: string;
  sha256: string;
  size: number;
  needs_admin: boolean;
  // Settings left undefined keep their current value (or the default for a new release),
  // so re-running a release workflow never undoes a pause, a smaller rollout or a minimum.
  release_notes_url?: string | null;
  min_supported_version?: string | null;
  required?: boolean;
  rollout_percent?: number;
  published?: boolean;
}

/**
 * Adds a release, or updates its settings. The installer of a published release never
 * changes (PCs may be downloading it); announcing the same file again is harmless.
 */
export async function putRelease(
  db: Db,
  r: ReleaseInput,
): Promise<{ row: ReleaseRow; created: boolean } | { conflict: string }> {
  const [major, minor, patch] = parseVersion(r.version)!;
  const existing = await getRelease(db, r.version);
  if (
    existing?.published &&
    (existing.sha256 !== r.sha256 || Number(existing.size) !== r.size || existing.installer_url !== r.installer_url)
  ) {
    return { conflict: "this version is already published with a different installer; release a new version instead" };
  }
  const q = await db.query<ReleaseRow>(
    `insert into app_releases (version, major, minor, patch, installer_url, sha256, size, needs_admin, release_notes_url,
       min_supported_version, required, rollout_percent, published)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::boolean,false),coalesce($12::int,100),coalesce($13::boolean,true))
     on conflict (version) do update set installer_url = excluded.installer_url, sha256 = excluded.sha256, size = excluded.size,
       needs_admin = excluded.needs_admin,
       release_notes_url = case when $14 then excluded.release_notes_url else app_releases.release_notes_url end,
       min_supported_version = case when $15 then excluded.min_supported_version else app_releases.min_supported_version end,
       required = coalesce($11::boolean, app_releases.required),
       rollout_percent = coalesce($12::int, app_releases.rollout_percent),
       published = app_releases.published or coalesce($13::boolean, false),
       updated_at = now()
     returning *`,
    [r.version, major, minor, patch, r.installer_url, r.sha256, r.size, r.needs_admin, r.release_notes_url ?? null,
      r.min_supported_version ?? null, r.required ?? null, r.rollout_percent ?? null, r.published ?? null,
      r.release_notes_url !== undefined, r.min_supported_version !== undefined],
  );
  return { row: q.rows[0]!, created: !existing };
}

export type ReleasePatch = Partial<
  Pick<ReleaseRow, "rollout_percent" | "paused" | "required" | "min_supported_version" | "release_notes_url" | "published">
>;

const PATCHABLE = new Set(["rollout_percent", "paused", "required", "min_supported_version", "release_notes_url", "published"]);

export async function patchRelease(db: Db, version: string, p: ReleasePatch): Promise<ReleaseRow | null> {
  const sets: string[] = [];
  const vals: unknown[] = [version];
  for (const [k, v] of Object.entries(p)) {
    if (v === undefined || !PATCHABLE.has(k)) continue;
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  if (p.paused === false) sets.push("paused_reason = null");
  if (!sets.length) return getRelease(db, version);
  const q = await db.query<ReleaseRow>(
    `update app_releases set ${sets.join(", ")}, updated_at = now() where version = $1 returning *`,
    vals,
  );
  return q.rows[0] ?? null;
}

export async function getRelease(db: Db, version: string): Promise<ReleaseRow | null> {
  const q = await db.query<ReleaseRow>("select * from app_releases where version = $1", [version]);
  return q.rows[0] ?? null;
}

export async function listReleases(db: Db, limit = 20): Promise<ReleaseRow[]> {
  const q = await db.query<ReleaseRow>(
    "select * from app_releases order by major desc, minor desc, patch desc limit $1",
    [limit],
  );
  return q.rows;
}

/** The newest published release, and the highest minimum version any published release set. */
export async function currentRelease(db: Db): Promise<{ latest: ReleaseRow | null; min_supported: string | null }> {
  const q = await db.query<ReleaseRow>(
    "select * from app_releases where published order by major desc, minor desc, patch desc limit 50",
  );
  const latest = q.rows[0] ?? null;
  let min: string | null = null;
  for (const r of q.rows) {
    if (r.min_supported_version && (!min || compareVersions(r.min_supported_version, min) > 0)) min = r.min_supported_version;
  }
  return { latest, min_supported: min };
}

/** Stable 0–99 bucket for a computer, so a 10% rollout always reaches the same 10%. */
export function rolloutBucket(deviceId: string): number {
  return parseInt(sha256Hex(`rollout:${deviceId}`).slice(0, 8), 16) % 100;
}

export function inRollout(r: ReleaseRow, deviceId: string): boolean {
  return !r.paused && rolloutBucket(deviceId) < r.rollout_percent;
}

export type UpdateResult = "updated" | "rolled_back" | "failed";

/**
 * Records a PC's update report. Returns true when this report paused the rollout
 * (enough different computers rolled back or failed on that version).
 */
export async function recordUpdateReport(
  db: Db,
  deviceId: string,
  r: { from: string; to: string; result: UpdateResult; detail: string | null; at: string },
  pauseAfter: number,
): Promise<boolean> {
  await db.query(
    "insert into app_update_reports (device_id, from_version, to_version, result, detail, at) values ($1,$2,$3,$4,$5,$6)",
    [deviceId, r.from, r.to, r.result, r.detail, r.at],
  );
  if (r.result === "updated") return false;
  const bad = await db.query<{ n: string }>(
    "select count(distinct device_id) n from app_update_reports where to_version = $1 and result in ('rolled_back','failed')",
    [r.to],
  );
  const n = Number(bad.rows[0]!.n);
  if (n < pauseAfter) return false;
  const paused = await db.query(
    "update app_releases set paused = true, paused_reason = $2, updated_at = now() where version = $1 and not paused",
    [r.to, `paused automatically: ${n} computers rolled back or failed`],
  );
  return (paused.rowCount ?? 0) > 0;
}

export async function updateReportSummary(db: Db, version: string): Promise<Record<UpdateResult, number>> {
  const q = await db.query<{ result: UpdateResult; n: string }>(
    "select result, count(distinct device_id) n from app_update_reports where to_version = $1 group by result",
    [version],
  );
  const out: Record<UpdateResult, number> = { updated: 0, rolled_back: 0, failed: 0 };
  for (const r of q.rows) out[r.result] = Number(r.n);
  return out;
}
