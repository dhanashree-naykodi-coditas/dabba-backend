-- M3 Cooks and menus. Cooks are referenced by their M1 account id (no foreign key across modules).
create schema m3;

create table m3.cook (
  account_id uuid primary key,
  display_name text, kitchen_area text, pickup_details text, pickup_window text,
  status text not null default 'invited' check (status in ('invited','active','suspended','left')),
  accepts_replacements boolean not null default false,
  delivery_areas text[] not null default '{}',
  registration_number text, registration_state text check (registration_state in ('valid','invalid')),
  created_at timestamptz not null
);
create table m3.cook_check (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  kind text not null, checked_by uuid not null, checked_at timestamptz not null
);
-- Shared fixed list of allergens and diets (M3-BR-06). Starter values are placeholders until OQ-058 / OQ-062.
create table m3.dietary_term (term text primary key, kind text not null check (kind in ('allergen','diet')));

-- Dated values: never overwritten; the latest row for a start date wins.
create table m3.capacity (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  weekday smallint not null check (weekday between 0 and 6), value int not null check (value >= 0),
  effective_from date not null, set_by uuid not null, on_behalf boolean not null, set_at timestamptz not null
);
create index on m3.capacity (cook_id, weekday, effective_from);
create table m3.price (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  amount_minor bigint not null check (amount_minor >= 0), currency text not null check (currency ~ '^[A-Z]{3}$'),
  effective_from date not null, set_by uuid not null, on_behalf boolean not null, set_at timestamptz not null
);
create index on m3.price (cook_id, effective_from);
create table m3.availability (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  from_day date not null, to_day date not null check (to_day >= from_day), reason text,
  reported_by uuid not null, on_behalf boolean not null, notice_minutes int, short_notice boolean not null default false,
  reported_at timestamptz not null, unique (cook_id, from_day, to_day)
);
create table m3.diet_declaration (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  diets text[] not null, declared_at timestamptz not null
);
create table m3.menu (
  id uuid primary key default gen_random_uuid(), cook_id uuid not null references m3.cook(account_id),
  week_start date not null, version int not null, entries jsonb not null,
  published_at timestamptz not null, entered_by uuid not null, on_behalf boolean not null, reason text,
  unique (cook_id, week_start, version)
);
create table m3.ready_mark (
  id bigserial primary key, meal_ref text not null unique, cook_id uuid not null references m3.cook(account_id),
  marked_at timestamptz not null, method text not null default 'single' check (method in ('single','group'))
);
create table m3.status_history (
  id bigserial primary key, cook_id uuid not null references m3.cook(account_id),
  status text not null, reason text not null, changed_by uuid not null, at timestamptz not null
);
create table m3.change_record (
  id bigserial primary key, at timestamptz not null, cook_id uuid not null, kind text not null,
  entered_by uuid not null, on_behalf boolean not null, old_value jsonb, new_value jsonb, reason text
);
create trigger change_record_append_only before update or delete on m3.change_record for each row execute function m1.forbid_change();
create trigger status_history_append_only before update or delete on m3.status_history for each row execute function m1.forbid_change();
create trigger ready_mark_append_only before update or delete on m3.ready_mark for each row execute function m1.forbid_change();
create trigger menu_append_only before update or delete on m3.menu for each row execute function m1.forbid_change();

insert into m3.dietary_term(term, kind) values
  ('peanut','allergen'),('tree_nut','allergen'),('milk','allergen'),('egg','allergen'),('gluten','allergen'),
  ('soy','allergen'),('fish','allergen'),('shellfish','allergen'),('sesame','allergen'),('mustard','allergen'),
  ('vegetarian','diet'),('vegan','diet'),('jain','diet'),('halal','diet');
