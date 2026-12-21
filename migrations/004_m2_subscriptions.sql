-- M2 Customer subscriptions. Cooks and customers are referenced by M1/M3 ids (no foreign key across modules).
create schema m2;

create table m2.address (
  id uuid primary key default gen_random_uuid(), customer_id uuid not null,
  label text not null, text text not null, area text, created_at timestamptz not null, updated_at timestamptz not null
);
create index on m2.address (customer_id);

-- Allergies and diet from the shared fixed list (M3-BR-06) plus a note; applies from effective_from (M2-FR-21).
create table m2.diet (
  id bigserial primary key, customer_id uuid not null, allergies text[] not null, preferences text[] not null,
  note text, effective_from date not null, set_at timestamptz not null, set_by uuid not null
);
create index on m2.diet (customer_id, effective_from, id);

create table m2.profile_history (
  id bigserial primary key, at timestamptz not null, customer_id uuid not null, kind text not null,
  changed_by uuid not null, old_value jsonb, new_value jsonb
);
create trigger profile_history_append_only before update or delete on m2.profile_history for each row execute function m1.forbid_change();

create table m2.subscription (
  id uuid primary key default gen_random_uuid(),
  payer_id uuid not null, kind text not null default 'paid' check (kind in ('paid','trial')),
  default_address_id uuid references m2.address(id),
  state text not null check (state in ('awaiting_advance','active','ended','cancelled')),
  payment_problem boolean not null default false,
  request_key text not null, created_at timestamptz not null,
  unique (payer_id, request_key)
);
create table m2.plan_period (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references m2.subscription(id), plan_name text, cook_id uuid not null,
  period_start date not null, period_end date not null,
  state text not null check (state in ('awaiting_advance','paid','ended','cancelled')),
  advance_ref text unique, hold_key text, created_at timestamptz not null
);
create index on m2.plan_period (subscription_id, period_start);
create table m2.member (
  subscription_id uuid not null references m2.subscription(id), account_id uuid not null,
  may_act boolean not null default false, named_by uuid, added_at timestamptz not null,
  primary key (subscription_id, account_id)
);
create table m2.meal_day (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references m2.subscription(id), period_id uuid not null references m2.plan_period(id),
  day date not null, cook_id uuid not null,
  state text not null check (state in ('scheduled','skipped','paused','redirected','skipped_by_exception')),
  address_id uuid references m2.address(id), last_request_id uuid, updated_at timestamptz not null,
  unique (subscription_id, day)
);
create index on m2.meal_day (day, state);
create table m2.pause (
  id uuid primary key default gen_random_uuid(), subscription_id uuid not null references m2.subscription(id),
  from_day date not null, to_day date not null, created_at timestamptz not null
);

-- Every request, with the time the platform received it, the cutoff used and the outcome. Never changed (M2-FR-08).
create table m2.request (
  id uuid primary key default gen_random_uuid(), subscription_id uuid not null references m2.subscription(id),
  kind text not null, request_key text not null,
  received_at timestamptz not null, message_at timestamptz, message_ref text,
  days jsonb not null, outcome text not null, entered_by uuid, on_behalf boolean not null default false,
  unique (subscription_id, request_key)
);
create trigger request_append_only before update or delete on m2.request for each row execute function m1.forbid_change();

create table m2.exception_log (
  approval_ref text primary key, subscription_id uuid not null, day date not null, request_id uuid not null, at timestamptz not null
);
create table m2.trial (
  account_id uuid primary key, phone_hash text not null unique, email_hash text not null unique,
  subscription_id uuid not null, started_at timestamptz not null
);
create table m2.report (
  id uuid primary key default gen_random_uuid(), subscription_id uuid not null, day date not null,
  reporter uuid not null, text text, photo_refs text[] not null, at timestamptz not null
);
