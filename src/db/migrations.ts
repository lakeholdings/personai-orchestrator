/**
 * Database migrations, applied in order, each once. Never edit one that has shipped:
 * add a new entry. Keep each change backward compatible with the previous release,
 * because a rollback only switches the image back, never the schema.
 */
export const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_init",
    sql: `
create table accounts (
  id text primary key,
  email text not null,
  display_name text,
  status text not null default 'active' check (status in ('active','suspended','deleted')),
  stripe_customer_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table entitlements (
  account_id text primary key references accounts(id) on delete cascade,
  plan text not null default '',
  status text not null default 'none'
    check (status in ('trialing','active','past_due','unpaid','canceled','none')),
  current_period_start timestamptz,
  current_period_end timestamptz,
  grace_ends_at timestamptz,
  cancel_at_period_end boolean not null default false,
  computers_allowed int not null default 1,
  hosted_ai jsonb not null default '{}'::jsonb,
  byok_allowed boolean not null default false,
  max_file_mb int not null default 512,
  source_event_at timestamptz not null,
  updated_at timestamptz not null default now()
);

-- A computer waiting to be linked ("TV sign-in"). Only a hash of the poll token is kept.
create table device_links (
  poll_token_sha256 text primary key,
  user_code text not null unique,
  device_name text not null,
  os text not null,
  os_version text not null,
  app_version text not null,
  status text not null default 'pending' check (status in ('pending','approved','denied','delivered')),
  account_id text references accounts(id) on delete cascade,
  approved_name text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table devices (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  name text not null,
  token_sha256 text not null unique,
  os text not null default '',
  os_version text not null default '',
  app_version text not null default '',
  created_at timestamptz not null default now(),
  unlinked_at timestamptz,
  last_seen_at timestamptz,
  last_status jsonb,
  last_jobs jsonb,
  jobs_as_of timestamptz
);
create index devices_account on devices(account_id) where unlinked_at is null;

create table api_keys (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  name text not null,
  prefix text not null,
  sha256 text not null unique,
  scopes text[] not null,
  allowed_clients text[] not null default '{}',
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index api_keys_device on api_keys(device_id);

-- Which AI apps (and from where) have used a key: "new app connected".
create table key_clients (
  key_id text not null references api_keys(id) on delete cascade,
  client_name text not null,
  ip text not null default '',
  first_seen_at timestamptz not null default now(),
  primary key (key_id, client_name, ip)
);

-- Short-lived tokens Replit mints for a signed-in person's browser or phone.
create table user_tokens (
  token_sha256 text primary key,
  account_id text not null references accounts(id) on delete cascade,
  session_id text not null,
  scopes text[] not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index user_tokens_session on user_tokens(session_id);

create table notifications (
  id text primary key,
  account_id text references accounts(id) on delete cascade,  -- null = everyone
  device_id text references devices(id) on delete cascade,     -- null = every computer of the account
  body jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);

-- Internal API idempotency: the first answer to a key is replayed for 24 h.
create table idempotency (
  key text primary key,
  fingerprint text not null,
  status int not null,
  body jsonb,
  created_at timestamptz not null default now()
);

-- The usage ledger. Append-only; billing reads from here.
create table usage_events (
  id bigserial primary key,
  at timestamptz not null default now(),
  account_id text not null,
  device_id text,
  key_id text,
  kind text not null,          -- mcp_session | tool_call | mcp_request
  tool text,
  outcome text,                -- ok | error | refused | timeout | offline
  bytes_in int not null default 0,
  bytes_out int not null default 0,
  duration_ms int,
  client text
);
create index usage_events_account_at on usage_events(account_id, at);

-- Tool activity the PC uploads when the owner turned it on (names and outcomes only).
create table activity (
  id bigserial primary key,
  device_id text not null references devices(id) on delete cascade,
  at timestamptz not null,
  key_id text,
  client text,
  tool text not null,
  outcome text not null,
  reason text,
  duration_ms int
);
create index activity_device_at on activity(device_id, at);
`,
  },
  {
    id: "002_app_releases",
    sql: `
-- Desktop app releases (api-contracts §25). The newest published one is offered to every PC.
create table app_releases (
  version text primary key,
  major int not null, minor int not null, patch int not null,
  installer_url text not null,
  sha256 text not null,
  size bigint not null,
  needs_admin boolean not null default false,
  release_notes_url text,
  min_supported_version text,
  required boolean not null default false,
  rollout_percent int not null default 100 check (rollout_percent between 0 and 100),
  paused boolean not null default false,
  paused_reason text,
  published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- What each PC says happened when it tried an update. Nothing personal.
create table app_update_reports (
  id bigserial primary key,
  device_id text not null references devices(id) on delete cascade,
  from_version text not null,
  to_version text not null,
  result text not null check (result in ('updated','rolled_back','failed')),
  detail text,
  at timestamptz not null,
  received_at timestamptz not null default now()
);
create index app_update_reports_to on app_update_reports(to_version, result);
`,
  },
  {
    id: "003_oauth",
    sql: `
-- AI apps that registered themselves (OAuth dynamic client registration).
create table oauth_clients (
  client_id text primary key,
  client_name text,
  redirect_uris jsonb not null,
  created_at timestamptz not null default now()
);
-- Sign-in codes: hashed, one use, 10 minutes.
create table oauth_codes (
  code_sha256 text primary key,
  client_id text not null references oauth_clients(client_id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);
-- Refresh tokens, hashed; each points at the key it was issued with and is used once.
create table oauth_refresh (
  token_sha256 text primary key,
  client_id text not null references oauth_clients(client_id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  key_id text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
`,
  },
  {
    id: "004_test_saved_connections",
    sql: `
-- TEST SERVERS ONLY (TEST_MODE=1): keys kept readable so the test page can show a connection again.
-- Production never writes here; real keys are only ever stored hashed.
create table test_saved_connections (
  key_id text primary key references api_keys(id) on delete cascade,
  label text not null,
  key_plain text not null,
  created_at timestamptz not null default now()
);
`,
  },
  {
    id: "005_agent",
    sql: `
-- Credits: 1 credit = 1 US cent at customer prices. Grants are positive, model use is negative.
create table credit_ledger (
  id bigserial primary key,
  account_id text not null references accounts(id) on delete cascade,
  credits numeric(14,4) not null,
  kind text not null,              -- grant | purchase | model_use | refund | adjustment
  ref text,                        -- task id, grant reason, purchase id
  cost_usd numeric(14,6),          -- what the model call cost us, for model_use
  model text,
  created_at timestamptz not null default now(),
  unique (account_id, kind, ref)
);
create index credit_ledger_account on credit_ledger(account_id, created_at);

-- Tasks the hosted agent runs on a computer.
create table agent_tasks (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  prompt text not null,
  status text not null,            -- queued | running | waiting_for_you | done | failed | cancelled
  plan jsonb,
  summary text,
  error text,
  credits_used numeric(14,4) not null default 0,
  steps int not null default 0,
  pc_task_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
create index agent_tasks_account on agent_tasks(account_id, created_at desc);

-- What happened, step by step. Never screenshots or what was typed: names, outcomes, notes.
create table agent_task_events (
  id bigserial primary key,
  task_id text not null references agent_tasks(id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null,
  data jsonb not null default '{}'::jsonb
);
create index agent_task_events_task on agent_task_events(task_id, id);
`,
  },
  {
    id: "006_approvals",
    sql: `
-- The owner's yes/no before admin actions and "are you sure?" actions (api-contracts.md §8).
-- The picture is dropped once decided or expired.
create table approvals (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  kind text not null,
  nonce text not null,
  action_sha256 text not null,
  title text not null,
  command text,
  prompt_text text,
  category text,
  target text,
  win text,
  image text,
  image_mime text,
  key_id text not null,
  client text not null,
  task_id text,
  expires_at bigint not null,
  state text not null,
  decision jsonb,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index approvals_account on approvals(account_id, state, created_at desc);
`,
  },
  {
    id: "007_usage_reason",
    sql: `
-- Why a call was refused or failed (the computer's refusal code, never screen contents), and
-- which MCP session kind it used, so diagnostics survive restarts.
alter table usage_events add column if not exists reason text;
alter table usage_events add column if not exists session text;
`,
  },
  {
    id: "008_talk",
    sql: `
-- Talk mode sessions (live voice + screen). Audio and frames are never stored: only the text
-- transcript and the action log, like the activity log on the PC.
create table talk_sessions (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  device_id text not null references devices(id) on delete cascade,
  origin text not null,               -- app (on the PC itself) | remote (phone or browser)
  computer text,                      -- app | mcp
  model text not null,
  status text not null default 'live', -- live | ended
  speech_seconds numeric(12,2) not null default 0,
  billed_seconds numeric(12,2) not null default 0,
  credits_used numeric(14,4) not null default 0,
  tokens jsonb not null default '{}'::jsonb,
  cost_usd numeric(14,6) not null default 0,
  end_reason text,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create index talk_sessions_account on talk_sessions(account_id, started_at desc);
create table talk_events (
  id bigserial primary key,
  session_id text not null references talk_sessions(id) on delete cascade,
  kind text not null,
  data jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index talk_events_session on talk_events(session_id, id);
`,
  },
  {
    id: "009_device_profile",
    sql: `
-- Standing instructions and memory per computer ("use Outlook, not Gmail"). The person sees,
-- edits and resets them; every AI path (Talk, the hosted agent, outside AIs over MCP) reads them.
create table device_profiles (
  device_id text primary key references devices(id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  instructions text not null default '',
  updated_at timestamptz not null default now()
);
create table device_memories (
  id text primary key,
  device_id text not null references devices(id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  text text not null,
  source text not null,               -- talk | agent | person
  created_at timestamptz not null default now()
);
create index device_memories_device on device_memories(device_id, created_at);
`,
  },
  {
    id: "010_sms",
    sql: `
-- SMS requests (Sendblue). A phone number belongs to one account once its owner confirms a code.
create table sms_senders (
  phone text primary key,                 -- E.164
  account_id text not null references accounts(id) on delete cascade,
  verified_at timestamptz,
  code_sha256 text,
  code_expires_at timestamptz,
  attempts int not null default 0,
  device_id text references devices(id) on delete set null,  -- the PC this phone's requests go to
  pending_prompt text,                    -- a request waiting for the person to pick a PC
  created_at timestamptz not null default now()
);
create index sms_senders_account on sms_senders(account_id);
-- Inbound message ids already handled, so a webhook retry never starts a task twice.
create table sms_inbound (
  message_handle text primary key,
  at timestamptz not null default now()
);
`,
  },
  {
    id: "011_freemium_billing",
    sql: `
-- Freemium credits (2026-12-14): how many tasks may run at once across the account, and the
-- auto-refill settings Replit sends with entitlements.
alter table entitlements add column concurrent_tasks int not null default 1;
alter table entitlements add column auto_refill jsonb not null default '{}'::jsonb;
-- A credit posted by the website (credit_id) counts once, whatever its reason.
create unique index credit_ledger_credit_once on credit_ledger(account_id, ref) where kind <> 'model_use';
-- When the last credits_low event went out, so a balance hovering under the line sends one, not hundreds.
create table credit_alerts (
  account_id text primary key references accounts(id) on delete cascade,
  low_sent_at timestamptz
);
`,
  },
  {
    id: "012_orgs",
    sql: `
-- Organizations (enterprise fleets). An organization is a tenant: it has its own account row
-- with the same id, so every computer, key, task, usage row and credit it owns is scoped by that
-- account id like any other account. People reach it through their membership.
create table orgs (
  id text primary key references accounts(id) on delete cascade,
  name text not null,
  created_by text not null,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create table org_members (
  org_id text not null references orgs(id) on delete cascade,
  account_id text not null references accounts(id) on delete cascade,
  role text not null check (role in ('owner','admin','member')),
  added_by text,
  added_at timestamptz not null default now(),
  removed_at timestamptz,
  primary key (org_id, account_id)
);
create index org_members_account on org_members(account_id) where removed_at is null;
-- A user token that acts for an organization: account_id is the org, via_account the person.
-- It stops working the moment that person is removed from the org.
alter table user_tokens add column if not exists via_account text;
alter table user_tokens add column if not exists org_id text;
-- Fleet enrollment: a PC presents one of these (silent install) and joins the org. Hashed only.
create table enrollment_tokens (
  id text primary key,
  org_id text not null references orgs(id) on delete cascade,
  token_sha256 text not null unique,
  prefix text not null,
  label text not null,
  max_uses int,
  uses int not null default 0,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index enrollment_tokens_org on enrollment_tokens(org_id, created_at desc);
-- A stable id the PC sends (a hash of its Windows MachineGuid), so a repeat install reuses the
-- same computer instead of adding a duplicate.
alter table devices add column if not exists machine_id text;
alter table devices add column if not exists enrolled_via text;
create unique index devices_account_machine on devices(account_id, machine_id)
  where unlinked_at is null and machine_id is not null;
`,
  },
  {
    id: "013_mcp_billing_phone",
    sql: `
-- Outside-AI tool calls per account per month (UTC), for 1,000 free then 1 credit per 10.
create table mcp_action_counts (
  account_id text not null references accounts(id) on delete cascade,
  month text not null,                -- yyyymm
  n int not null default 0,
  primary key (account_id, month)
);
-- Phone verification the website asks for (welcome bonus). Only a hash of the code is kept.
create table phone_verifications (
  phone text not null,                -- E.164
  account_id text not null references accounts(id) on delete cascade,
  code_sha256 text,
  expires_at timestamptz,
  attempts int not null default 0,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (phone, account_id)
);
-- One welcome bonus per phone number, ever, whichever account asks.
create table welcome_grants (
  phone_sha256 text primary key,
  account_id text not null,
  at timestamptz not null default now()
);
`,
  },
  {
    id: "014_org_audit_webhooks",
    sql: `
-- What people and the system did to an organization (members, keys, enrollment, approvals, tasks).
-- Names and outcomes only: never prompts, typed text, commands or pictures.
create table org_audit (
  id bigserial primary key,
  org_id text not null references orgs(id) on delete cascade,
  at timestamptz not null default now(),
  event_id text not null unique,
  type text not null,
  actor text,                    -- a person's account id, a key id, "system"
  device_id text,
  data jsonb not null default '{}'::jsonb
);
create index org_audit_org_at on org_audit(org_id, at);
-- Webhook endpoints an organization registered. The signing secret has to be kept to sign with.
create table org_webhooks (
  id text primary key,
  org_id text not null references orgs(id) on delete cascade,
  url text not null,
  secret text not null,
  events text[] not null default '{}',   -- empty = every event
  created_by text not null,
  created_at timestamptz not null default now(),
  disabled_at timestamptz
);
create index org_webhooks_org on org_webhooks(org_id);
-- One row per event per endpoint. Retries reuse the same event id so receivers can drop duplicates.
create table webhook_deliveries (
  id bigserial primary key,
  webhook_id text not null references org_webhooks(id) on delete cascade,
  event_id text not null,
  type text not null,
  body text not null,
  attempts int not null default 0,
  status text not null default 'pending' check (status in ('pending','delivered','failed')),
  next_attempt_at timestamptz not null default now(),
  last_status int,
  last_error text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (webhook_id, event_id)
);
create index webhook_deliveries_due on webhook_deliveries(next_attempt_at) where status = 'pending';
`,
  },
  {
    id: "015_org_sso",
    sql: `
-- Single sign-on (OpenID Connect) per organization. The client secret is kept to talk to the
-- identity provider. Members sign in with the provider and must still be active members.
create table org_sso (
  org_id text primary key references orgs(id) on delete cascade,
  issuer text not null,
  client_id text not null,
  client_secret text not null,
  email_domains text[] not null default '{}',
  required boolean not null default false,
  updated_by text not null,
  updated_at timestamptz not null default now()
);
-- Sign-ins in flight: one use, 10 minutes.
create table sso_states (
  state_sha256 text primary key,
  org_id text not null references orgs(id) on delete cascade,
  nonce text not null,
  code_verifier text not null,
  expires_at timestamptz not null
);
`,
  },
  {
    id: "016_task_routing",
    sql: `
-- What each hosted-agent task was and which model acted, so the router can learn which actor model
-- does best per kind of task (adaptive routing). No prompt text here.
alter table agent_tasks add column if not exists task_type text;
alter table agent_tasks add column if not exists difficulty text;
alter table agent_tasks add column if not exists actor_model text;
alter table agent_tasks add column if not exists escalated boolean not null default false;
create index if not exists agent_tasks_routing on agent_tasks(task_type, difficulty, created_at) where actor_model is not null;
`,
  },
  {
    id: "017_push_subscriptions",
    sql: `
-- Phone notifications (Web Push): one row per browser that turned them on. The endpoint and keys
-- come from the browser; payloads are encrypted to the browser's key (RFC 8291).
create table push_subscriptions (
  id text primary key,
  account_id text not null references accounts(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  label text,
  -- Approvals go only to browsers signed in by someone who may decide them.
  can_approve boolean not null default false,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  failures int not null default 0
);
create index push_subscriptions_account on push_subscriptions(account_id);
`,
  },
  {
    id: "018_org_provider_keys",
    sql: `
-- Bring your own AI keys (enterprise, 50+ computers): an organization's own provider keys, used
-- for the single-step actor calls only. Keys are sealed with AES-256-GCM; only the last 4 show.
create table org_provider_keys (
  account_id text not null references accounts(id) on delete cascade,
  provider text not null check (provider in ('anthropic','openai','gemini')),
  key_sealed text not null,
  key_hint text not null,
  model text not null,
  status text not null default 'active' check (status in ('active','unverified','rejected')),
  last_error text,
  last_used_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, provider)
);
`,
  },
];
