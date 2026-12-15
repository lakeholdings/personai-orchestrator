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
step and every 3 s. That path is slower, but it works with today's app.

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
| `0x03` | up | webcam frame, JPEG |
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
- **`activity`**: `{"type":"activity","state":"start"|"end"}`, push-to-talk key down or up.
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
| `TALK_FREE_MINUTES_PER_MONTH` | `30` |
| `TALK_CREDITS_PER_MINUTE` | `3` |
| `TALK_MAX_MINUTES` | `120` |
| `ANTHROPIC_API_KEY` | recommended: puts Claude first as the checker |

Sessions live in the memory of the server copy that created them. Running several copies needs
sticky routing for `/v1/talk/ws` (staging and the Render test server each run one copy).
