-- Local stand-in for file storage (DEC-046): small images kept in the database, so report photos work without a storage provider.
-- Real storage, size limits and retention are not decided; see the progress note.
create table platform.file (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  content_type text not null check (content_type in ('image/jpeg','image/png','image/webp')),
  size int not null,
  data bytea not null,
  created_at timestamptz not null
);
create index on platform.file(owner);
