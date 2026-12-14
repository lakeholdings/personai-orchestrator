/** The computer's outbound WebSocket (api-contracts.md §4). */
import type { FastifyInstance } from "fastify";
import { bearer, type Ctx } from "../context.js";
import { deviceByToken } from "../store/devices.js";
import { getAccount } from "../store/accounts.js";
import { diag } from "../diag.js";

export async function relayRoutes(app: FastifyInstance, ctx: Ctx) {
  const handler = {
    websocket: true as const,
    preValidation: async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
      const token = bearer(req.headers.authorization);
      const device = token ? await deviceByToken(ctx.db, token) : null;
      const account = device ? await getAccount(ctx.db, device.account_id) : null;
      if (!device || !account || account.status === "deleted") {
        if (device) diag.relay(device.id, "refused: account not active");
        else diag.relayRejected(token ? "refused: unknown or unlinked device token" : "refused: no device token sent");
        return reply.code(401).send("unlinked");
      }
      diag.relay(device.id, "connected");
      req.device = device;
    },
  };
  const connect = (socket: import("ws").WebSocket, req: import("fastify").FastifyRequest) => {
    void ctx.hub.attach(socket, req.device!).catch((err) => {
      ctx.log.error({ err }, "relay attach failed");
      socket.close(1011, "relay error");
    });
  };
  app.get("/device", handler, connect);
  // The mock backend served the socket at /relay; keep that path working too.
  app.get("/relay", handler, connect);
}
