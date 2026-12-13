/**
 * Desktop app updates (api-contracts §25).
 *
 * The release workflow announces each signed build here, signed with INTERNAL_SECRET_RELEASES
 * (a secret that can do nothing else). Every computer then sees the new version in
 * GET /v1/device/state and its built-in updater installs it. PCs report how it went, and
 * enough rollbacks pause the rollout on their own.
 *
 *   PUT   /internal/v1/app-releases/:version   release.json from the signed build, plus rollout settings
 *   PATCH /internal/v1/app-releases/:version   rollout_percent, paused, required, min_supported_version, ...
 *   GET   /internal/v1/app-releases            recent releases with update report counts
 *   POST  /v1/device/updates/report            (device token) how an update went
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Ctx } from "../context.js";
import type { DeviceState } from "../contracts.js";
import { splitSecrets, verify } from "../util/signing.js";
import {
  SEMVER, currentRelease, getRelease, inRollout, listReleases, patchRelease, putRelease,
  recordUpdateReport, updateReportSummary, type ReleaseRow,
} from "../store/releases.js";
import { deviceAuth } from "./device.js";

const version = z.string().regex(SEMVER, "version must look like 1.2.3");

/** Accepts release.json exactly as the signed build writes it, plus optional rollout settings. */
const PutBody = z.object({
  latest_version: version.optional(),
  installer: z.object({
    file: z.string().max(300).optional(),
    url: z.string().url().max(1000),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "sha256 must be 64 hex characters"),
    size: z.number().int().positive().max(2 * 1024 ** 3),
    needs_admin: z.boolean().default(false),
  }),
  // Optional: left out, a new release gets the defaults (100%, not required, published) and an
  // existing one keeps what it has. Change a live release with PATCH.
  release_notes_url: z.string().url().max(1000).nullable().optional(),
  min_supported_version: version.nullable().optional(),
  required: z.boolean().optional(),
  rollout_percent: z.number().int().min(0).max(100).optional(),
  publish: z.boolean().optional(),
});

const PatchBody = z
  .object({
    rollout_percent: z.number().int().min(0).max(100),
    paused: z.boolean(),
    required: z.boolean(),
    min_supported_version: version.nullable(),
    release_notes_url: z.string().url().max(1000).nullable(),
    published: z.boolean(),
  })
  .partial()
  .strict();

const ReportBody = z.object({
  from: z.string().min(1).max(100),
  to: z.string().min(1).max(100),
  result: z.enum(["updated", "rolled_back", "failed"]),
  detail: z.string().max(500).nullish(),
  at: z.string().datetime({ offset: true }),
});

const versionOf = (req: FastifyRequest) => (req.params as { version: string }).version;

