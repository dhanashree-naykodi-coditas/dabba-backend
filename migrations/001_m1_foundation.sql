create schema platform;
create schema m1;
create schema m8;

create table platform.migration (name text primary key, applied_at timestamptz not null default now());

-- Events (M1-FR-021): outbox with unique key; receivers keep handled keys.
create table platform.outbox (
  key text primary key, type text not null, payload jsonb not null,
  state text not null default 'pending' check (state in ('pending','sent')),
  created_at timestamptz not null
);
create table platform.handled_event (
  receiver text not null, key text not null, handled_at timestamptz not null,
  primary key (receiver, key)
);

-- M8 local message sink (stand-in for text/push/email providers).
create table m8.sink (
  id bigserial primary key, at timestamptz not null, channel text not null,
  account_id uuid, recipient text not null, purpose text not null, body text not null
);

create table m1.account (
  id uuid primary key default gen_random_uuid(),
  phone text unique, email text unique, display_name text, language text,
  email_verified_at timestamptz,
  status text not null default 'invited'
    check (status in ('invited','active','deactivated','closed','anonymised')),
  created_by uuid, created_at timestamptz not null, closed_at timestamptz, anonymised_at timestamptz
);

create table m1.role_assignment (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references m1.account(id),
  role text not null check (role in ('customer','cook','rider','operations','lead','administrator','finance')),
  assigned_by uuid, from_at timestamptz not null, to_at timestamptz,
  unique (account_id, role, from_at)
);

create table m1.parameter (
  name text primary key, description text not null, kind text not null,
  owner_module text not null, money_related boolean not null default false
);
create table m1.parameter_value (
  id uuid primary key default gen_random_uuid(),
  parameter text not null references m1.parameter(name),
  value jsonb not null, effective_from timestamptz not null,
  proposed_by uuid not null, approved_by uuid, set_at timestamptz not null,
  state text not null check (state in ('pending','approved')),
  unique (parameter, effective_from)
);

-- Append-only records (M1-FR-010, M1-FR-014, M1-NFR-05).
create table m1.change_record (
  id bigserial primary key, at timestamptz not null, kind text not null,
  actor uuid, target text not null, old_value jsonb, new_value jsonb
);
create table m1.access_record (
  id bigserial primary key, at timestamptz not null, kind text not null,
  actor uuid, record_ref text, detail text
);
create table m1.consent_record (
  id bigserial primary key, account_id uuid not null references m1.account(id),
  purpose text not null, text_version text not null,
  kind text not null check (kind in ('given','withdrawn')), at timestamptz not null
);
create table m1.incident_record (
  id uuid primary key default gen_random_uuid(), what text not null, found_at timestamptz not null,
  affected uuid[] not null, actions text, recorded_by uuid not null, at timestamptz not null
);
create function m1.forbid_change() returns trigger language plpgsql as
$$ begin raise exception 'append-only record: % not allowed on %', tg_op, tg_table_name; end $$;
create trigger change_record_append_only before update or delete on m1.change_record
  for each row execute function m1.forbid_change();
create trigger access_record_append_only before update or delete on m1.access_record
  for each row execute function m1.forbid_change();
create trigger consent_record_append_only before update or delete on m1.consent_record
  for each row execute function m1.forbid_change();
create trigger incident_record_append_only before update or delete on m1.incident_record
  for each row execute function m1.forbid_change();

-- Sign-in (M1-FR-015).
create table m1.sign_in_code (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references m1.account(id), purpose text not null,
  code_hash text not null, expires_at timestamptz not null, used_at timestamptz, created_at timestamptz not null
);
create table m1.auth_attempt (
  id bigserial primary key, subject_hash text not null, kind text not null, at timestamptz not null
);
create index on m1.auth_attempt (subject_hash, kind, at);
create table m1.session (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references m1.account(id),
  created_at timestamptz not null, last_seen_at timestamptz not null,
  second_step_done boolean not null default false, ended_at timestamptz
);
