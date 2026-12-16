-- Sistema de reservas de books (sesiones de fotos).
-- Todo aditivo: no toca tablas existentes.
--
-- salon_book_availability: copia de VANTIS > Books (se refresca desde el
--   Chrome de Pablo). Una fila por salón y día.
-- session_booking_links: un link privado por cliente para que elija su turno.
-- session_requests: lo que eligió el cliente. Janos Control lo aprueba y lo
--   copia a clients.photo_session (la API pública nunca escribe en clients,
--   porque el guardado de la app pisaría ese cambio).

create table if not exists public.salon_book_availability (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  vantis_salon_id integer not null,
  salon text not null,
  day date not null,
  has_event boolean not null default false,
  blocked boolean not null default false,
  bookable boolean not null default false,
  capacity integer not null default 0,
  books jsonb not null default '[]'::jsonb,
  fetched_at timestamptz not null default now(),
  unique (owner_id, vantis_salon_id, day)
);
create index if not exists salon_book_availability_owner_day_idx on public.salon_book_availability (owner_id, day);
alter table public.salon_book_availability enable row level security;
drop policy if exists salon_book_availability_own_rows on public.salon_book_availability;
create policy salon_book_availability_own_rows on public.salon_book_availability
  for all to authenticated
  using ((owner_id = (select auth.uid())) and is_app_active())
  with check ((owner_id = (select auth.uid())) and is_app_active());

create table if not exists public.session_booking_links (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  token text not null unique check (char_length(token) >= 24),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (client_id)
);
alter table public.session_booking_links enable row level security;
drop policy if exists session_booking_links_own_rows on public.session_booking_links;
create policy session_booking_links_own_rows on public.session_booking_links
  for all to authenticated
  using ((owner_id = (select auth.uid())) and is_app_active())
  with check ((owner_id = (select auth.uid())) and is_app_active());

create table if not exists public.session_requests (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null references public.clients(id) on delete cascade,
  link_id uuid references public.session_booking_links(id) on delete set null,
  session_date date not null,
  session_time text not null check (session_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  salon text not null,
  status text not null default 'pending' check (status in ('pending','accepted','rejected','cancelled')),
  client_note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  applied_at timestamptz
);
create index if not exists session_requests_owner_status_idx on public.session_requests (owner_id, status);
create index if not exists session_requests_client_idx on public.session_requests (client_id);
-- Un mismo turno (día + hora + salón) no puede quedar tomado dos veces.
create unique index if not exists session_requests_slot_unique
  on public.session_requests (owner_id, session_date, session_time, salon)
  where status in ('pending','accepted');
alter table public.session_requests enable row level security;
drop policy if exists session_requests_own_rows on public.session_requests;
create policy session_requests_own_rows on public.session_requests
  for all to authenticated
  using ((owner_id = (select auth.uid())) and is_app_active())
  with check ((owner_id = (select auth.uid())) and is_app_active());
