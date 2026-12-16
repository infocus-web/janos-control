-- Books/sesiones a porcentaje para personal con tarifa fija por evento
-- (ej. Ivana: $120.000/$140.000 por evento, pero el book al 70% de lo que paga Jano's).
-- Solo AGREGA una columna: no toca datos existentes.
alter table public.colleagues add column if not exists session_percent numeric(5, 2);
alter table public.colleagues drop constraint if exists colleagues_session_percent_check;
alter table public.colleagues add constraint colleagues_session_percent_check check (session_percent is null or (session_percent > 0 and session_percent <= 100));
-- colleagues usa permisos por columna: hay que habilitar la nueva.
grant select (session_percent), insert (session_percent), update (session_percent) on public.colleagues to authenticated;
