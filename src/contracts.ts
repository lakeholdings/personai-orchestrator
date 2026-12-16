/**
 * The wire contract with the desktop app. Mirrors `crates/personai-contracts/src/lib.rs`
 * in mlakedogg/personai-rc, which is the source of truth. Field names are snake_case on the wire.
 */
import { z } from "zod";

export const CONTRACT_VERSION = "2026-12-11";
export const KEY_PREFIX = "pai_";

export const SCOPES = ["full", "desktop", "browser", "files", "shell", "real_input", "read_only"] as const;
export type Scope = (typeof SCOPES)[number];

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "unpaid" | "canceled" | "none";

export interface Account {
  id: string;
  email: string;
  display_name: string | null;
}

export interface Subscription {
  status: SubscriptionStatus;
  plan: string;
  current_period_end: string | null;
  grace_ends_at: string | null;
  cancel_at_period_end: boolean;
  computers_allowed: number;
  computers_linked: number;
}

export interface KeyRecord {
  id: string;
  name: string;
  prefix: string;
  sha256: string;
  scopes: Scope[];
  created_at: string;
  expires_at: string | null;
  allowed_clients: string[];
  revoked_at: string | null;
  last_used_at: string | null;
}

export type NotificationKind =
  | "payment_failed"
  | "subscription_not_renewed"
  | "subscription_ending"
  | "key_revoked"
  | "new_client"
  | "update_ready"
  | "general";

export interface ServerNotification {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  action: string | null;
  created_at: string;
  display?: "toast" | "popup";
  action_label?: string | null;
  level?: string | null;
  expires_at?: string | null;
}

export interface DeviceState {
  device_id: string;
  device_name: string;
  account: Account;
  subscription: Subscription;
  keys: KeyRecord[];
  relay: { url: string; mcp_url: string };
  app: {
    latest_version: string;
    min_supported_version: string;
    download_url: string;
    release_notes_url: string | null;
    /** Only for PCs inside the rollout of latest_version (§25). */
    installer: { url: string; sha256: string; size: number; needs_admin: boolean } | null;
    required: boolean;
  };
  notifications: ServerNotification[];
  /**
   * Only for a PC enrolled in an organization (enterprise fleet). unattended = no one is expected at
   * the PC: don't wait for a local person, send "are you sure?" approvals to the account holder.
   */
  org?: { id: string; name: string; unattended: boolean; approvals_to: "account_holder" };
}

export interface ClientInfo {
  name: string;
  version?: string | null;
  ip?: string | null;
  user_agent?: string | null;
}

/** Frames the relay sends to the PC. */
export type RelayOut =
  | { type: "hello"; device_id: string; server_time: string }
  | { type: "mcp_open"; session_id: string; key_id: string; key_sha256: string; client: ClientInfo }
  | { type: "mcp_message"; session_id: string; payload: unknown }
  | { type: "mcp_close"; session_id: string; reason: string | null }
  | { type: "state_changed" }
  | { type: "notify"; notification: ServerNotification }
  | { type: "approval_decided"; request_id: string }
  | { type: "privacy_screen"; on: boolean }
  /** Talk mode from a phone or browser: open the computer side of this live session (docs/talk-mode.md). */
  | { type: "talk_join"; session_id: string; ticket: string; ws_url: string; origin: "remote" }
  | { type: "ping" }
  | { type: "pong" };

/** Frames the PC sends to the relay. Unknown types are ignored (newer app, older relay). */
export const RelayIn = z.discriminatedUnion("type", [
  z.object({ type: z.literal("mcp_message"), session_id: z.string(), payload: z.unknown() }),
  z.object({ type: z.literal("mcp_close"), session_id: z.string(), reason: z.string().nullish() }),
  z.object({
    type: z.literal("status"),
    paused: z.boolean(),
    user_active: z.boolean(),
    sessions: z.number(),
    app_version: z.string(),
    privacy_screen: z.boolean().default(false),
    /** Talk mode is on in the app, so a Talk session started from the phone joins there. Apps before 0.1.6 don't say. */
    talk: z.boolean().optional(),
  }),
  z.object({ type: z.literal("sessions_alive"), session_ids: z.array(z.string()) }),
  z.object({ type: z.literal("jobs"), jobs: z.array(z.unknown()), event: z.unknown().nullish() }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("pong") }),
]);
export type RelayIn = z.infer<typeof RelayIn>;

// ---- request bodies -------------------------------------------------------

export const LinkStartRequest = z.object({
  device_name: z.string().min(1).max(100),
  os: z.string().max(40),
  os_version: z.string().max(100),
  app_version: z.string().max(40),
});

export const LinkPollRequest = z.object({ poll_token: z.string().min(16).max(200) });

export const CreateKeyRequest = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.enum(SCOPES)).default([]),
  expires_at: z.string().datetime({ offset: true }).nullish(),
  allowed_clients: z.array(z.string().min(1).max(100)).max(20).default([]),
});

export const ActivityUpload = z.object({
  entries: z
    .array(
      z.object({
        at: z.string(),
        key_id: z.string().nullish(),
        client: z.string().nullish(),
        tool: z.string().max(100),
        outcome: z.string().max(40),
        reason: z.string().max(200).nullish(),
        duration_ms: z.number().int().nonnegative().nullish(),
      }),
    )
    .max(1000),
});
