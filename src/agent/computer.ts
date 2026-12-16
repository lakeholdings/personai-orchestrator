/**
 * The agent's own MCP connection to a computer. It goes through the same relay session as an
 * outside AI app, with its own key ("person.ai assistant"), so the computer applies the same
 * checks, approvals and evidence log to it.
 */
import type { Ctx } from "../context.js";
import type { SessionInfo } from "../relay/bus.js";
import { createKey } from "../store/keys.js";
import { newId } from "../util/crypto.js";
import type { Part, ToolDef } from "./types.js";
import { getProfile, profileText } from "../store/profiles.js";

export const AGENT_KEY_NAME = "person.ai assistant";
export const AGENT_CLIENT = "person.ai assistant";

export interface McpToolResult {
  parts: Part[];
  is_error: boolean;
}

/** Finds the device's assistant key, or makes one. Only its hash is needed to open sessions. */
async function agentKey(ctx: Ctx, accountId: string, deviceId: string): Promise<{ id: string; sha256: string }> {
  const find = () =>
    ctx.db.query<{ id: string; sha256: string }>(
      `select id, sha256 from api_keys where device_id = $1 and name = $2 and revoked_at is null
        and (expires_at is null or expires_at > now()) order by created_at limit 1`,
      [deviceId, AGENT_KEY_NAME],
    );
  const have = (await find()).rows[0];
  if (have) return have;
  await createKey(ctx.db, { account_id: accountId, device_id: deviceId, name: AGENT_KEY_NAME, scopes: ["full"], expires_at: null, allowed_clients: [] });
  await ctx.hub.sendToDevice(deviceId, { type: "state_changed" });
  return (await find()).rows[0]!;
}

export class Computer {
  private session!: SessionInfo;
  private nextId = 1;
  instructions = "";
  tools: ToolDef[] = [];

  constructor(private ctx: Ctx, private accountId: string, readonly deviceId: string) {}

  /** Opens the session and does the MCP handshake. */
  async open(): Promise<void> {
    if (!(await this.ctx.hub.isOnline(this.deviceId))) throw new Error("The computer is offline.");
    const key = await agentKey(this.ctx, this.accountId, this.deviceId);
    this.session = { session_id: newId("ses", 20), device_id: this.deviceId, key_id: key.id, account_id: this.accountId, client_name: AGENT_CLIENT };
    // A brand-new key may need a moment to reach the computer (it re-reads its state).
    let lastErr = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      await this.ctx.hub.openSession(this.session, { name: AGENT_CLIENT, version: "1", ip: null, user_agent: null }, key.sha256);
      const init = await this.rpc("initialize", {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: AGENT_CLIENT, version: "1" },
      }, 30_000).catch((e: Error) => ({ error: { message: e.message } }) as { error: { message: string } });
      if (!("error" in init)) {
        const r = init as { result?: { instructions?: string } };
        this.instructions = r.result?.instructions ?? "";
        const standing = profileText(await getProfile(this.ctx.db, this.deviceId).catch(() => ({ instructions: "", memories: [], updated_at: null })));
        if (standing) this.instructions = `${this.instructions}\n\n${standing}`.trim();
        await this.ctx.hub.notify(this.session, { jsonrpc: "2.0", method: "notifications/initialized" });
        const list = (await this.rpc("tools/list", {}, 30_000)) as { result?: { tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] } };
        this.tools = (list.result?.tools ?? []).map((t) => ({
          name: t.name, description: t.description ?? "", input_schema: t.inputSchema ?? { type: "object", properties: {} },
        }));
        return;
      }
      lastErr = init.error?.message ?? "unknown";
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`The computer didn't accept the assistant's connection: ${lastErr}`);
  }

  private async rpc(method: string, params: unknown, timeoutMs: number): Promise<{ result?: unknown; error?: { message: string } }> {
    const id = `agent-${this.nextId++}`;
    const r = await this.ctx.hub.request(this.session, { jsonrpc: "2.0", id, method, params } as { id: unknown }, timeoutMs);
    if (r.kind === "timeout") throw new Error("the computer did not answer in time");
    if (r.kind === "closed") throw new Error(`the computer closed the connection (${r.reason})`);
    return r.payload as { result?: unknown; error?: { message: string } };
  }

  /** Calls one tool on the computer. Errors come back as an error result, never thrown. */
  async call(name: string, args: Record<string, unknown>, timeoutMs = 320_000): Promise<McpToolResult> {
    try {
      const r = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
      if (r.error) return { parts: [{ type: "text", text: `Error: ${r.error.message}` }], is_error: true };
      const res = r.result as { content?: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean } | undefined;
      const parts: Part[] = (res?.content ?? []).flatMap((c): Part[] => {
        if (c.type === "text" && typeof c.text === "string") return [{ type: "text", text: c.text }];
        if (c.type === "image" && c.data) return [{ type: "image", mime: c.mimeType ?? "image/png", data: c.data }];
        return [];
      });
      return { parts, is_error: Boolean(res?.isError) };
    } catch (e) {
      return { parts: [{ type: "text", text: `Error: ${(e as Error).message}` }], is_error: true };
    }
  }

  async close(): Promise<void> {
    if (this.session) await this.ctx.hub.endSession(this.session.session_id, "agent_done", { tellDevice: true }).catch(() => {});
  }
}

export const textOf = (parts: Part[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
export const imagesOf = (parts: Part[]) => parts.filter((p): p is Extract<Part, { type: "image" }> => p.type === "image");
