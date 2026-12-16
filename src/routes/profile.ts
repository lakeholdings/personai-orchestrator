/**
 * Standing instructions and memory per computer (src/store/profiles.ts).
 *
 * A signed-in person (user token) reads and changes any of their computers. The desktop app
 * (device token) reads and changes its own, so the app can show them in Settings; it may use
 * "me" as the computer's id.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { deviceById, deviceByToken } from "../store/devices.js";
import { getAccount } from "../store/accounts.js";
import { checkUserToken } from "../store/userTokens.js";
import { addMemory, forgetMemory, getProfile, MAX_INSTRUCTIONS, MAX_MEMORY_TEXT, resetMemories, setInstructions } from "../store/profiles.js";

const Instructions = z.object({ instructions: z.string().max(MAX_INSTRUCTIONS) });
const NewMemory = z.object({ text: z.string().trim().min(2).max(MAX_MEMORY_TEXT) });

export async function profileRoutes(app: FastifyInstance, ctx: Ctx) {
  /** The computer this request may touch, or null. */
  const target = async (req: FastifyRequest, id: string): Promise<{ account_id: string; device_id: string } | null> => {
    const t = bearer(req.headers.authorization);
    if (!t) return null;
    const u = await checkUserToken(ctx.db, t);
    if (u) {
      const d = await deviceById(ctx.db, id);
      return d && d.account_id === u.account_id ? { account_id: d.account_id, device_id: d.id } : null;
    }
    const d = await deviceByToken(ctx.db, t);
    if (!d || (id !== "me" && id !== d.id)) return null;
    const a = await getAccount(ctx.db, d.account_id);
    return a && a.status !== "deleted" ? { account_id: d.account_id, device_id: d.id } : null;
  };
  const deny = { error: "not_found", message: "No such computer, or sign in again." };

  app.get<{ Params: { id: string } }>("/v1/devices/:id/profile", async (req, reply) => {
    const t = await target(req, req.params.id);
    if (!t) return reply.code(404).send(deny);
    return getProfile(ctx.db, t.device_id);
  });

  app.put<{ Params: { id: string } }>("/v1/devices/:id/instructions", async (req, reply) => {
    const t = await target(req, req.params.id);
    if (!t) return reply.code(404).send(deny);
    const b = Instructions.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request", message: `Instructions can be up to ${MAX_INSTRUCTIONS} characters.` });
    await setInstructions(ctx.db, t.account_id, t.device_id, b.data.instructions);
    return getProfile(ctx.db, t.device_id);
  });

  app.post<{ Params: { id: string } }>("/v1/devices/:id/memories", async (req, reply) => {
    const t = await target(req, req.params.id);
    if (!t) return reply.code(404).send(deny);
    const b = NewMemory.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request", message: `A memory is 2 to ${MAX_MEMORY_TEXT} characters.` });
    const m = await addMemory(ctx.db, t.account_id, t.device_id, b.data.text, "person");
    return reply.code(201).send({ memory: m });
  });

  app.delete<{ Params: { id: string; mid: string } }>("/v1/devices/:id/memories/:mid", async (req, reply) => {
    const t = await target(req, req.params.id);
    if (!t) return reply.code(404).send(deny);
    const n = await forgetMemory(ctx.db, t.device_id, { id: req.params.mid });
    return n ? { ok: true } : reply.code(404).send({ error: "not_found" });
  });

  /** Reset: forget everything the AIs were asked to remember. Instructions stay. */
  app.delete<{ Params: { id: string } }>("/v1/devices/:id/memories", async (req, reply) => {
    const t = await target(req, req.params.id);
    if (!t) return reply.code(404).send(deny);
    return { ok: true, deleted: await resetMemories(ctx.db, t.device_id) };
  });
}
