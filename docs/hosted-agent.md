# Hosted agent ("the brain")

The person asks for something ("send 'running late' in #design-team on Slack"). The orchestrator
runs it on their computer through the same MCP path outside AI apps use, with its own key
("person.ai assistant"), so the computer applies the same rules, approvals and evidence log.

## Roles and models (src/agent/router.ts)

CheaperInference (`CHEAP_INFERENCE` = its ci_live_ key) is the first choice for every role. Every
request carries `zdr: true` (zero data retention), because screenshots of the person's computer
go through it. Claude models use its Anthropic-compatible Messages endpoint; others its Chat
Completions endpoint. Its model list (`GET /v1/models?zdr=true`, refreshed hourly) decides which
of the choices below exist; unlisted ones are skipped. Its catalog prices are used when listed,
otherwise list prices (it never charges above list).

| Role | Does | Order |
|---|---|---|
| classifier | rates the task easy or hard from its wording (unclear = hard) | CI gpt-5.6-luna, deepseek-v4.1-flash, claude-haiku-5.5; direct claude-haiku-5-5 |
| planner | one plan per task: steps, exact targets, risky actions, success criteria | CI claude-opus-5.5, claude-sonnet-5.5, claude-opus-4.8, gpt-5.6-sol; direct claude-opus-5-5 |
| actor_easy | acts on easy tasks with a screenshot each turn | CI gemini-3.8-flash, glm-5.3-flash, gpt-5.6-luna, deepseek-v4.1-flash |
| actor | acts on hard tasks, and takes over an easy one after 2 failed steps in a row or any checker rejection | CI claude-sonnet-5.5, claude-sonnet-5, gemini-3.8-flash, gpt-5.6-terra; direct claude-sonnet-5-5 |
| checker | confirms the target before anything is sent/paid/deleted/published/submitted, and confirms "done" | same as planner |
| summarizer | short note to the person | CI claude-haiku-5.5, gpt-5.6-luna, deepseek-v4.1-flash, claude-sonnet-5.5; direct claude-haiku-5-5 |

Planning and checking always stay on the strong models: they run a few times per task and are
what catch mistakes like the wrong chat. If no cheap model can go on, the task also moves up.

Direct Anthropic (`ANTHROPIC_API_KEY`) is the last resort when set. Direct OpenAI is not in the
defaults: OpenAI calls have to come from one fixed IP through a proxy, which this server doesn't
have. If a call fails or the model declines, the next choice is tried. Change the lists with
`AGENT_MODELS_JSON` and prices with `AGENT_PRICES_JSON` (US dollars per million tokens).

CheaperInference refuses requests over 4.5 MB (and its image uploads are off under zero
retention), so before the actor's conversation passes `AGENT_MAX_REQUEST_BYTES` (3.2 MB) it
starts over from a recap of the steps so far and the latest screen.

## The send check

The actor must call `check_before_acting` (action + exact target as shown on screen) before
anything that sends, posts, pays, deletes, publishes or submits. The orchestrator also holds any
tool call that looks like one (Enter key, a "Send" button, `pai_email` send, ...) until a check
passed in the last two steps. The checker sees a fresh screenshot and the plan's targets and
refuses near misses (a different channel, a DM instead of a channel).

The actor may put the send in the same turn right after `check_before_acting` (one model turn
fewer). If the check says no, the rest of that turn is skipped.

`done` is accepted only after the checker confirms it on a fresh screenshot.

## The person's own work

Planner, actor and both checks treat what the person already has going (an unsent draft in the
message box, unsaved work, a half-filled form, an open dialog) as theirs: set it aside, do the
task, put it back exactly as it was, never send, submit or discard it. The target check refuses a
send that would include an earlier draft; the final check isn't done until the draft is back.

## Credits

1 credit = 1 US cent at customer prices. Each model call is priced from its token usage
(input, output, cache reads and writes) x `CREDIT_MARKUP` (default 2) and written to
`credit_ledger` as it happens. A task stops when the balance hits 0 or the task uses
`AGENT_MAX_CREDITS_PER_TASK` (default 300). Test servers give the test account
`TEST_WELCOME_CREDITS` (default 500) once.

## API (user token)

- `POST /v1/tasks {device_id, prompt}` → 202 task. 402 out of credits, 409 busy/offline, 503 no model keys.
- `GET /v1/tasks`, `GET /v1/tasks/:id?after=<event id>` (task + step events), `POST /v1/tasks/:id/cancel`
- `GET /v1/credits`, `GET /v1/agent` (ready, models per role)

Events never hold screenshots or typed text: tool names, outcomes, check verdicts, model and credits.

## Limits of this first version

- One server copy runs a task in memory; a restart marks running tasks failed.
- One task per computer at a time.
- Not yet: learning which models do best per kind of task, SMS (Sendblue) entry, per-task budgets set by the person.
