# Hosted agent ("the brain")

The person asks for something ("send 'running late' in #design-team on Slack"). The orchestrator
runs it on their computer through the same MCP path outside AI apps use, with its own key
("person.ai assistant"), so the computer applies the same rules, approvals and evidence log.

## Roles and models (src/agent/router.ts)

| Role | Does | Default models, in order |
|---|---|---|
| planner | one plan per task: steps, exact targets, risky actions, success criteria | claude-opus-5-5, gpt-6.2-sol, gemini-3.8-flash |
| actor | acts step by step with a screenshot each turn | claude-sonnet-5-5, gpt-6.2-sol, gemini-3.8-flash |
| checker | confirms the target before anything is sent/paid/deleted/published/submitted, and confirms "done" | claude-opus-5-5, gpt-6.2-sol, gemini-3.8-flash |
| summarizer | short note to the person | claude-haiku-5-5, gpt-6-luna, gemini-3.5-flash-lite |

A provider is used only if its key is set: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`.
If a call fails or the model declines, the next one in the list is tried. Change the lists with
`AGENT_MODELS_JSON` and prices with `AGENT_PRICES_JSON` (US dollars per million tokens). Gemini
prices in the defaults are placeholders until checked against Google's price page.

## The send check

The actor must call `check_before_acting` (action + exact target as shown on screen) before
anything that sends, posts, pays, deletes, publishes or submits. The orchestrator also holds any
tool call that looks like one (Enter key, a "Send" button, `pai_email` send, ...) until a check
passed in the last two steps. The checker sees a fresh screenshot and the plan's targets and
refuses near misses (a different channel, a DM instead of a channel).

`done` is accepted only after the checker confirms it on a fresh screenshot.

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
