-- M8 leftovers: confirmation and escalation of urgent notices, preferences, template approval, reminders for safety alerts.
alter table m8.delivery drop constraint delivery_state_check;
alter table m8.delivery add constraint delivery_state_check check (state in ('queued','sent','delivered','failed','expired','suppressed'));
alter table m8.delivery add column confirm_by timestamptz, add column confirmed_at timestamptz, add column escalated_at timestamptz;
alter table m8.notice_request add column meal_at timestamptz, add column acknowledged_at timestamptz;
create table m8.preference (                         -- a user turns off a non-essential notice type (M8-FR-14)
  account_id uuid not null, notice_type text not null, set_at timestamptz not null,
  primary key (account_id, notice_type)
);
create table m8.template_approval (                  -- safety and money wording is approved by a named person before use (M8-FR-18)
  notice_type text primary key, approved_by text not null, approved_at timestamptz not null, note text
);
