-- M7 Payments and finance (local scope: money moves only against the fake gateway, DEC-046/048).
-- Meals, customers, cooks and cases are ids from M2..M6 (no foreign keys across modules). Money is whole minor units.
create schema m7;

-- The one ledger: append-only; a balance is the sum of entries; a mistake is a reversing entry (M7-BR-01).
create table m7.entry (
  id bigserial primary key,
  post_key text not null unique,                 -- one posting per cause, so a repeat changes nothing (M7-FR-14)
  kind text not null check (kind in ('advance','charge','credit','refund','adjustment','earning','deduction','exception_payment','payout','platform_cost')),
  account_type text not null check (account_type in ('customer','cook','platform')),
  account_id uuid,
  amount bigint not null,                        -- effect on that account's balance
  currency text not null,
  credit_kind text check (credit_kind in ('compensation','advance')),
  meal_day_id uuid, purpose text, case_id uuid, decision_id bigint, payment_ref text,
  action_key text, source text not null, created_by text not null,
  month text not null, orig_month text,          -- the month it is posted in, and the month it belongs to when that one was closed (M7-FR-16)
  reverses bigint references m7.entry(id), note text,
  created_at timestamptz not null
);
create index on m7.entry (account_type, account_id);
create index on m7.entry (month);
create index on m7.entry (meal_day_id);
create trigger m7_entry_append_only before update or delete on m7.entry for each row execute function m1.forbid_change();

-- One row per meal day: what it is worth and whether it was charged. The cook's share and the platform's share are derived, never typed in.
create table m7.meal (
  meal_day_id uuid primary key, subscription_id uuid not null, customer_id uuid not null, day date not null,
  charge_amount bigint, state text not null default 'pending' check (state in ('pending','charged','not_charged','skipped')),
  remedy text, updated_at timestamptz not null
);
-- Earnings: one per meal day and purpose (a replacement cook earns for hers).
create table m7.earning (
  meal_day_id uuid not null, purpose text not null, cook_id uuid not null, day date not null, amount bigint not null, entry_id bigint not null references m7.entry(id),
  primary key (meal_day_id, purpose)
);

create table m7.payment (
  payment_ref text primary key, subscription_id uuid not null, period_id uuid, customer_id uuid not null, amount bigint not null, currency text not null,
  state text not null check (state in ('initiated','confirmed','failed','reversed')), receipt_id bigint, created_at timestamptz not null, updated_at timestamptz not null
);
create table m7.receipt (
  id bigserial primary key, number text unique, payment_ref text not null unique, customer_id uuid not null, amount bigint not null, currency text not null,
  cook_registration text, issued_at timestamptz not null            -- no tax line (M7-FR-21)
);

-- Instructions from other modules, answered once per action key (M7-FR-14).
create table m7.instruction (
  action_key text primary key, from_module text not null, type text not null, payload jsonb not null, result jsonb not null, at timestamptz not null
);

-- The cost of a case and who bears it; a decision change reverses and re-posts (M7-FR-10).
create table m7.case_cost (
  case_id uuid primary key, meal_day_id uuid not null, cook_id uuid, bearer text not null check (bearer in ('cook','platform','nobody')), amount bigint not null,
  platform_entry bigint references m7.entry(id), deduction_id bigint, decision_id bigint, updated_at timestamptz not null
);
-- A cook's deduction: pending until the payout, held while contested, applied when taken, released when the decision no longer blames her.
create table m7.deduction (
  id bigserial primary key, case_id uuid not null unique, cook_id uuid not null, amount bigint not null, remaining bigint not null,
  state text not null check (state in ('pending','held','applied','released')), created_at timestamptz not null, updated_at timestamptz not null
);

create table m7.payout_run (
  id uuid primary key default gen_random_uuid(), week_end date not null unique, run_by uuid not null, run_at timestamptz not null, totals jsonb not null
);
create table m7.payout (
  id uuid primary key default gen_random_uuid(), run_id uuid not null references m7.payout_run(id), cook_id uuid not null, week_end date not null,
  earnings bigint not null, exception_payments bigint not null, deductions bigint not null, held bigint not null, carried bigint not null, amount bigint not null,
  state text not null check (state in ('paid','pending','failed','carried')), attempts int not null default 0, entry_id bigint, lines jsonb not null, created_at timestamptz not null,
  unique (run_id, cook_id)
);

create table m7.refund (
  id uuid primary key default gen_random_uuid(), customer_id uuid not null, amount bigint not null, requested_by uuid not null, reason text not null,
  state text not null default 'requested' check (state in ('requested','approved','refused')), decided_by uuid, decided_at timestamptz, created_at timestamptz not null
);
create table m7.month_close (
  month text primary key, closed_by uuid not null, closed_at timestamptz not null, totals jsonb not null, differences jsonb not null
);
create table m7.alerted (key text primary key, at timestamptz not null);
create table m7.change_record (
  id bigserial primary key, at timestamptz not null, entity text not null, entity_id text not null, actor text not null, field text not null, old_value jsonb, new_value jsonb
);
create trigger m7_change_record_append_only before update or delete on m7.change_record for each row execute function m1.forbid_change();
