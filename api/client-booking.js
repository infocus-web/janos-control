import { createClient } from "@supabase/supabase-js";
import { SESSION_SALONS, SESSION_SLOTS, addDays, bookingSettings, freeOptionsForDay, indexAvailability, slotStatus, todayArgentina } from "../booking-core.js";

// Link de reserva de books para el cliente (/reserva.html#<token>).
// Sin login: el token del link (session_booking_links) es la llave.
//
// POST { action, token, ... }
//  - data                         → datos del evento, normas y turnos libres
//  - book { date, salon, time }   → pide ese turno (session_requests)
//
// Reglas:
//  - Todo pasa por acá con service role; el cliente nunca toca la base.
//  - Nunca escribe en clients: Janos Control aprueba el pedido y recién ahí
//    lo copia a la ficha (si no, el guardado de la app lo pisaría).
//  - Al cliente solo le llega: su nombre, el homenajeado, tipo y fecha del
//    evento, su turno y los turnos libres. Nada de otros clientes.

const MAX_REQUESTS_PER_DAY = 6;

function send(res, status, body) {
  res.status(status);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  return res.send(JSON.stringify(body));
}
function cleanToken(v) { const s = String(v || "").trim(); return /^[A-Za-z0-9_-]{24,80}$/.test(s) ? s : ""; }
function isDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")); }
function firstName(c) { return String(c.client_name || c.honoree || "").trim().split(/\s+/)[0] || ""; }
function canScheduleSession(c) {
  return ["gold", "vip"].includes(c.pack) || (c.addons || []).includes("sansSouci") || (c.flex_services || []).includes("extraSession");
}
// Sans Souci solo para quienes lo contrataron (adicional "sansSouci").
function salonsFor(c) { return (c.addons || []).includes("sansSouci") ? SESSION_SALONS : SESSION_SALONS.filter((s) => s !== "Sans Souci"); }

async function loadLink(admin, token) {
  const { data: link, error } = await admin.from("session_booking_links").select("id,owner_id,client_id,revoked_at").eq("token", token).maybeSingle();
  if (error) throw error;
  if (!link || link.revoked_at) return null;
  const { data: client, error: cErr } = await admin.from("clients")
    .select("id,owner_id,code,event_date,event_type,honoree,client_name,pack,addons,flex_services,photo_session,is_external,history")
    .eq("id", link.client_id).maybeSingle();
  if (cErr) throw cErr;
  if (!client || client.owner_id !== link.owner_id) return null;
  return { link, client };
}

// Sesiones nuestras ya tomadas (fichas + pedidos sin pasar a la ficha), sin las de este cliente.
async function ownSessions(admin, ownerId, clientId, from) {
  const [{ data: clients, error: e1 }, { data: reqs, error: e2 }] = await Promise.all([
    admin.from("clients").select("id,code,photo_session").eq("owner_id", ownerId).not("photo_session", "is", null),
    admin.from("session_requests").select("client_id,session_date,session_time,salon,status,applied_at,clients(code)").eq("owner_id", ownerId).in("status", ["pending", "accepted"]).gte("session_date", from),
  ]);
  if (e1) throw e1;
  if (e2) throw e2;
  const out = [];
  (clients || []).forEach((c) => {
    const s = c.photo_session;
    if (c.id === clientId || !s?.date || s.date < from) return;
    out.push({ date: s.date, time: s.time, salon: s.location, code: c.code });
  });
  (reqs || []).forEach((r) => {
    if (r.client_id === clientId || (r.status === "accepted" && r.applied_at)) return;
    out.push({ date: r.session_date, time: r.session_time, salon: r.salon, code: r.clients?.code || "" });
  });
  return out;
}

