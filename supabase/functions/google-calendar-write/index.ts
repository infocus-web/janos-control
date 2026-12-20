// Guarda (y borra) en el Google Calendar conectado (calendario principal de la
// cuenta, hoy fotoyvideojanosquinta@gmail.com) las sesiones de fotos que se
// confirman desde Janos Control (Books > Aprobar).
//
// POST (con el JWT del usuario logueado)
//  { action: "create", key, event: { summary, description, location, date, time, minutes } }
//      → crea el evento. Si ya existe uno con la misma key, no lo duplica.
//  { action: "delete", key }  → borra los eventos con esa key (sesión suspendida).
//  { action: "check" } → dice si la conexión permite escribir (no crea nada).
//  { action: "upsert", key, event } → si ya hay evento con esa key lo actualiza
//      (fecha, hora, título, lugar, descripción); si no, lo crea. Es lo que usa
//      la app para reflejar cualquier cambio de la sesión.
// key: identifica la sesión (clientId|fecha|hora); va en extendedProperties
// privadas del evento, así nunca se toca un evento cargado a mano.
//
// Respuestas de error: not_connected (no hay calendario conectado),
// needs_reconnect (la conexión es vieja, solo de lectura: hay que reconectar).
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { decryptSecret } from "../_shared/crypto.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID")!;
const GOOGLE_CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET")!;
const TZ = "America/Argentina/Buenos_Aires";
const CAL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const CORS = {
  "Access-Control-Allow-Origin": "https://janos-control.vercel.app",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function getToken(refreshToken: string): Promise<{ token: string | null; scope: string }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, grant_type: "refresh_token" }),
  });
  const data = await res.json().catch(() => ({}));
  return { token: data.access_token || null, scope: String(data.scope || "") };
}

const isDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const isTime = (v: unknown) => /^\d{2}:\d{2}$/.test(String(v || ""));
const clip = (v: unknown, n: number) => String(v ?? "").slice(0, n);
// "2027-01-13" + "15:00" + minutos → "2027-01-13T18:00:00" (hora local, sin zona: va con timeZone)
function addMinutes(date: string, time: string, minutes: number): string {
  const [h, m] = time.split(":").map(Number);
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMinutes(h * 60 + m + minutes);
  return d.toISOString().slice(0, 19);
}

async function findByKey(token: string, key: string) {
  const r = await fetch(`${CAL}?${new URLSearchParams({ privateExtendedProperty: `janosKey=${key}`, maxResults: "10", showDeleted: "false" })}`, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, items: (d.items || []) as Array<{ id: string; htmlLink?: string }> , error: d.error };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const authHeader = req.headers.get("authorization");
    if (!authHeader) return json({ error: "unauthorized" }, 401);
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.replace("Bearer ", ""));
    if (authError || !user) return json({ error: "unauthorized" }, 401);

    const { data: profile } = await supabase.from("profiles").select("google_refresh_token").eq("id", user.id).single();
    if (!profile?.google_refresh_token) return json({ error: "not_connected" });
    const { token, scope } = await getToken(await decryptSecret(profile.google_refresh_token) as string);
    if (!token) return json({ error: "needs_reconnect" });
    const canWrite = /auth\/calendar(\.events)?(\s|$)/.test(scope);

    const body = await req.json().catch(() => ({}));
    if (body.action === "check") return json({ ok: canWrite, error: canWrite ? undefined : "needs_reconnect" });
    if (!canWrite) return json({ error: "needs_reconnect" });

    const key = clip(body.key, 200);
    if (!key) return json({ error: "bad_request" }, 400);

    const existing = await findByKey(token, key);
    if (existing.status === 401 || existing.status === 403) return json({ error: "needs_reconnect" });
    if (!existing.ok) return json({ error: existing.error?.message || "calendar_error" });

    if (body.action === "delete") {
      for (const ev of existing.items) {
        await fetch(`${CAL}/${encodeURIComponent(ev.id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      }
      return json({ ok: true, deleted: existing.items.length });
    }

    if (body.action === "create" || body.action === "upsert") {
      if (body.action === "create" && existing.items.length) return json({ ok: true, id: existing.items[0].id, link: existing.items[0].htmlLink || "", already: true });
      const e = body.event || {};
      if (!isDate(e.date) || !isTime(e.time)) return json({ error: "bad_request" }, 400);
      const minutes = Math.max(15, Math.min(600, Number(e.minutes) || 180));
      const payload = JSON.stringify({
        summary: clip(e.summary, 300),
        description: clip(e.description, 4000),
        location: clip(e.location, 300),
        start: { dateTime: `${e.date}T${e.time}:00`, timeZone: TZ },
        end: { dateTime: addMinutes(e.date, e.time, minutes), timeZone: TZ },
        extendedProperties: { private: { janosKey: key, janosSource: "janos-control" } },
      });
      const [first, ...extra] = existing.items;
      // Duplicados viejos con la misma key: quedan uno solo.
      for (const ev of extra) await fetch(`${CAL}/${encodeURIComponent(ev.id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      const r = await fetch(first ? `${CAL}/${encodeURIComponent(first.id)}` : CAL, {
        method: first ? "PATCH" : "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: payload,
      });
      const d = await r.json().catch(() => ({}));
      if (r.status === 401 || r.status === 403) return json({ error: "needs_reconnect" });
      if (!r.ok) return json({ error: d.error?.message || "calendar_error" });
      return json({ ok: true, id: d.id, link: d.htmlLink || "", updated: Boolean(first) });
    }

    return json({ error: "bad_request" }, 400);
  } catch (err) {
    console.error(err);
    return json({ error: "server_error" }, 500);
  }
});
