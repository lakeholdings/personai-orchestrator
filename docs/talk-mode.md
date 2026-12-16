# Talk mode: server side and wire protocol

Talk mode is a live voice and screen session with the person's PC. The server bridges it to
**Gemini Live** (`GEMINI_LIVE_MODEL`, default `gemini-3.8-live`, called directly with
`GEMINI_API_KEY`). The **checker models** (direct Anthropic first when `ANTHROPIC_API_KEY` is set,
then the agent's other checker routes) approve every send, post, payment or delete. The **hosted
agent** takes long or multi-app jobs. The app speaks only this protocol, so the server can change
models without an app update.

Audio and frames are processed in memory and never stored. `talk_events` keeps only the text
transcript and the action log.

## Starting a session

`POST /v1/talk/sessions`

| Who | Auth | Body | Result |
|---|---|---|---|
| Desktop app, for itself | `Bearer <device token>` | `{}` | `origin: "app"`, one socket plays both roles |
| Phone or browser, for any computer on the account | `Bearer <user token>` | `{"device_id": "dev_..."}` | `origin: "remote"`, the PC is asked to join |

Answer `201`:
`{session_id, ticket, ws_url, expires_in: 60, origin, free_seconds_left, credits, credits_per_minute}`.
Open `ws_url` (it already carries `?ticket=`) within 60 s. A ticket works once.

Errors: `401` sign in again; `402 out_of_credits`, meaning no free minutes and no credits; `404`
for an unknown computer; `409 offline`; `429`; `503 talk_not_ready`, meaning `GEMINI_API_KEY` is
not set.

A new session for a computer ends any session it already had.

**Remote sessions.** The PC's relay socket (`/device`) receives
`{"type":"talk_join","session_id","ticket","ws_url","origin":"remote"}`. The app opens
`ws_url?ticket=<ticket>` as the **computer** side. If it doesn't join within `TALK_JOIN_WAIT_MS`
(default 5 s), the server drives the PC through its MCP tools instead, with a screenshot after each
step and every 3 s. That path is slower, but it works with today's app. An app whose socket is
already open but whose `hello` hasn't come yet (it sends it once its engine is up) gets up to
`TALK_JOIN_HELLO_WAIT_MS` more (default 10 s); if that socket closes, the MCP path starts at once.

Apps from 0.1.6 say in their relay `status` frame whether Talk mode is on (`"talk": true|false`).
When it's off the app would turn the join down, so the server sends no `talk_join` and doesn't wait:
it drives the PC through MCP at once. The phone's `ready` then carries `"mcp_reason":"talk_off"`
(or `"no_join"` when an app didn't join in time), and the phone page suggests turning Talk mode on
in the app for faster steps. Older apps don't send `talk`, so the server waits for them as before.

Other endpoints:
- `GET /v1/talk` returns availability, the model, the countdown length and the allowance.
- `GET /v1/talk/sessions` lists sessions.
- `GET /v1/talk/sessions/:id?after=` returns the text log.
- `POST /v1/talk/sessions/:id/stop` ends a session.

A device token only sees its own computer's sessions.

## The socket

Text frames are JSON. Binary frames are media, and their first byte is a tag:

| Tag | Direction | Content |
|---|---|---|
| `0x01` | up (voice side) | mic: 16-bit LE mono PCM, 16 kHz. About 100 ms per frame is a good size. |
| `0x02` | up (computer side) | screen frame, JPEG, about 1 per second. Faster frames are dropped. |
| `0x03` | up (voice side) | webcam frame, JPEG. Dropped from a computer-only side: a PC that joined a session started from a phone keeps its mic and camera off, and the server ignores both from it. |
| `0x11` | down (voice side) | spoken reply, 16-bit LE mono PCM, 24 kHz. Only sent when spoken replies are on. |

### Client to server

- **`hello`**: send this first, within 15 s.
  `{"type":"hello","app_version","actions":[ActionDecl...],"screen":{"width","height","scale"},"spoken_replies":false,"input":"open_mic"|"push_to_talk","timezone","locale","mic_rate":48000,"mic_channels":2}`.
  - 16 kHz mono mic audio is best. If the mic runs at another rate or channel count, say so with
    `mic_rate` and `mic_channels`, and the server converts it.
  - The computer side lists its local `actions`. If it doesn't, the server uses the default list in
    `src/talk/protocol.ts`: `click`, `type_text`, `press_keys`, `scroll`, `open_app`, `zoom_screen`,
    `screenshot_attach`, `record_clip`, `show_card`, `cursor_caption`, `annotate` and `clear_overlay`.
  - `ActionDecl` is `{name, description, parameters (JSON Schema), kind: "act"|"overlay"|"capture", risky}`.
    `overlay` actions only draw on screen. `risky: true` means the app knows the action sends,
    posts, pays or deletes.
- **`text`**: `{"type":"text","text"}`, something the person typed.
- **`activity`**: `{"type":"activity","state":"start"|"end"}`, push-to-talk key down or up. Only from the side that is heard, and only when its `hello` said `"input":"push_to_talk"`; others are ignored (Gemini refuses the marks while it detects speech by itself).
- **`ui_tree`**: `{"type":"ui_tree","window","tree"}`, a UI Automation snapshot of the focused
  window. The model reads it with `get_ui_tree`. Send it when focus changes, and keep it under
  about 200 KB.
- **`action_result`**: `{"type":"action_result","id","ok","status":"done"|"failed"|"cancelled"|"paused","text","image","image_mime"}`.
  `image` is optional base64, for example a close-up crop.
- **`paused`**: `{"type":"paused","paused":true|false}`. The person is using the mouse or
  keyboard right now. Listening and video carry on; only actions are held (answered with
  `status:"paused"`).
- **`cancel_action`**: `{"type":"cancel_action","id"}`. Phone or browser only, to stop a
  countdown.
- **`stop`** and **`ping`**.

### Server to client

- **`ready`**: `{session_id, role:"both"|"voice"|"computer", model, computer:"app"|"mcp", credits, free_seconds_left, spoken_replies}`
- **`action`**: `{id, name, args, caption?, countdown_s?}`, sent to the computer side.
  - Run it locally and answer with `action_result` carrying the same `id`.
  - x/y are pixels of the latest `0x02` frame (primary screen for now).
  - A checked step may wait up to 5 minutes for its result, so the owner's local "ask me first" rule
    can hold it after the countdown.
  - With `countdown_s`, show the countdown card ("About to send ... 3, 2, 1") first. Cancel it if
    the person says stop or moves the mouse, and answer `status:"cancelled"`.
  - `args.caption` is the cursor label. `args.effect` says what the step sends; you can show it on
    the countdown card.
- **`cancel_action`**: `{id}`. Gemini withdrew a call. Don't run it, or stop it.
- **`overlay`**: `{op, args}`, where `op` is the overlay action's name (`show_card`,
  `cursor_caption`, `annotate`, `clear_overlay`). Phones and browsers get `show_card` too.
- **`transcript`**: `{who:"you"|"ai", text, final}`. For the AI side, show the text on screen,
  especially when spoken replies are off.
- **`interrupted`**: the person talked over the reply. Stop playing audio.
- **`check`**: `{id, state:"checking"|"approved"|"blocked", action, reason}`, from the careful check.
- **`countdown`**: `{id, action, seconds}`. MCP path only, sent to the voice side.
- **`rules`**: `{rules:[{id, when, then}]}`, the session voice rules. Show them on the overlay.
- **`task`**: `{task_id, status, note}`, progress of a handed-off task.
- **`paused`**, **`usage`** `{speech_seconds, credits_used, free_seconds_left}` (every 10 s),
  **`error`** `{code, message}`, **`ended`** `{reason, message?}`, and **`pong`**.

## What the model gets

- Every computer action, plus `effect` (`none`/`send`/`post`/`pay`/`submit`/`delete`) and
  `caption` on `act` actions.
- Server tools: `get_ui_tree` (app only), `hand_off_task`, `task_status`, `cancel_task`,
  `set_session_rule`, `clear_session_rules` and `end_session`.

**Risky steps.** A step is checked when any of these is true:
- the declaration says `risky`, or the action's name reads like a send (`send_chat`, `pai_email`, ...);
- `effect` is anything but `none`;
- a named target (`element`/`target`/`label`) reads like Send, Post, Pay, Buy, Delete, Submit,
  Publish or Transfer.

The checker gets the recent transcript, the session rules, the action and the latest frame. If it
blocks the step, the model is told why and the step is not run. If it approves, the step runs with
`countdown_s = TALK_COUNTDOWN_S` (default 3). If no checker can run, the step is blocked. Admin and
UAC prompts still go through the owner approvals (§8).

**Hand-off.** `hand_off_task` starts an "Ask person.ai" task (`/v1/tasks`) on the same computer.
While it runs, Talk refuses `act` actions until the person cancels it. When it finishes, the model
is told and tells the person.

## Metering

- Speech seconds: mic audio louder than an RMS of 0.015. Silence on an open mic costs nothing.
- The first `TALK_FREE_MINUTES_PER_MONTH` minutes (default 30, calendar month, UTC) are free.
  After that, `TALK_CREDITS_PER_MINUTE` applies (default 3, proposed until cost is measured).
- Checks are charged like agent steps: model cost × `CREDIT_MARKUP`.
- Gemini token use, by modality, and an estimated cost (`GEMINI_LIVE_PRICES_JSON`, not confirmed)
  are kept on `talk_sessions` to measure the real cost per minute.
- A session ends when the free minutes and the credits are both used up, or after
  `TALK_MAX_MINUTES`.

## Settings

| Setting | Default |
|---|---|
| `GEMINI_API_KEY` | required for Talk |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` |
| `GEMINI_LIVE_VOICE` | (model default) |
| `TALK_COUNTDOWN_S` | `3` |
| `TALK_JOIN_WAIT_MS` | `5000` |
| `TALK_JOIN_HELLO_WAIT_MS` | `10000` (extra wait for an app that connected but is still starting) |
| `TALK_RESUME_GRACE_S` | `60` (how long a phone session waits for a dropped phone) |
| `TALK_FREE_MINUTES_PER_MONTH` | `30` |
| `TALK_CREDITS_PER_MINUTE` | `3` |
| `TALK_MAX_MINUTES` | `120` |
| `ANTHROPIC_API_KEY` | recommended: puts Claude first as the checker |

Sessions live in the memory of the server copy that created them. Running several copies needs
sticky routing for `/v1/talk/ws` (staging and the Render test server each run one copy).


## Speed, accuracy, phone remote and memory (2026-12-16)

**Speed setting.** The voice side's `hello` may carry `speed`: `careful`, `normal` (default) or
`fast`. It changes how often screen frames are taken (`ready.frame_ms`: 1000, 700 or 350 ms; the app
should also send a frame right after each action), the countdown before a risky step (careful
`TALK_COUNTDOWN_S`+2, fast at most 2 s, never 0 unless the countdown is off), and how the model works
(careful says each step first; fast batches and talks less). Price is the same for every speed.

**`do_steps`.** A server tool that runs up to 10 computer actions in a row
(`{steps:[{action, element|x|y|text|keys|target|direction|amount|button|double|effect|caption, wait_ms, args_json}]}`).
Each step goes out as a normal `action` with id `<call id>.<n>`, risky steps inside are checked and
counted down as usual, and it stops at the first step that doesn't finish.

**Enter sends.** `press_keys` with Enter or Ctrl+Enter (not Shift+Enter) while the focused window
(from `ui_tree.window`, or the step's `window`/`target`) is a chat or mail app is treated as a send:
checked first, then counted down. More target words count as risky (Buy now, Place order, Confirm
payment, Empty trash, Discard, Delete forever, Wire).

**Phone or browser (`origin: "remote"`).**
- Screen view: the PC's frames go down to the voice side as binary `0x12` (JPEG, or PNG on the MCP
  path), at most about twice a second. `hello.view:false` or `{"type":"view","on":false}` turns it off.
- Tap to approve (default on, `hello.tap_approve:false` to use the countdown instead): after the check
  approves a risky step, the voice side gets
  `{"type":"confirm","id","action","title","effect","reason","timeout_s":90}` and the step waits for
  `{"type":"approve_action","id"}` or `{"type":"cancel_action","id"}`. No answer in 90 s = not done.
  The app on the PC still shows its own countdown after the tap, for anyone sitting there.
- Tap to point: `{"type":"point","x","y"}` in pixels of the last `0x12` frame. The model is told where
  the person pointed, and the PC's overlay draws a circle there.
- `/remote` on this server is a ready-made phone page (installable) that does all of this. The website
  opens it as `/remote#token=<user token>`; on the test server it uses the console's sign-in.

**Standing instructions and memory** (per computer). `GET /v1/devices/:id/profile`,
`PUT /v1/devices/:id/instructions {instructions}`, `POST /v1/devices/:id/memories {text}`,
`DELETE /v1/devices/:id/memories/:mid`, `DELETE /v1/devices/:id/memories` (reset). A user token
reaches any of the account's computers; a device token reaches only its own (`:id` may be `me`).
Talk puts them in the live model's instructions and adds the tools `remember {fact}` and
`forget {about}`; `ready.profile` says what was loaded, and `{"type":"memory","op","text","count"}`
goes out when something is saved or forgotten. The hosted agent gets them with the computer's
briefing, and outside AIs get them appended to the MCP `initialize` instructions.

**Replay.** `/replay?talk=<id>` or `/replay?task=<id>` plays back the text log step by step (what was
said, checked, approved and done). New log kinds: `steps`, `tap`, `point`, `memory`.

**Timings.** `action` events carry `ms` (time on the PC, countdown included), `check` and `tap`
events carry `ms` (time the check or the tap took). When a session ends it logs `speed`:
`{computer, speed, steps, step_median_ms, step_p90_ms, checks, check_median_ms}` (plain, non-risky
steps only). The replay shows them.

**A phone that drops its connection (remote sessions).** Closing the voice socket without `stop`
(lock screen, Wi-Fi to cellular) no longer ends the session: the AI is told the phone is away, risky
steps keep waiting for the tap, and the session waits `TALK_RESUME_GRACE_S`, then ends with
`phone_gone`. The phone gets back in with `POST /v1/talk/sessions/:id/resume` (user token of the
account) -> `{session_id, ticket, ws_url}`, then `hello` again; the answer is `ready` with
`resumed: true`, followed by any `confirm` still waiting, the session rules and the latest screen
frame. A resume request closes any voice socket the server still holds for that session (a dropped
network often leaves it half-open). 404/409 = the session ended. `/remote` does this by itself for
about a minute, and sends `stop` when the page is closed or reloaded. New log kinds: `phone_away`,
`phone_back`.

**Approvals and notifications on the phone.** `/remote` also lists every approval waiting on any of
the account's computers (`GET /v1/approvals`, decided with `POST /v1/approvals/:id/decide`), and can
turn on phone notifications for them and for hosted tasks: see docs/push.md.
