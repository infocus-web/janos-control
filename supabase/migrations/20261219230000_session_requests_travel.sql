-- Viático del book: km ida y vuelta desde el salón de la fiesta del cliente
-- hasta el lugar elegido, y el excedente sobre los 40 km bonificados.
-- Aditiva: no toca nada existente.
alter table public.session_requests
  add column if not exists travel_km numeric,
  add column if not exists travel_extra_km numeric,
  add column if not exists travel_amount numeric;
comment on column public.session_requests.travel_km is 'Km ida y vuelta desde el salón de la fiesta hasta el lugar del book (Google Maps, ruta más corta)';
comment on column public.session_requests.travel_amount is 'Viático excedente calculado ($) por los km que pasan de los 40 bonificados';
