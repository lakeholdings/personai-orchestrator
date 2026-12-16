/**
 * Talk mode wire protocol (docs/talk-mode.md). One WebSocket per participant:
 *  - the desktop app in its own session is both the voice and the computer;
 *  - from a phone or browser, that page is the voice and the PC joins as the computer
 *    (or, if its app can't join yet, the server drives it through the MCP path).
 * Binary frames carry media with a one-byte tag; everything else is JSON text.
 */
import { z } from "zod";

export const BIN = {
  /** up: mic audio, 16-bit LE mono PCM, 16 kHz */
  MIC: 0x01,
  /** up: screen frame, JPEG (about 1 per second) */
  SCREEN: 0x02,
  /** up: webcam frame, JPEG */
  CAMERA: 0x03,
  /** down: spoken reply, 16-bit LE mono PCM, 24 kHz (only with spoken replies on) */
  SPEECH: 0x11,
  /** down (phone or browser): the PC's screen as JPEG, so the person sees what the AI sees */
  SCREEN_VIEW: 0x12,
} as const;

export type Speed = "careful" | "normal" | "fast";

/** How a speed changes the session: frames accepted, countdown before risky steps. */
export function speedProfile(speed: Speed, countdown: number): { frameMs: number; countdown: number } {
  if (speed === "careful") return { frameMs: 1000, countdown: countdown ? countdown + 2 : 0 };
  if (speed === "fast") return { frameMs: 350, countdown: countdown ? Math.max(1, Math.min(countdown, 2)) : 0 };
  return { frameMs: 700, countdown };
}

/** An action the computer side can run locally, as advertised by the app. */
export const ActionDecl = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/),
  description: z.string().max(2000),
  parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
  /** "overlay" actions only draw on screen; they never need a check. */
  kind: z.enum(["act", "overlay", "capture"]).default("act"),
  /** The app knows this action sends, posts, pays or deletes permanently. */
  risky: z.boolean().default(false),
});
export type ActionDecl = z.infer<typeof ActionDecl>;

