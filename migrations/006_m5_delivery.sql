-- M5 Delivery. M2's handover instruction for an address is added here (the rider needs it).
alter table m2.address add column handover text;

create schema m5;

create table m5.rider (
  account_id uuid primary key, display_name text,
  status text not null default 'invited' check (status in ('invited','active','suspended','left')), created_at timestamptz not null
);
create table m5.rider_check (id bigserial primary key, rider_id uuid not null references m5.rider(account_id), kind text not null, checked_by uuid not null, checked_at timestamptz not null);
create table m5.rider_status_history (id bigserial primary key, rider_id uuid not null references m5.rider(account_id), status text not null, reason text not null, changed_by uuid not null, at timestamptz not null);

-- One task per allocated meal (and one per wrong-meal replacement). Customer details are copies for the day's delivery only.
create table m5.task (
  id uuid primary key default gen_random_uuid(),
  meal_day_id uuid not null, purpose text not null default 'regular', subscription_id uuid not null, customer_id uuid not null,
  customer_name text, day date not null, cook_id uuid not null,
  address_text text, address_area text, handover text, reach_token text,
  rider_id uuid references m5.rider(account_id),
  state text not null default 'open' check (state in ('open','assigned','picked_up','delivered','handed_over','not_delivered','returned','cancelled')),
  replacement boolean not null default false,
  ready_at timestamptz, picked_up_at timestamptz, delivered_at timestamptz,
  fail_reason text, late boolean not null default false, flags text[] not null default '{}',
  created_at timestamptz not null, updated_at timestamptz not null,
  unique (meal_day_id, purpose)
);
create index on m5.task (day, state);
create index on m5.task (rider_id, day);

-- Every change to a task: who, what, the phone's time, the received time, old and new value. Never changed.
create table m5.change_record (
  id bigserial primary key, at timestamptz not null, task_id uuid not null, kind text not null, actor text not null,
  phone_time timestamptz, old_value jsonb, new_value jsonb
);
create trigger m5_change_record_append_only before update or delete on m5.change_record for each row execute function m1.forbid_change();
create index on m5.change_record (task_id, id);

-- A rider action, once: the key is made on the phone, so a repeated or late send is harmless (M5-NFR-02).
create table m5.action (
  action_key text primary key, task_id uuid not null, rider_id uuid not null, type text not null,
  phone_time timestamptz not null, clock_diff_seconds int not null, adjusted_time timestamptz not null, received_at timestamptz not null, result text not null
);
create trigger m5_action_append_only before update or delete on m5.action for each row execute function m1.forbid_change();

create table m5.box_event (
  id bigserial primary key, action_key text not null unique, task_id uuid not null, customer_id uuid not null, cook_id uuid not null,
  type text not null check (type in ('sent','collected','returned')), rider_id uuid not null, phone_time timestamptz not null, received_at timestamptz not null
);
create trigger m5_box_event_append_only before update or delete on m5.box_event for each row execute function m1.forbid_change();

-- What was sent to M6 or M7 or alerted, once per task and reason.
create table m5.notified (task_id uuid not null, reason text not null, at timestamptz not null, primary key (task_id, reason));
