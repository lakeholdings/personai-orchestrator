import pg from "pg";
import { MIGRATIONS } from "./migrations.js";

export type Db = pg.Pool;

export function createPool(url: string): Db {
  return new pg.Pool({ connectionString: url, max: 20, idleTimeoutMillis: 30_000 });
}

/** A real Postgres pool, or the in-process one (pglite:...) for the local test server. */
export async function openDb(url: string): Promise<Db> {
  if (url.startsWith("pglite:")) {
    const { createPglitePool } = await import("./pglite.js");
    return createPglitePool(url);
  }
  return createPool(url);
}

/** Applies pending migrations under an advisory lock, so two copies starting at once are safe. */
export async function migrate(db: Db): Promise<string[]> {
  const client = await db.connect();
  const applied: string[] = [];
  try {
    await client.query("select pg_advisory_lock(727274)");
    await client.query(
      "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set((await client.query<{ id: string }>("select id from schema_migrations")).rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query("begin");
      try {
        await client.query(m.sql);
        await client.query("insert into schema_migrations(id) values ($1)", [m.id]);
        await client.query("commit");
        applied.push(m.id);
      } catch (e) {
        await client.query("rollback");
        throw e;
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
  return applied;
}
