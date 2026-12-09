-- Wardlatch · site_config (key / value, all plain text)
-- Run once: Supabase Dashboard -> SQL Editor -> New query -> paste everything -> Run. Safe to run again.
-- Then fill or change the values in Table Editor -> site_config, column "value". Nothing else to set.
-- wardlatch.xyz reads this table with the PUBLIC publishable key: anyone can read it, nobody can change it
-- through the public API. Only you change it, here in the dashboard.

-- 1. table
create table if not exists public.site_config (
  key         text primary key,
  value       text not null default '',
  note        text not null default '',
  updated_at  timestamptz not null default now(),
  -- token and burner: empty, or a real 0x + 40 hex address
  constraint site_config_address check (key not in ('ca', 'burner') or value = '' or value ~ '^0x[0-9a-fA-F]{40}$'),
  -- links: empty, or https
  constraint site_config_https check (key not in ('buy_url', 'chart_url') or value = '' or value like 'https://%'),
  -- short status line: at most 120 characters
  constraint site_config_status check (key <> 'status' or char_length(value) <= 120)
);

-- 2. updated_at follows every edit
create or replace function public.site_config_touch() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists site_config_touch on public.site_config;
create trigger site_config_touch before update on public.site_config
  for each row execute function public.site_config_touch();

-- 3. public can read, only the dashboard can write
alter table public.site_config enable row level security;
drop policy if exists "site_config public read" on public.site_config;
create policy "site_config public read" on public.site_config
  for select to anon, authenticated using (key is not null);
revoke insert, update, delete, truncate on public.site_config from anon, authenticated;
grant select on public.site_config to anon, authenticated;

-- 4. rows. Empty value = the site keeps its built-in value or shows "Coming soon".
insert into public.site_config (key, value, note) values
  ('ca',        '', '$WRDL contract address from Pons (0x + 40 hex). Fills the hero box, the Copy button and the token section.'),
  ('buy_url',   '', 'Optional. Empty = https://www.ponsfamily.com/launchpad/<ca> is used automatically.'),
  ('chart_url', '', 'Optional chart link (https).'),
  ('burner',    '', 'WardBuybackBurner address after it is deployed. Turns on the Burned so far counter.'),
  ('status',    '', 'Optional one-line notice under the hero box, e.g. "Burner goes live tonight." Max 120 characters.')
on conflict (key) do nothing;

-- ------------------------------------------------------------------
-- AT LAUNCH (or simply type it into Table Editor -> site_config -> ca -> value):
-- update public.site_config set value = '0x...' where key = 'ca';
--
-- Check what the website will read:
-- select key, value, updated_at from public.site_config order by key;
-- ------------------------------------------------------------------