export function wireRelease(r: ReleaseRow) {
  return {
    version: r.version,
    installer: { url: r.installer_url, sha256: r.sha256, size: Number(r.size), needs_admin: r.needs_admin },
    release_notes_url: r.release_notes_url,
    min_supported_version: r.min_supported_version,
    required: r.required,
    rollout_percent: r.rollout_percent,
    paused: r.paused,
    paused_reason: r.paused_reason,
    published: r.published,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** The `app` block of a computer's state: the newest release, its installer only inside the rollout. */
export async function appBlockFor(ctx: Ctx, deviceId: string): Promise<DeviceState["app"]> {
  const { latest, min_supported } = await currentRelease(ctx.db);
  const fallbackMin = ctx.config.APP_MIN_SUPPORTED_VERSION;
  if (!latest) {
    return {
      latest_version: ctx.config.APP_LATEST_VERSION,
      min_supported_version: fallbackMin,
      download_url: ctx.config.APP_DOWNLOAD_URL,
      release_notes_url: null,
      installer: null,
      required: false,
    };
  }
  return {
    latest_version: latest.version,
    min_supported_version: min_supported ?? fallbackMin,
    download_url: ctx.config.APP_DOWNLOAD_URL,
    release_notes_url: latest.release_notes_url,
    installer: inRollout(latest, deviceId)
      ? { url: latest.installer_url, sha256: latest.sha256, size: Number(latest.size), needs_admin: latest.needs_admin }
      : null,
    required: latest.required,
  };
}

export async function releaseRoutes(app: FastifyInstance, ctx: Ctx) {
  const secrets = ctx.config.INTERNAL_SECRET_RELEASES ? splitSecrets(ctx.config.INTERNAL_SECRET_RELEASES) : [];
  const prefix = ctx.config.APP_INSTALLER_URL_PREFIX;

  const signed = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!secrets.length) return reply.code(503).send({ error: "releases_not_configured" });
    const v = verify(
      secrets,
      { timestamp: req.headers["x-pai-timestamp"] as string, signature: req.headers["x-pai-signature"] as string },
      req.method,
      req.url,
      req.rawBody ?? "",
    );
    if (v !== "ok") return reply.code(401).send({ error: "unauthorized", message: `signature ${v}` });
  };

  /** Tell every connected computer to re-read its state, spread out so they don't all call at once. */
  const announce = () => ctx.hub.broadcast({ type: "state_changed" }, ctx.config.RELEASE_BROADCAST_SPREAD_MS);

  app.register(async (r) => {
    r.addHook("preHandler", signed);

    r.put<{ Params: { version: string } }>("/internal/v1/app-releases/:version", async (req, reply) => {
      const v = versionOf(req);
      if (!SEMVER.test(v)) return reply.code(400).send({ error: "bad_request", message: "version must look like 1.2.3" });
      const b = PutBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      if (b.data.latest_version && b.data.latest_version !== v) {
        return reply.code(400).send({ error: "bad_request", message: "latest_version doesn't match the version in the path" });
      }
      const url = b.data.installer.url;
      if (!url.startsWith("https://") || !url.startsWith(prefix)) {
        return reply.code(400).send({ error: "bad_request", message: `installer url must start with ${prefix}` });
      }
      if (!url.includes(v)) {
        return reply.code(400).send({ error: "bad_request", message: "installer url must contain the version" });
      }
      const out = await putRelease(ctx.db, {
        version: v,
        installer_url: url,
        sha256: b.data.installer.sha256.toLowerCase(),
        size: b.data.installer.size,
        needs_admin: b.data.installer.needs_admin,
        release_notes_url: b.data.release_notes_url,
        min_supported_version: b.data.min_supported_version,
        required: b.data.required,
        rollout_percent: b.data.rollout_percent,
        published: b.data.publish,
      });
      if ("conflict" in out) return reply.code(409).send({ error: "conflict", message: out.conflict });
      req.log.info({ version: v, rollout_percent: out.row.rollout_percent, published: out.row.published }, "app release announced");
      if (out.row.published) await announce();
      return reply.code(out.created ? 201 : 200).send(wireRelease(out.row));
    });

    r.patch<{ Params: { version: string } }>("/internal/v1/app-releases/:version", async (req, reply) => {
      const b = PatchBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      const row = await patchRelease(ctx.db, versionOf(req), b.data);
      if (!row) return reply.code(404).send({ error: "not_found" });
      req.log.info({ version: row.version, change: b.data }, "app release changed");
      await announce();
      return wireRelease(row);
    });

    r.get("/internal/v1/app-releases", async () => {
      const rows = await listReleases(ctx.db);
      const current = (await currentRelease(ctx.db)).latest?.version ?? null;
      return {
        current,
        releases: await Promise.all(
          rows.map(async (row) => ({ ...wireRelease(row), reports: await updateReportSummary(ctx.db, row.version) })),
        ),
      };
    });

    r.get<{ Params: { version: string } }>("/internal/v1/app-releases/:version", async (req, reply) => {
      const row = await getRelease(ctx.db, versionOf(req));
      if (!row) return reply.code(404).send({ error: "not_found" });
      return { ...wireRelease(row), reports: await updateReportSummary(ctx.db, row.version) };
    });
  });

  app.post("/v1/device/updates/report", { preHandler: deviceAuth(ctx) }, async (req, reply) => {
    const b = ReportBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
    const d = req.device!;
    const paused = await recordUpdateReport(
      ctx.db, d.id,
      { from: b.data.from, to: b.data.to, result: b.data.result, detail: b.data.detail ?? null, at: b.data.at },
      ctx.config.ROLLOUT_PAUSE_AFTER_FAILURES,
    );
    if (b.data.result !== "updated") req.log.warn({ device_id: d.id, from: b.data.from, to: b.data.to, result: b.data.result }, "app update did not succeed");
    if (paused) {
      req.log.error({ version: b.data.to }, "app release rollout paused after repeated rollbacks");
      await announce();
    }
    return { ok: true };
  });
}
