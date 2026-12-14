/**
 * Postgres inside the process (PGlite, Postgres compiled to WebAssembly), for the test server
 * that runs on a developer's own PC with nothing else installed. Never for staging or production:
 * one connection, so every query waits its turn.
 *
 * DATABASE_URL=pglite:memory            a fresh database each start
 * DATABASE_URL=pglite:C:\path\to\folder  kept on disk between starts
 */
import { PGlite } from "@electric-sql/pglite";
import type { Db } from "./pool.js";

// rowCount as node-postgres reports it: rows changed, or rows returned by a select.
type Result = { rows: any[]; rowCount: number };

/** One holder at a time: a single query, or a whole checked-out client (a transaction). */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const ready = this.tail.then(() => release);
    this.tail = this.tail.then(() => next);
    return ready;
  }
}

export function isPgliteUrl(url: string): boolean {
  return url.startsWith("pglite:");
}

export async function createPglitePool(url: string): Promise<Db> {
  const where = url.slice("pglite:".length);
  const pg = where === "" || where === "memory" ? await PGlite.create() : await PGlite.create(where);
  const mutex = new Mutex();

  const run = async (text: string, params?: unknown[]): Promise<Result> => {
    if (params && params.length) {
      const r = await pg.query(text, params as any[]);
      return { rows: r.rows as any[], rowCount: Math.max(r.affectedRows ?? 0, r.rows.length) };
    }
    // Without parameters a query may hold several statements (migrations): answer with the last.
    const all = await pg.exec(text);
    const last = all[all.length - 1];
    return { rows: (last?.rows as any[]) ?? [], rowCount: Math.max(last?.affectedRows ?? 0, last?.rows.length ?? 0) };
  };

  const pool = {
    async query(text: string, params?: unknown[]) {
      const release = await mutex.lock();
      try {
        return await run(text, params);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await mutex.lock();
      let done = false;
      return {
        query: (text: string, params?: unknown[]) => run(text, params),
        release: () => {
          if (!done) {
            done = true;
            release();
          }
        },
      };
    },
    async end() {
      await pg.close();
    },
    on() {
      return pool;
    },
  };
  return pool as unknown as Db;
}
