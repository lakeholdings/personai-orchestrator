import { z } from "zod";

/** Every setting comes from the environment. Secrets are never logged. */
const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default("0.0.0.0"),
  /** Public base URL of this service's API, e.g. https://staging-api.person.ai */
  PUBLIC_API_URL: z.string().url().default("http://localhost:8080"),
  /** What the desktop app is told to dial, e.g. wss://staging-relay.person.ai/device */
  RELAY_PUBLIC_URL: z.string().default("ws://localhost:8080/device"),
  /** The public MCP endpoint AI services call, e.g. https://staging-mcp.person.ai/mcp */
  MCP_PUBLIC_URL: z.string().default("http://localhost:8080/mcp"),
  /** Where people approve a computer link (the Replit website page). */
  LINK_PAGE_URL: z.string().default("https://person.ai/link"),
  DATABASE_URL: z.string().min(1),
  /** Empty = single instance, in-memory routing (development and tests only). */
  REDIS_URL: z.string().optional().default(""),
  /** Unique per running copy; defaults to a random id. */
  INSTANCE_ID: z.string().optional(),
  /** HMAC secrets for the internal API. Comma-separated: two values during a rotation. */
  INTERNAL_SECRET_REPLIT_TO_ORCH: z.string().min(32),
  INTERNAL_SECRET_ORCH_TO_REPLIT: z.string().min(32).optional(),
  REPLIT_INTERNAL_API_URL: z.string().optional(),
  /** Desktop app release info served in device state. */
  APP_LATEST_VERSION: z.string().default("0.1.0"),
  APP_MIN_SUPPORTED_VERSION: z.string().default("0.1.0"),
  APP_DOWNLOAD_URL: z.string().default("https://person.ai/download/windows"),
  // Desktop releases (api-contracts §25). The release workflow signs with its own secret, so it
  // can announce versions and nothing else. Unset = the release endpoints answer 503.
  INTERNAL_SECRET_RELEASES: z.string().min(32).optional(),
  // Installers are only offered from here (https, the signed build's bucket).
  APP_INSTALLER_URL_PREFIX: z.string().url().default("https://f005.backblazeb2.com/file/personai-downloads/desktop/"),
  // This many computers reporting rolled_back/failed for one version pauses its rollout.
  ROLLOUT_PAUSE_AFTER_FAILURES: z.coerce.number().int().min(1).default(3),
  // After a release changes, connected PCs are told to re-read their state at random within this window.
  RELEASE_BROADCAST_SPREAD_MS: z.coerce.number().int().min(0).default(60_000),
  /** Local test server only: a test console at /test that stands in for the website. Refused in production. */
  TEST_MODE: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
  /** Test server in the cloud: lets the test console answer other computers, behind this password. */
  TEST_CONSOLE_PASSWORD: z.string().min(16).optional(),
  /** Seconds an AI request waits for the computer's answer. */
  MCP_REPLY_TIMEOUT_S: z.coerce.number().int().positive().default(120),
  /** Requests per minute allowed per key (burst = the same number). */
  RATE_LIMIT_PER_KEY_PER_MIN: z.coerce.number().int().positive().default(600),
  /** Browser origins allowed to call the user API with a user token (comma-separated). */
  CORS_ORIGINS: z.string().default("https://person.ai,https://www.person.ai"),
  LOG_LEVEL: z.string().default("info"),
  /** Bearer token for GET /admin/diagnostics (builders only). Unset = the endpoint doesn't exist. */
  ADMIN_DIAG_TOKEN: z.string().min(32).optional(),
  /** Ed25519 private key (base64, 32-byte seed or PKCS8 DER) that signs owners' approval decisions. */
  APPROVALS_PRIVATE_KEY: z.string().optional(),
  // ---- Phone notifications (Web Push, docs/push.md). On test servers a key is derived when unset.
  /** VAPID private key: 32 bytes, base64url (P-256). Unset in production = no phone notifications. */
  VAPID_PRIVATE_KEY: z.string().optional(),
  /** Who push services contact about our pushes (RFC 8292): a mailto: or https: address. */
  VAPID_SUBJECT: z.string().default("https://person.ai"),
  /** Extra push hosts allowed besides the browsers' push services (tests only), comma-separated host:port. */
  PUSH_EXTRA_HOSTS: z.string().default(""),
  // ---- Hosted agent ("the brain"). Each provider is used only if its key is set.
  /** CheaperInference key (ci_live_...): the first choice for every role. */
  CHEAP_INFERENCE: z.string().optional(),
  CHEAP_INFERENCE_BASE_URL: z.string().url().default("https://api.cheaperinference.com"),
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  /** Override which models play each role: {"actor":[{"provider":"openai","model":"..."}], ...} */
  AGENT_MODELS_JSON: z.string().optional(),
  /** Override model prices, US dollars per million tokens: {"model":{"input":1,"output":5}} */
  AGENT_PRICES_JSON: z.string().optional(),
  AGENT_MAX_STEPS: z.coerce.number().int().positive().default(40),
  /** Most credits (US cents at customer prices) one task may use. */
  AGENT_MAX_CREDITS_PER_TASK: z.coerce.number().positive().default(300),
  /** Customer price = model cost x this. */
  CREDIT_MARKUP: z.coerce.number().positive().default(2),
  /** How long a task waits for the person (sign-in, captcha, admin prompt) before it stops. */
  /** CheaperInference refuses requests over 4.5 MB; stay under with room for text. */
  AGENT_MAX_REQUEST_BYTES: z.coerce.number().int().positive().default(3_200_000),
  AGENT_ASK_TIMEOUT_S: z.coerce.number().int().positive().default(900),
  // ---- Talk mode (live voice + screen). Needs GEMINI_API_KEY; risky steps use the checker models.
  GEMINI_LIVE_MODEL: z.string().default("gemini-3.8-live"),
  /** Override only for tests or a proxy. */
  GEMINI_LIVE_URL: z.string().optional(),
  /** Spoken-reply voice (a Gemini prebuilt voice name); empty = the model's default. */
  GEMINI_LIVE_VOICE: z.string().optional(),
  /** Credits per minute of detected speech, after the free minutes. Proposed; set after measuring. */
  TALK_CREDITS_PER_MINUTE: z.coerce.number().min(0).default(3),
  TALK_FREE_MINUTES_PER_MONTH: z.coerce.number().min(0).default(30),
  /** Longest single session. */
  TALK_MAX_MINUTES: z.coerce.number().positive().default(120),
  /** Seconds the overlay counts down before a checked send, post, payment or delete. */
  TALK_COUNTDOWN_S: z.coerce.number().int().min(0).max(10).default(3),
  /** How long a remote session waits for the PC's app to join before driving it through MCP. */
  TALK_JOIN_WAIT_MS: z.coerce.number().int().min(0).default(5000),
  /** Extra wait when the PC's app has connected but not said hello yet (it's still starting up). */
  TALK_JOIN_HELLO_WAIT_MS: z.coerce.number().int().min(0).default(10000),
  /** Seconds a phone session waits for a phone whose connection dropped to come back. */
  TALK_RESUME_GRACE_S: z.coerce.number().int().min(0).max(600).default(60),
  /** Gemini Live price per million tokens, for measuring cost per minute (not confirmed). */
  GEMINI_LIVE_PRICES_JSON: z.string().default('{"input":3,"output":12}'),
  /** Learn which actor model does best per kind of task (keeps the configured order until there's evidence). */
  ADAPTIVE_ROUTING: z.enum(["0", "1"]).default("1").transform((v) => v === "1"),
  /** Finished tasks a model needs, per kind of task, before its record counts. */
  ADAPTIVE_ROUTING_MIN_TASKS: z.coerce.number().int().min(5).default(20),
  // ---- Enterprise fleets (organizations)
  /** Computers a new organization may enroll until the website sets its entitlements (test servers: 100). */
  ORG_DEFAULT_COMPUTERS: z.coerce.number().int().min(0).optional(),
  /** Longest an enrollment token may live. */
  ENROLL_TOKEN_MAX_DAYS: z.coerce.number().int().positive().default(90),
  // ---- Bring your own AI keys (enterprise, docs/byok.md)
  /** Computers an organization must be licensed for before it may use its own AI provider keys. */
  BYOK_MIN_COMPUTERS: z.coerce.number().int().min(1).default(50),
  /** 32 bytes (base64 or hex) that encrypt stored provider keys. Without it, production refuses new keys; test servers derive one. */
  BYOK_ENCRYPTION_KEY: z.string().min(32).optional(),
  /** Check a key with the provider before saving it (tests turn this off). */
  BYOK_VERIFY: z.enum(["0", "1"]).default("1").transform((v) => v === "1"),
  /** Freemium defaults for an account the website hasn't sent entitlements for yet (the free tier). */
  FREE_COMPUTERS: z.coerce.number().int().min(0).default(1),
  FREE_CONCURRENT_TASKS: z.coerce.number().int().min(1).default(1),
  /** credits_low goes to the website when the balance drops under this many credits (auto-refill default). */
  CREDITS_LOW_BELOW: z.coerce.number().min(0).default(200),
  /** MCP billing (proposed D01): outside-AI tool calls free up to this many a month per account... */
  MCP_FREE_ACTIONS_PER_MONTH: z.coerce.number().int().min(0).default(1000),
  /** ...then this many credits per started group of 10 calls (0 turns MCP billing off). */
  MCP_CREDITS_PER_10_ACTIONS: z.coerce.number().min(0).default(1),
  /** Welcome bonus after phone verification, once per phone number (proposed D01). */
  WELCOME_CREDITS: z.coerce.number().min(0).default(500),
  // ---- SMS requests via Sendblue (docs/sms.md). Off unless the key, secret and number are set.
  SENDBLUE_API_KEY_ID: z.string().optional(),
  SENDBLUE_API_SECRET_KEY: z.string().optional(),
  /** Our Sendblue line, E.164 (+15551234567): people text this number. */
  SENDBLUE_FROM_NUMBER: z.string().optional(),
  /** The secret set on the Sendblue receive webhook; Sendblue sends it back in a header. */
  SENDBLUE_WEBHOOK_SECRET: z.string().min(16).optional(),
  SENDBLUE_API_URL: z.string().url().default("https://api.sendblue.com"),
  /** Credits the test account starts with (test servers only). */
  TEST_WELCOME_CREDITS: z.coerce.number().min(0).default(500),
});

export type Config = z.infer<typeof Env> & { INSTANCE_ID: string };

/**
 * One public address for everything (a single-host test server, e.g. Render's RENDER_EXTERNAL_URL):
 * fills in the API, relay, MCP and link-page addresses that weren't set explicitly.
 */
function withBaseUrl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = (env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
  if (!base) return env;
  const ws = base.replace(/^http/, "ws");
  return {
    ...env,
    PUBLIC_API_URL: env.PUBLIC_API_URL || base,
    RELAY_PUBLIC_URL: env.RELAY_PUBLIC_URL || `${ws}/device`,
    MCP_PUBLIC_URL: env.MCP_PUBLIC_URL || `${base}/mcp`,
    LINK_PAGE_URL: env.LINK_PAGE_URL || (env.TEST_MODE === "1" ? `${base}/test` : undefined),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(withBaseUrl(env));
  if (!parsed.success) {
    // Name the bad settings, never their values.
    const names = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid configuration: ${names}`);
  }
  const c = parsed.data;
  if (c.TEST_MODE && c.NODE_ENV === "production") throw new Error("TEST_MODE can't be used in production");
  return { ...c, INSTANCE_ID: c.INSTANCE_ID ?? `inst_${Math.random().toString(36).slice(2, 10)}` };
}