export const ClientMsg = z.discriminatedUnion("type", [
  /** First message from every participant. */
  z.object({
    type: z.literal("hello"),
    app_version: z.string().max(40).optional(),
    /** Computer side: the actions it can run. Missing = the default list. */
    // Checked one by one in the session: a bad action is dropped and reported, not the whole hello.
    actions: z.array(z.unknown()).max(120).optional(),
    screen: z.unknown().optional(),
    /** Voice side settings. */
    spoken_replies: z.boolean().optional(),
    input: z.string().max(40).optional(),
    /** Mic format, if not 16 kHz mono: the server converts it. */
    mic_rate: z.number().int().min(8000).max(192000).optional(),
    mic_channels: z.number().int().min(1).max(8).optional(),
    timezone: z.string().max(100).optional(),
    locale: z.string().max(40).optional(),
    /** Voice side: careful (slower, says each step), normal, or fast (batches, shorter countdown). */
    speed: z.enum(["careful", "normal", "fast"]).optional(),
    /** Phone or browser: send the PC's screen down (0x12). Default on for remote sessions. */
    view: z.boolean().optional(),
    /** Phone or browser: risky steps wait for a tap on Approve (default on for remote sessions). */
    tap_approve: z.boolean().optional(),
  }).passthrough(),
  z.object({ type: z.literal("text"), text: z.string().trim().min(1).max(4000) }),
  /** Push-to-talk: the key went down / up. */
  z.object({ type: z.literal("activity"), state: z.enum(["start", "end"]) }),
  /** Windows UI Automation snapshot of the focused window (names, roles, rectangles). */
  z.object({ type: z.literal("ui_tree"), window: z.string().max(300).optional(), tree: z.unknown() }),
  /** Result of an action the server asked for. */
  z.object({
    type: z.literal("action_result"),
    id: z.string().max(100),
    ok: z.boolean(),
    /** "cancelled" when the person stopped it during the countdown or by moving the mouse. */
    status: z.enum(["done", "failed", "cancelled", "paused"]).optional(),
    text: z.string().max(20_000).optional(),
    /** Optional picture (base64 JPEG/PNG), e.g. a close-up crop or what it attached. */
    image: z.string().max(4_000_000).optional(),
    image_mime: z.string().max(40).optional(),
  }),
  /** Phone or browser: the person tapped Approve on a risky step (see the confirm message). */
  z.object({ type: z.literal("approve_action"), id: z.string().max(100) }),
  /** Phone or browser: the person tapped a point on the screen view (pixels of the last 0x12 frame). */
  z.object({ type: z.literal("point"), x: z.number().min(0).max(20000), y: z.number().min(0).max(20000), note: z.string().max(300).optional() }),
  /** Phone or browser: turn the screen view on or off (saves data). */
  z.object({ type: z.literal("view"), on: z.boolean() }),
  /** Stop a pending action, e.g. during the countdown before a send (phone/browser side). */
  z.object({ type: z.literal("cancel_action"), id: z.string().max(100) }),
  /** The person paused the AI by taking the mouse or keyboard, or resumed. */
  z.object({ type: z.literal("paused"), paused: z.boolean() }),
  z.object({ type: z.literal("stop") }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientMsg = z.infer<typeof ClientMsg>;

/** Messages the server sends (documented; listed here for reference and tests). */
export type ServerMsg =
  | { type: "ready"; session_id: string; role: "voice" | "computer" | "both"; model: string; computer: "app" | "mcp" | "waiting"; credits: number; free_seconds_left: number; spoken_replies: boolean; speed: Speed; frame_ms: number; tap_approve: boolean; profile: { instructions: boolean; memories: number }; resumed?: boolean; mcp_reason?: "talk_off" | "no_join" }
  | { type: "confirm"; id: string; action: string; title: string; effect: string; reason: string; timeout_s: number }
  | { type: "memory"; op: "saved" | "forgotten"; text: string; count: number }
  | { type: "computer"; state: "app" | "mcp" | "offline" }
  | { type: "action"; id: string; name: string; args: Record<string, unknown>; caption?: string; countdown_s?: number }
  | { type: "overlay"; op: string; args: Record<string, unknown> }
  | { type: "transcript"; who: "you" | "ai"; text: string; final: boolean }
  | { type: "interrupted" }
  | { type: "cancel_action"; id: string }
  | { type: "countdown"; id: string; action: string; seconds: number }
  | { type: "paused"; paused: boolean }
  | { type: "check"; id: string; state: "checking" | "approved" | "blocked"; action: string; reason?: string }
  | { type: "task"; task_id: string; status: string; note?: string }
  | { type: "rules"; rules: { id: string; when: string; then: string }[] }
  | { type: "usage"; speech_seconds: number; credits_used: number; free_seconds_left: number }
  | { type: "error"; code: string; message: string }
  | { type: "ended"; reason: string; message?: string }
  | { type: "pong" };

/**
 * Used when the computer side doesn't list its own actions. Names match what the desktop app
 * plans to run locally (talk-mode-build-spec.md); coordinates are screen pixels of the last frame.
 */
export const DEFAULT_ACTIONS: ActionDecl[] = [
  a("click", "Click on the screen. Prefer element (a name from get_ui_tree) when you have it; else x,y in pixels of the latest screen frame.", {
    x: num("pixels from the left"), y: num("pixels from the top"), element: str("accessibility name of the target"),
    button: { type: "string", enum: ["left", "right", "middle"] }, double: { type: "boolean" },
  }),
  a("type_text", "Type text at the current focus.", { text: str("text to type") }, ["text"]),
  a("press_keys", "Press a key or shortcut, e.g. \"ctrl+k\", \"enter\", \"alt+tab\".", { keys: str("keys, joined with +") }, ["keys"]),
  a("scroll", "Scroll at a point or the focused window.", { direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: num("notches, default 5"), x: num(""), y: num("") }, ["direction"]),
  a("open_app", "Open or switch to an app, website or file by name or URL.", { target: str("app name, URL or path") }, ["target"]),
  a("zoom_screen", "Get a sharp close-up of part of the screen to read small text.", { x: num(""), y: num(""), width: num(""), height: num("") }, ["x", "y", "width", "height"], "capture"),
  a("screenshot_attach", "Take a screenshot of a window or region and attach it to what is being written (email, chat).", { window: str("window title, or empty for the active one"), x: num(""), y: num(""), width: num(""), height: num("") }, [], "capture"),
  a("record_clip", "Record a 3 to 10 second MP4 of a window and attach it.", { seconds: num("3 to 10"), window: str("") }, [], "capture"),
  a("show_card", "Show a text card on screen (answers, lists, summaries). Use this for anything longer than a sentence.", { title: str(""), body: str("plain text, short lines") }, ["body"], "overlay"),
  a("cursor_caption", "Set the short label next to the AI cursor saying what it is doing.", { text: str("a few words") }, ["text"], "overlay"),
  a("annotate", "Draw on the screen over any app.", {
    shape: { type: "string", enum: ["circle", "arrow", "highlight", "freehand", "text"] }, x: num(""), y: num(""), width: num(""), height: num(""),
    points: { type: "array", items: { type: "array", items: { type: "number" } } }, label: str(""),
  }, ["shape"], "overlay"),
  a("clear_overlay", "Remove cards and drawings from the screen.", {}, [], "overlay"),
];

function a(name: string, description: string, props: Record<string, unknown>, required: string[] = [], kind: ActionDecl["kind"] = "act"): ActionDecl {
  return { name, description, parameters: { type: "object", properties: props, ...(required.length ? { required } : {}) }, kind, risky: false };
}
function num(d: string) {
  return d ? { type: "number", description: d } : { type: "number" };
}
function str(d: string) {
  return d ? { type: "string", description: d } : { type: "string" };
}
