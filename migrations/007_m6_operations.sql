-- M6 Operations: alerts, cases, decisions, replies, contests, exceptions and the instructions sent to M7.
-- Meals, customers, cooks and riders are ids from M2..M5 (no foreign keys across modules).
create schema m6;

create table m6.alert (
  id uuid primary key default gen_random_uuid(),
  cause_key text not null unique,            -- one alert per cause (M6-EC-12)
  kind text not null, reference text not null, group_ref text not null,
  state text not null default 'open' check (state in ('open','acknowledged','resolved')),
  raised_at timestamptz not null, repeats int not null default 0, last_repeat_at timestamptz,
  acknowledged_by uuid, acknowledged_at timestamptz, resolved_by uuid, resolved_at timestamptz, note text,
  escalated_to uuid, escalated_at timestamptz, waiting_alerted boolean not null default false,
  not_delivered boolean not null default false
);
create index on m6.alert (state, raised_at);
create index on m6.alert (group_ref);

create table m6.report_case (
  id uuid primary key default gen_random_uuid(),
  meal_day_id uuid not null, subscription_id uuid not null, customer_id uuid not null, day date not null,
  cook_id uuid, rider_id uuid,
  report_types text[] not null, photo_refs text[] not null, diet_issue boolean not null default false,
  reported_at timestamptz not null, report_key text not null unique,
  in_window boolean not null,
  state text not null check (state in ('awaiting_acceptance','remedied','decided','under_review','final','closed_refused','linked')),
  remedy text, remedy_reason text, safety boolean not null default false,
  linked_to uuid references m6.report_case(id),
  evidence jsonb not null,                   -- delivery record and allocation at report time (M6-FR-03)
  current_decision bigint, decided_at timestamptz,
  replies_asked_at timestamptz, wait_alerted boolean not null default false,
  accepted_by uuid, refused_by uuid, refusal_reason text,
  created_at timestamptz not null, updated_at timestamptz not null
);
-- A second report for the same meal day is linked to the first and gives no second remedy (M6-EC-01).
create unique index m6_one_primary_case on m6.report_case (meal_day_id) where linked_to is null;
create index on m6.report_case (state);
create index on m6.report_case (cook_id);

create table m6.reply (
  id bigserial primary key, case_id uuid not null references m6.report_case(id), from_role text not null check (from_role in ('cook','rider')),
  account_id uuid not null, text text not null, photo_ref text, at timestamptz not null, late boolean not null default false
);

-- A decision is never edited; a changed decision is a new row (M6-BR-02).
create table m6.decision (
  id bigserial primary key, case_id uuid not null references m6.report_case(id),
  kind text not null check (kind in ('initial','review')),
  cause text not null check (cause in ('cook','rider','platform','customer','undecided')),
  bearer text not null check (bearer in ('cook','platform','nobody')), rider_fault boolean not null default false,
  reason text not null, evidence jsonb not null, decided_by uuid not null, decided_at timestamptz not null,
  supersedes bigint references m6.decision(id)
);
create index on m6.decision (case_id);

create table m6.contest (
  id uuid primary key default gen_random_uuid(), case_id uuid not null references m6.report_case(id),
  by_account uuid not null, by_role text not null, at timestamptz not null,
  state text not null default 'open' check (state in ('open','done')),
  reviewer uuid, outcome text, reviewed_at timestamptz, wait_alerted boolean not null default false
);
create unique index m6_one_open_contest on m6.contest (case_id) where state = 'open';

create table m6.exception (
  id uuid primary key default gen_random_uuid(), subscription_id uuid not null, customer_id uuid not null, day date not null,
  requested_by uuid not null, entered_by_ops boolean not null default false, request_reason text,
  state text not null default 'requested' check (state in ('requested','approved','refused')),
  decided_by uuid, reason text, reason_listed boolean, decided_at timestamptz, created_at timestamptz not null
);
create unique index m6_one_exception on m6.exception (subscription_id, day) where state <> 'refused';

-- Instructions to M7: what happened and who bears it, never an amount (M6-BR-06). Each has a key, so a repeat is applied once.
create table m6.settlement (
  key text primary key, case_id uuid, kind text not null, payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','sent','not_delivered')),
  attempts int not null default 0, created_at timestamptz not null, sent_at timestamptz
);

create table m6.credit_flag (
  customer_id uuid not null, month text not null, total bigint not null, flagged_at timestamptz not null, primary key (customer_id, month)
);

create table m6.change_record (
  id bigserial primary key, at timestamptz not null, entity text not null, entity_id text not null,
  actor text not null, field text not null, old_value jsonb, new_value jsonb
);
create trigger m6_change_record_append_only before update or delete on m6.change_record for each row execute function m1.forbid_change();
create trigger m6_decision_append_only before update or delete on m6.decision for each row execute function m1.forbid_change();
create trigger m6_reply_append_only before update or delete on m6.reply for each row execute function m1.forbid_change();
