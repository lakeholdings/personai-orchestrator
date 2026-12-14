/**
 * The last MCP calls per key, kept in memory for the test console ("why is my AI app slow?").
 * Method names, timings and sizes only: never arguments, results or screenshots. Lost on restart.
 */
export interface RecentCall {
  at: string;
  key_id: string;
  method: string;
  outcome?: string | null;
  status?: number;
  ms: number;
  bytes_out?: number;
  client?: string;
  sse?: boolean;
  /** Why it failed: the computer's refusal code (busy, unreachable, ...) or the error. */
  reason?: string | null;
  /** existing = the app sent its session id; implicit = it didn't, so its last one was used; new; restored. */
  session?: string;
}

const MAX = 200;
const calls: RecentCall[] = [];

export const recent = {
  add(c: Omit<RecentCall, "at">) {
    calls.unshift({ at: new Date().toISOString(), ...c });
    if (calls.length > MAX) calls.length = MAX;
  },
  /** Also notes rejected calls (401/404/429) so they show up too. */
  forKeys(keyIds: Set<string> | null, limit = 60): RecentCall[] {
    return calls.filter((c) => !keyIds || keyIds.has(c.key_id)).slice(0, limit);
  },
};
