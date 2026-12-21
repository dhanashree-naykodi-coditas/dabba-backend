-- M4 Matching and allocation. Cooks, customers and meal days are M1/M2/M3 ids (no foreign keys across modules).
create schema m4;

-- Meals allocated and room held, per cook and day. Changed only together with an allocation or hold, under a row lock (M4-FR-02).
create table m4.cook_day (
  cook_id uuid not null, day date not null,
  allocated int not null default 0 check (allocated >= 0), held int not null default 0 check (held >= 0),
  primary key (cook_id, day)
);

create table m4.hold (
  key text primary key, state text not null check (state in ('held','released','confirmed')),
  expires_at timestamptz not null, created_at timestamptz not null
);
create table m4.hold_day (
  key text not null references m4.hold(key), cook_id uuid not null, day date not null,
  state text not null check (state in ('held','converted','released')), primary key (key, day)
);

-- One row per meal day and purpose, updated in place; the history is in m4.decision.
create table m4.allocation (
  id uuid primary key default gen_random_uuid(),
  meal_day_id uuid not null, purpose text not null default 'regular' check (purpose in ('regular','wrong_meal')),
  subscription_id uuid not null, customer_id uuid not null, day date not null,
  cook_id uuid, kind text check (kind in ('subscribed','replacement','manual')),
  state text not null check (state in ('planned','unfulfilled','removed')),
  reason text, decided_by text not null, decided_at timestamptz not null,
  unique (meal_day_id, purpose)
);
create index on m4.allocation (cook_id, day) where state = 'planned';
create index on m4.allocation (day);

-- Every decision: meal day, cook, previous cook, rule, values, who or what, when. Never changed (M4-FR-12).
create table m4.decision (
  id bigserial primary key, at timestamptz not null, meal_day_id uuid not null, allocation_id uuid,
  day date not null, cook_id uuid, previous_cook_id uuid, rule text not null, values jsonb not null, decided_by text not null
);
create trigger decision_append_only before update or delete on m4.decision for each row execute function m1.forbid_change();
create index on m4.decision (meal_day_id, id);
