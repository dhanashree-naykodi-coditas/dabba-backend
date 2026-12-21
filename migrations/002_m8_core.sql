-- M8 core: intake, deliveries, attempts, log. m8.sink (migration 001) is the local "handset", not part of the log.
create table m8.notice_request (
  id uuid primary key default gen_random_uuid(),
  action_key text not null unique,
  sender text not null, type text not null, priority text not null check (priority in ('normal','urgent')),
  audience jsonb not null, data jsonb not null,           -- never holds a verification code
  event_time timestamptz, created_at timestamptz not null,
  result jsonb
);
create table m8.delivery (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references m8.notice_request(id),
  account_id uuid not null,
  state text not null default 'queued' check (state in ('queued','sent','delivered','failed','expired')),
  channel text, channel_index int not null default 0, attempts int not null default 0,
  next_attempt_at timestamptz not null, last_attempt_at timestamptz, created_at timestamptz not null,
  unique (request_id, account_id)                          -- one person, one notice, per event (M8-BR-02)
);
create index on m8.delivery (state, next_attempt_at);
create table m8.attempt (
  id bigserial primary key, delivery_id uuid not null references m8.delivery(id),
  channel text not null, at timestamptz not null, result text not null
);
create trigger attempt_append_only before update or delete on m8.attempt
  for each row execute function m1.forbid_change();