async function context(admin, link, client) {
  const { data: profile } = await admin.from("profiles").select("settings").eq("id", link.owner_id).maybeSingle();
  const cfg = bookingSettings(profile?.settings || {});
  const today = todayArgentina();
  const from = addDays(today, Math.max(1, cfg.minNoticeDays));
  const lastByEvent = client.event_date ? addDays(client.event_date, -1) : addDays(today, cfg.maxDaysAhead);
  const to = [lastByEvent, addDays(today, cfg.maxDaysAhead)].sort()[0];
  const { data: rows, error } = await admin.from("salon_book_availability")
    .select("day,salon,has_event,blocked,bookable,capacity,books,fetched_at")
    .eq("owner_id", link.owner_id).gte("day", from).lte("day", to).order("day");
  if (error) throw error;
  const availability = indexAvailability(rows, cfg.blockedDays);
  const own = await ownSessions(admin, link.owner_id, client.id, from);
  return { cfg, today, from, to, availability, own, rows: rows || [] };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
  try {
    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) return send(res, 500, { error: "Falta SUPABASE_SERVICE_ROLE_KEY en Vercel" });
    const admin = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const token = cleanToken(body.token);
    if (!token) return send(res, 404, { error: "Este link no es válido. Pedí uno nuevo por WhatsApp." });
    const found = await loadLink(admin, token);
    if (!found) return send(res, 404, { error: "Este link no es válido o ya no está activo. Pedí uno nuevo por WhatsApp." });
    const { link, client } = found;
    if (client.is_external || !canScheduleSession(client)) return send(res, 403, { error: "Tu servicio no incluye sesión de fotos. Cualquier duda, escribinos por WhatsApp." });

    const { data: lastReq } = await admin.from("session_requests").select("id,session_date,session_time,salon,status,created_at")
      .eq("client_id", client.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    const s = client.photo_session;
    const session = s?.date ? { date: s.date, time: s.time, salon: s.location, status: "confirmed" } : null;
    const pending = lastReq?.status === "pending" ? { date: lastReq.session_date, time: lastReq.session_time, salon: lastReq.salon, status: "pending" } : null;
    // Suspendida = lo último que pasó con la sesión fue una suspensión (y no hay otra agendada).
    const lastSessionEvent = [...(client.history || [])].reverse().find((h) => h?.type === "photo_session" || h?.type === "photo_session_suspended");
    const suspended = !session && lastSessionEvent?.type === "photo_session_suspended";

    if (body.action === "data") {
      const ctx = await context(admin, link, client);
      const salons = salonsFor(client);
      const days = [];
      for (let d = ctx.from; d <= ctx.to; d = addDays(d, 1)) {
        const options = freeOptionsForDay(d, ctx.availability, ctx.own, salons);
        if (options.length) days.push({ date: d, options });
      }
      const updatedAt = ctx.rows.reduce((m, r) => (r.fetched_at > m ? r.fetched_at : m), "");
      return send(res, 200, {
        client: { name: firstName(client), honoree: client.honoree || "", type: client.event_type || "", eventDate: client.event_date || "" },
        rules: ctx.cfg.rules,
        autoConfirm: ctx.cfg.autoConfirm,
        session, pending, suspended, canBook: !session && !pending,
        days, slots: SESSION_SLOTS, updatedAt,
      });
    }

    if (body.action === "book") {
      const date = String(body.date || ""), time = String(body.time || ""), salon = String(body.salon || "");
      if (!isDate(date) || !SESSION_SLOTS.includes(time) || !salonsFor(client).includes(salon)) return send(res, 400, { error: "Elegí un día, un salón y un horario de la lista." });
      // Un solo turno por cliente: si ya tiene uno pedido o confirmado, el
      // cambio se pide por el grupo de WhatsApp. El link se vuelve a abrir
      // cuando Pablo rechaza el pedido o suspende la sesión.
      if (pending || session) return send(res, 409, { error: "Ya tenés un turno. Si necesitás cambiarlo, escribinos por el grupo de WhatsApp.", locked: true });
      const since = new Date(Date.now() - 86400000).toISOString();
      const { count } = await admin.from("session_requests").select("id", { count: "exact", head: true }).eq("client_id", client.id).gte("created_at", since);
      if ((count || 0) >= MAX_REQUESTS_PER_DAY) return send(res, 429, { error: "Hiciste muchos cambios hoy. Escribinos por WhatsApp y lo vemos juntos." });

      const ctx = await context(admin, link, client);
      if (date < ctx.from || date > ctx.to) return send(res, 409, { error: "Ese día ya no se puede elegir. Probá con otro." });
      const st = slotStatus(date, salon, time, ctx.availability, ctx.own);
      if (!st.free) return send(res, 409, { error: "Ese turno se acaba de ocupar. Elegí otro, por favor." });

      // Acá el cliente no tiene turno activo (Pablo rechazó el pedido o quitó /
      // suspendió la sesión): cerramos cualquier pedido viejo que haya quedado
      // abierto, así no bloquea su turno anterior.
      const { error: cErr } = await admin.from("session_requests").update({ status: "cancelled", decided_at: new Date().toISOString() })
        .eq("client_id", client.id).in("status", ["pending", "accepted"]);
      if (cErr) throw cErr;
      const status = ctx.cfg.autoConfirm ? "accepted" : "pending";
      const note = String(body.note || "").trim().slice(0, 300) || null;
      const { error: iErr } = await admin.from("session_requests").insert({
        owner_id: link.owner_id, client_id: client.id, link_id: link.id,
        session_date: date, session_time: time, salon, status, client_note: note,
        decided_at: status === "accepted" ? new Date().toISOString() : null,
      });
      if (iErr) {
        if (iErr.code === "23505") return send(res, 409, { error: "Ese turno se acaba de ocupar. Elegí otro, por favor." });
        throw iErr;
      }
      return send(res, 200, { ok: true, status, date, time, salon });
    }

    return send(res, 400, { error: "Acción desconocida" });
  } catch (error) {
    console.error("client-booking", error);
    return send(res, 500, { error: "No pudimos cargar las reservas. Probá de nuevo en un rato." });
  }
}
