-- Run this once in the Supabase SQL editor.
-- The app connects with the service role key, which bypasses row level security.
-- With row level security on and no policies, the public anon key cannot read photos or links.

create table if not exists app_settings (
  id integer primary key,
  owner_name text not null,
  gallery_token text not null,
  share_token text not null,
  revoked_share_tokens jsonb not null default '[]'::jsonb,
  constraint app_settings_singleton check (id = 1)
);

create table if not exists photos (
  id text primary key,
  ext text not null check (ext in ('jpg', 'png', 'webp')),
  storage_path text not null,
  created_at timestamptz not null default now(),
  seq bigint not null,
  bytes integer not null check (bytes > 0)
);

alter table app_settings enable row level security;
alter table photos enable row level security;
