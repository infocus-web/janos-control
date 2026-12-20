// ─────────────────────────────────────────────────────────────────────────
// Books: reservas de sesiones de fotos.
//  - Disponibilidad de salones copiada de VANTIS (salon_book_availability).
//  - Link de reserva por cliente (session_booking_links) → /reserva.html
//  - Pedidos del cliente (session_requests): se aprueban acá y recién ahí
//    pasan a la ficha (client.photoSession), así el guardado de la app no
//    pisa nada.
//  - Recordatorio 48 h y suspender / reprogramar (una sesión o un día).
//
// Igual que colegas.js: lee y escribe DIRECTO en Supabase, sin pasar por
// syncCloudState(). Lo que toca la ficha del cliente lo hace app.js (deps).
// Ningún mensaje sale solo: los botones abren WhatsApp con el texto cargado
// y Pablo lo envía.
// ─────────────────────────────────────────────────────────────────────────
import { cloudEnabled, supabase } from "./cloud.js";
import { CONDITIONAL_TEXT, REASON_TEXT, SESSION_SALONS, SESSION_SLOTS, addDays, bookingSettings, indexAvailability, isBookableWeekday, isConditionalDay, isHoliday, slotStatus } from "./booking-core.js";

// Una sesión en "Otro lugar" (no es un salón de Jano's) no es un book: suele
// ser el turno del Civil. Los mensajes la nombran según lo que es.
function isSalonSession(s) { return SESSION_SALONS.includes(s?.location); }
// Si el que recibe el mensaje es el homenajeado (ej.: novios, "Juan y Sofía"
// y le escribimos a Juan), no decimos "el civil de Juan y Sofía": queda "el civil".
function norm(t) { return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }
function isOwnEvent(c) {
  const first = norm((c.clientName || "").trim().split(/\s+/)[0]);
  return !first || norm(c.honoree).split(/[^a-z0-9]+/).includes(first);
}
function sessionLabel(c, s) {
  const kind = s ? sessionKind(c, s) : "el book";
  return isOwnEvent(c) || !c.honoree ? kind : `${kind} de ${c.honoree}`;
}
function sessionKind(c, s) {
  if (isSalonSession(s)) return "el book";
  const flex = c.flexServices || [];
  return flex.includes("civilPhoto") || flex.includes("civilVideo") || flex.includes("civil") ? "el civil" : "la sesión de fotos";
}

let deps = null;
let status = "idle"; // idle | loading | ready | error
let loadError = "";
let availabilityRows = [];
let availability = new Map();
let links = new Map(); // clientId → link row
let requests = [];
let toNotify = []; // [{clientId, kind:"suspend", reason}]
let suspendOpen = null; // clientId con el formulario de suspensión abierto
let dayFilter = { date: "", salon: "" };

const SUSPEND_REASONS = [
  "surgió un evento en el salón",
  "por el pronóstico de lluvia",
  "por un imprevisto del equipo",
  "por un problema en el salón",
];

const REJECT_REASONS = [
  "ese día ya estamos en otro salón",
  "ese día no tenemos lugar en ese salón",
  "ese horario ya no está disponible",
  "surgió un evento en el salón",
];

export const DEFAULT_BOOKING_MESSAGES = {
  link: "¡Hola chicos! 📸 Llegó el momento de organizar {sesion}. Desde este link pueden solicitar el día, el lugar y el horario que prefieran:\n{link}\n\n📅 Días: de lunes a jueves (los viernes también se pueden pedir, pero quedan sujetos a que no se sume un evento en el salón).\n📍 Lugar: uno de nuestros salones o un lugar que elijan ustedes (una plaza, un parque, su casa), con la dirección o marcándolo en el mapa.\n🚗 Tienen 40 km de traslado bonificados (20 de ida y 20 de vuelta) desde el salón de la fiesta. Si el lugar queda más lejos, el link les calcula el viático al momento.\n\nLa solicitud no es una reserva: la revisamos y les confirmamos por acá. Si esa fecha no se puede, les proponemos otras opciones. ¡Cualquier duda nos escriben!",
  reject: "¡Hola chicos! Revisamos la solicitud para {sesion} del {dia_pedido} y no la podemos confirmar: {motivo}. Perdón por el cambio.\n\n{opciones}Pueden solicitar otra fecha desde el mismo link:\n{link}",
  reminder: "¡Hola chicos! Les recordamos que {cuando} es {sesion}, a las {hora}, en {lugar}. Nosotros vamos a estar unos 30 minutos antes.\n📍 {mapa}\n\n¡Nos vemos!",
  suspend: "¡Hola chicos! Les escribimos porque tuvimos que suspender {sesion} del {dia} en {lugar}: {motivo}. Perdón por el cambio.\n\nPueden elegir un nuevo turno, sin costo, desde este link:\n{link}",
};

function esc(v) { return deps.escapeHtml(String(v ?? "")); }
function todayIso() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function cfg() { return bookingSettings(deps.getSettings()); }
function messages() { const m = deps.getSettings()?.booking?.messages || {}; return { ...DEFAULT_BOOKING_MESSAGES, ...Object.fromEntries(Object.entries(m).filter(([, v]) => String(v || "").trim())) }; }
function clientById(id) { return deps.getClients().find((c) => c.id === id); }
function fill(t, values) { return Object.entries(values).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v ?? "")), t); }
function newToken() { const a = new Uint8Array(24); crypto.getRandomValues(a); return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function linkUrl(token) { return `${location.origin}/reserva.html#${token}`; }
async function ownerId() { const { data } = await supabase.auth.getUser(); return data?.user?.id || null; }

// ── API para app.js ─────────────────────────────────────────────────────
export function getAvailability() { return availability; }
export function hasAvailabilityData() { return availabilityRows.length > 0; }
// Sesiones nuestras tomadas (fichas + pedidos pendientes), sin la del cliente indicado.
export function takenSessions(excludeClientId) {
  const out = [];
  deps.getClients().forEach((c) => {
    const s = c.photoSession;
    if (c.id === excludeClientId || !s?.date) return;
    out.push({ date: s.date, time: s.time, salon: s.location, code: c.code });
  });
  requests.filter((r) => r.status === "pending" && r.client_id !== excludeClientId).forEach((r) => {
    out.push({ date: r.session_date, time: r.session_time, salon: r.salon, code: clientById(r.client_id)?.code || "" });
  });
  return out;
}
export function sessionSlotInfo(dateStr, salon, time, excludeClientId) {
  return slotStatus(dateStr, salon, time, availability, takenSessions(excludeClientId));
}
export { REASON_TEXT };
export function pendingRequestFor(clientId) { return requests.find((r) => r.client_id === clientId && r.status === "pending") || null; }

// Pedidos nuevos: los clientes piden desde su link en cualquier momento, así
// que se vuelven a leer solos (cada 1 minuto con la app abierta, y al volver a
// la ventana). Solo se redibuja si cambió algo.
let refreshing = false;
export async function refreshRequests() {
  if (refreshing || status !== "ready" || !cloudEnabled || !deps?.isSignedIn()) return;
  refreshing = true;
  try {
    const [ln, rq] = await Promise.all([
      supabase.from("session_booking_links").select("id,client_id,token,created_at,revoked_at"),
      supabase.from("session_requests").select("*").in("status", ["pending", "accepted"]).order("created_at"),
    ]);
    if (rq.error) return;
    const sig = (list) => list.map((r) => `${r.id}:${r.status}:${r.applied_at || ""}`).join("|");
    const changed = sig(rq.data || []) !== sig(requests);
    if (!ln.error) links = new Map((ln.data || []).filter((l) => !l.revoked_at).map((l) => [l.client_id, l]));
    if (!changed) return;
    requests = rq.data || [];
    await reconcile();
    // No redibujar si estás escribiendo o con la ventana de rechazo abierta.
    const typing = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (!rejectState && !typing) deps.render();
  } catch (e) { console.warn("reservas: no se pudieron actualizar los pedidos", e); }
  finally { refreshing = false; }
}

export async function loadReservas() {
  if (!cloudEnabled || !deps?.isSignedIn()) return;
  status = "loading"; loadError = "";
  try {
    const from = addDays(todayIso(), -1);
    const [av, ln, rq] = await Promise.all([
      supabase.from("salon_book_availability").select("day,salon,vantis_salon_id,has_event,blocked,bookable,capacity,books,fetched_at").gte("day", from).order("day").limit(5000),
      supabase.from("session_booking_links").select("id,client_id,token,created_at,revoked_at"),
      supabase.from("session_requests").select("*").in("status", ["pending", "accepted"]).order("created_at"),
    ]);
    if (av.error) throw av.error;
    availabilityRows = av.data || [];
    availability = indexAvailability(availabilityRows, cfg().blockedDays);
    // Si las tablas de links/pedidos todavía no existen, la parte de VANTIS igual funciona.
    links = new Map((ln.error ? [] : ln.data || []).filter((l) => !l.revoked_at).map((l) => [l.client_id, l]));
    requests = rq.error ? [] : rq.data || [];
    if (ln.error || rq.error) console.warn("reservas: links/pedidos no disponibles", ln.error || rq.error);
    await reconcile();
    status = "ready";
  } catch (error) {
    console.error(error); status = "error"; loadError = error.message || String(error);
  }
  deps.render();
}

// Pedidos aceptados (por el cliente con confirmación automática, o aprobados
// en otro dispositivo) que todavía no están en la ficha → se pasan a la ficha.
// Aceptados que ya no coinciden con la ficha (se reprogramó o suspendió a
// mano) → se cierran para liberar el turno.
async function reconcile() {
  for (const r of requests.filter((x) => x.status === "accepted")) {
    const c = clientById(r.client_id);
    if (!c) continue;
    const s = c.photoSession;
    if (!r.applied_at) {
      deps.applySession(c.id, { date: r.session_date, time: r.session_time, location: r.salon, notes: r.client_note || "" }, "Reservada por el cliente desde el link");
      r.applied_at = new Date().toISOString();
      await supabase.from("session_requests").update({ applied_at: r.applied_at }).eq("id", r.id);
    } else if (!s?.date || s.date !== r.session_date || s.time !== r.session_time || s.location !== r.salon) {
      r.status = "cancelled";
      await supabase.from("session_requests").update({ status: "cancelled" }).eq("id", r.id);
    }
  }
  requests = requests.filter((r) => r.status === "pending" || r.status === "accepted");
}

export function resetReservas() { status = "idle"; availabilityRows = []; availability = new Map(); links = new Map(); requests = []; toNotify = []; suspendOpen = null; }

// ── Links y WhatsApp ────────────────────────────────────────────────────
async function ensureLink(clientId) {
  if (links.has(clientId)) return links.get(clientId);
  const owner = await ownerId();
  if (!owner) throw new Error("Sin sesión");
  const row = { owner_id: owner, client_id: clientId, token: newToken() };
  const { data, error } = await supabase.from("session_booking_links").insert(row).select("id,client_id,token,created_at,revoked_at").single();
  if (error) {
    // Ya existía (otro dispositivo): la leemos.
    const { data: existing } = await supabase.from("session_booking_links").select("id,client_id,token,created_at,revoked_at").eq("client_id", clientId).maybeSingle();
    if (!existing) throw error;
    links.set(clientId, existing); return existing;
  }
  links.set(clientId, data); return data;
}
function messageValues(c, session, extra = {}) {
  return {
    nombre: (c.clientName || c.honoree || "").split(" ")[0], homenajeado: c.honoree || "",
    dia: session?.date ? deps.sessionSpeechDateText(session) : "", hora: session?.time ? deps.sessionSpeechTimeText(session.time) : "",
    lugar: session?.location ? (isSalonSession(session) ? deps.sessionPlaceName(session.location) : session.location) : "", mapa: session ? deps.sessionMapsUrl(session) : "",
    sesion: sessionLabel(c, session),
    cuando: session?.date ? (session.date === todayIso() ? "hoy" : session.date === addDays(todayIso(), 1) ? "mañana" : `el ${deps.sessionSpeechDateText(session)}`) : "",
    ...extra,
  };
}
// Los mensajes de Books van al GRUPO del cliente (se copian y se abre el grupo
// para pegarlos). Si no tiene grupo cargado, app.js abre el chat privado.
function openWhatsapp(c, text) { return Boolean(deps.sendToGroup(c.id, text)); }
async function sendLink(clientId) {
  const c = clientById(clientId); if (!c) return;
  try {
    const link = await ensureLink(clientId);
    const text = fill(messages().link, messageValues(c, null, { link: linkUrl(link.token) }));
    if (openWhatsapp(c, text)) deps.addHistory(clientId, { type: "booking_link_sent", text: "Link de reserva de book enviado al grupo de WhatsApp" });
  } catch (e) { console.error(e); deps.toast("No se pudo crear el link de reserva"); }
}
async function copyLink(clientId) {
  try { const link = await ensureLink(clientId); await navigator.clipboard.writeText(linkUrl(link.token)); deps.toast("Link copiado"); deps.render(); }
  catch (e) { console.error(e); deps.toast("No se pudo copiar el link"); }
}

// ── Aprobar / rechazar ──────────────────────────────────────────────────
// Al aprobar, la sesión se guarda sola en el Google Calendar conectado
// (Edge Function google-calendar-write). Si falla, queda el botón manual.
async function decide(requestId, accept, opts = {}) {
  const r = requests.find((x) => x.id === requestId); if (!r) return;
  const c = clientById(r.client_id);
  if (accept) {
    const st = slotStatus(r.session_date, r.salon, r.session_time, availability, takenSessions(r.client_id));
    if (!st.free && !confirm(`Ojo: ${REASON_TEXT[st.reason] || "ese turno ya no figura libre"}. ¿Aprobar igual?`)) return;
  }
  const now = new Date().toISOString();
  const patch = accept ? { status: "accepted", decided_at: now, applied_at: now } : { status: "rejected", decided_at: now };
  const { error } = await supabase.from("session_requests").update(patch).eq("id", r.id);
  if (error) { console.error(error); deps.toast("No se pudo guardar"); return; }
  Object.assign(r, patch);
  if (accept && c) {
    deps.applySession(c.id, { date: r.session_date, time: r.session_time, location: r.salon, notes: [r.client_note, travelText(r)].filter(Boolean).join("\n") }, "Pedido del cliente aprobado");
    const text = deps.speechMessage(c, "sessionConfirmed");
    openWhatsapp(c, text);
    // Se guarda sola en el Google Calendar conectado (fotoyvideojanosquinta@gmail.com).
    const cal = await deps.saveSessionToCalendar(c.id);
    if (cal?.ok) { const cc = clientById(c.id); if (cc?.photoSession) deps.addHistory(c.id, { type: "gcal_opened", text: "Sesión guardada automáticamente en Google Calendar", sessionDate: cc.photoSession.date, sessionTime: cc.photoSession.time, location: cc.photoSession.location }); }
    else deps.toast(cal?.error === "needs_reconnect" || cal?.error === "not_connected"
      ? "Aprobada. No se guardó en Google Calendar: reconectalo (arriba en Books) o usá \"Agregar a Calendar\"."
      : "Aprobada. No se pudo guardar en Google Calendar: usá \"Agregar a Calendar\" en Próximas sesiones.");
  } else if (c) {
    deps.addHistory(c.id, { type: "booking_rejected", text: `Pedido de book rechazado (${r.session_date} ${r.session_time} · ${r.salon})` });
    if (!opts.quiet) deps.toast("Pedido rechazado. El cliente ya puede elegir otro turno desde el mismo link: avisale por el grupo.");
  }
  requests = requests.filter((x) => x.status === "pending" || x.status === "accepted");
  deps.render();
}

// ── Rechazar con propuesta de otras fechas (ventana) ───────────────────
// Al rechazar se abre una ventana con el calendario de los próximos días:
// salones y horarios libres (VANTIS + nuestras sesiones). Si ese día ya
// tenemos una sesión, solo se ofrece ese salón (no nos trasladamos el mismo
// día) y se marca "Ya estamos en …". Lo elegido va al mensaje para el grupo.
let rejectState = null; // { requestId, picks: [{date,salon,time}], onlyOurs, days }
const MAX_PICKS = 4;
function rejectDialog() {
  let dlg = document.getElementById("bkRejectDialog");
  if (!dlg) { dlg = document.createElement("dialog"); dlg.id = "bkRejectDialog"; dlg.className = "modal bk-reject"; document.body.appendChild(dlg); dlg.addEventListener("close", () => { rejectState = null; }); }
  return dlg;
}
function salonsForClient(c) { return (c?.addons || []).includes("sansSouci") ? SESSION_SALONS : SESSION_SALONS.filter((x) => x !== "Sans Souci"); }
function rejectOptions(r) {
  const c = clientById(r.client_id); const taken = takenSessions(r.client_id).filter((x) => !(x.date === r.session_date && x.time === r.session_time && x.salon === r.salon));
  const start = addDays(todayIso(), Math.max(1, cfg().minNoticeDays));
  const limit = c?.eventDate ? addDays(c.eventDate, -1) : addDays(start, 45);
  const days = [];
  for (let d = start; d <= limit && days.length < 30; d = addDays(d, 1)) {
    if (isHoliday(d) || !isBookableWeekday(d)) continue;
    const ours = [...new Set(taken.filter((x) => x.date === d && x.salon).map((x) => x.salon))];
    const options = salonsForClient(c).map((salon) => ({ salon, slots: SESSION_SLOTS.filter((t) => slotStatus(d, salon, t, availability, taken).free) })).filter((o) => o.slots.length);
    if (options.length) days.push({ date: d, ours, options, conditional: isConditionalDay(d) });
  }
  return days;
}
const shortDay = (d) => new Intl.DateTimeFormat("es-AR", { weekday: "short", day: "numeric", month: "short" }).format(new Date(`${d}T12:00:00`));
function pickKey(p) { return `${p.date}|${p.salon}|${p.time}`; }
function optionText(p) { return `• ${deps.sessionSpeechDateText({ date: p.date, time: p.time })}, ${deps.sessionSpeechTimeText(p.time)}, en ${deps.sessionPlaceName(p.salon)}${isConditionalDay(p.date) ? " (viernes, condicional)" : ""}`; }
function rejectMessage(r, c) {
  const reason = document.getElementById("bkRejReason")?.value || REJECT_REASONS[0];
  const picks = rejectState.picks;
  const opciones = picks.length ? `${picks.length === 1 ? "Les proponemos esta opción" : "Les proponemos estas opciones"}:\n${picks.map(optionText).join("\n")}\n\nSi alguna les sirve, solicítenla desde el link (o avísennos por acá).\n\n` : "";
  return fill(messages().reject, messageValues(c, null, { motivo: reason, opciones, link: "{link}", dia_pedido: `${deps.sessionSpeechDateText({ date: r.session_date, time: r.session_time })} a las ${deps.sessionSpeechTimeText(r.session_time)} en ${deps.sessionPlaceName(r.salon)}` }));
}
function renderRejectDialog() {
  const r = requests.find((x) => x.id === rejectState?.requestId); const c = r && clientById(r.client_id); if (!r || !c) return;
  const dlg = rejectDialog();
  const days = rejectState.onlyOurs ? rejectState.days.filter((d) => d.ours.length) : rejectState.days;
  const sel = new Set(rejectState.picks.map(pickKey));
  const keepMsg = document.getElementById("bkRejMsg");
  const msg = rejectState.msgEdited && keepMsg ? keepMsg.value : rejectMessage(r, c);
  dlg.innerHTML = `<form method="dialog" onsubmit="return false;">
    <div class="modal-head"><div><p class="eyebrow">Rechazar solicitud</p><h2>${esc(c.honoree)} <span class="muted">#${esc(c.code)}</span></h2><p class="muted">Pidió ${esc(shortDay(r.session_date))} · ${esc(r.session_time)} · ${esc(deps.sessionPlaceName(r.salon))}</p></div><button class="icon-btn" type="button" data-bk-rej-close aria-label="Cerrar">×</button></div>
    <label class="fl">Motivo<select id="bkRejReason">${REJECT_REASONS.map((x) => `<option ${rejectState.reason === x ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
    <div class="bk-rej-head"><strong>Ofrecerle otras opciones</strong> <span class="muted">(hasta ${MAX_PICKS}) · ${rejectState.picks.length} elegida${rejectState.picks.length === 1 ? "" : "s"}</span>
      <label class="bk-check"><input type="checkbox" id="bkRejOurs" ${rejectState.onlyOurs ? "checked" : ""}> Solo días en que ya estamos en un salón</label></div>
    <div class="bk-rej-days">${days.length ? days.map((d) => `<div class="bk-rej-day${d.ours.length ? " ours" : ""}"><div class="bk-rej-date"><b>${esc(shortDay(d.date))}</b>${d.ours.length ? `<small class="bk-warn">Ya estamos en ${esc(d.ours.join(", "))}</small>` : ""}${d.conditional ? `<small class="muted">Viernes condicional</small>` : ""}</div><div class="bk-rej-opts">${d.options.map((o) => `<span class="bk-rej-salon">${esc(o.salon)}</span>${o.slots.map((t) => { const k = pickKey({ date: d.date, salon: o.salon, time: t }); return `<button type="button" class="bk-rej-slot${sel.has(k) ? " sel" : ""}" data-bk-rej-pick="${esc(k)}" aria-pressed="${sel.has(k)}">${t}</button>`; }).join("")}`).join("")}</div></div>`).join("") : `<p class="muted">No hay turnos libres en los próximos días${rejectState.onlyOurs ? " en días en que ya estamos en un salón" : ""}.</p>`}</div>
    <label class="fl">Mensaje para el grupo (el link se agrega solo)<textarea id="bkRejMsg" rows="7">${esc(msg)}</textarea></label>
    <div class="modal-actions"><button class="secondary-btn" type="button" data-bk-rej-close>Cancelar</button><button class="danger-btn" type="button" data-bk-rej-confirm>Rechazar y avisar en el grupo</button></div>
  </form>`;
  if (!dlg.open) dlg.showModal();
}
function openReject(requestId) {
  const r = requests.find((x) => x.id === requestId); if (!r) return;
  rejectState = { requestId, picks: [], onlyOurs: false, days: rejectOptions(r), reason: REJECT_REASONS[0], msgEdited: false };
  // Si ese día ya estamos en otro salón, arrancamos con ese motivo.
  if (takenSessions(r.client_id).some((x) => x.date === r.session_date && x.salon && x.salon !== r.salon)) rejectState.reason = REJECT_REASONS[0];
  else rejectState.reason = REJECT_REASONS[1];
  renderRejectDialog();
}
async function confirmReject() {
  const r = requests.find((x) => x.id === rejectState?.requestId); const c = r && clientById(r.client_id); if (!r || !c) return;
  const text = document.getElementById("bkRejMsg").value;
  const picks = [...rejectState.picks];
  rejectDialog().close();
  await decide(r.id, false, { quiet: true });
  try {
    const link = await ensureLink(c.id);
    const full = text.includes("{link}") ? text.split("{link}").join(linkUrl(link.token)) : `${text}\n${linkUrl(link.token)}`;
    if (openWhatsapp(c, full)) deps.addHistory(c.id, { type: "booking_rejected_notified", text: `Solicitud rechazada y avisada en el grupo${picks.length ? ` · opciones ofrecidas: ${picks.map((p) => `${p.date} ${p.time} ${p.salon}`).join(" / ")}` : ""}` });
  } catch (e) { console.error(e); deps.toast("Rechazada, pero no se pudo armar el link: mandalo desde la ficha"); }
  deps.render();
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("#bkRejectDialog button"); if (!b || !rejectState) return;
  if (b.hasAttribute("data-bk-rej-close")) { rejectDialog().close(); return; }
  if (b.hasAttribute("data-bk-rej-confirm")) { confirmReject(); return; }
  const k = b.dataset.bkRejPick; if (!k) return;
  const [date, salon, time] = k.split("|");
  const i = rejectState.picks.findIndex((p) => pickKey(p) === k);
  if (i >= 0) rejectState.picks.splice(i, 1);
  else if (rejectState.picks.length >= MAX_PICKS) { deps.toast(`Podés ofrecer hasta ${MAX_PICKS} opciones`); return; }
  else rejectState.picks.push({ date, salon, time });
  rejectState.picks.sort((a, b2) => pickKey(a).localeCompare(pickKey(b2)));
  renderRejectDialog();
});
document.addEventListener("change", (e) => {
  if (!rejectState) return;
  if (e.target.id === "bkRejOurs") { rejectState.onlyOurs = e.target.checked; renderRejectDialog(); }
  if (e.target.id === "bkRejReason") { rejectState.reason = e.target.value; renderRejectDialog(); }
});
document.addEventListener("input", (e) => { if (rejectState && e.target.id === "bkRejMsg") rejectState.msgEdited = true; });

// ── Recordatorio y suspensión ───────────────────────────────────────────
function upcomingSessions(days) {
  const today = todayIso(), until = addDays(today, days);
  return deps.getClients().filter((c) => c.photoSession?.date && c.photoSession.date >= today && c.photoSession.date <= until)
    .sort((a, b) => (a.photoSession.date + a.photoSession.time).localeCompare(b.photoSession.date + b.photoSession.time));
}
function inCalendar(c) { return (c.history || []).some((h) => h.type === "gcal_opened" && h.sessionDate === c.photoSession?.date && h.sessionTime === c.photoSession?.time && h.location === c.photoSession?.location); }
function markCalendar(c) { if (c?.photoSession) deps.addHistory(c.id, { type: "gcal_opened", text: "Evento de Google Calendar abierto para guardar", sessionDate: c.photoSession.date, sessionTime: c.photoSession.time, location: c.photoSession.location }); }
function calendarButton(c) {
  const url = deps.calendarUrl(c.id); if (!url) return "";
  return `<a class="${inCalendar(c) ? "ghost-btn" : "secondary-btn"} bk-link" href="${esc(url)}" target="_blank" rel="noopener" data-bk-cal="${c.id}">${inCalendar(c) ? "Calendar ✓" : "Agregar a Calendar"}</a>`;
}
function reminded(c) { return (c.history || []).some((h) => h.type === "session_reminder" && h.sessionDate === c.photoSession?.date && h.sessionTime === c.photoSession?.time); }
function sendReminder(clientId) {
  const c = clientById(clientId); if (!c?.photoSession) return;
  const text = fill(messages().reminder, messageValues(c, c.photoSession));
  if (openWhatsapp(c, text)) deps.addHistory(clientId, { type: "session_reminder", text: "Recordatorio de sesión enviado al grupo de WhatsApp", sessionDate: c.photoSession.date, sessionTime: c.photoSession.time });
}
async function suspend(clientId, reason) {
  const c = clientById(clientId); if (!c?.photoSession) return;
  const previous = { ...c.photoSession };
  deps.suspendSession(clientId, reason);
  // Si la sesión se había guardado sola en Google Calendar, se borra de ahí.
  deps.removeSessionFromCalendar(clientId, previous).catch?.(() => {});
  const ids = requests.filter((r) => r.client_id === clientId).map((r) => r.id);
  if (ids.length) { await supabase.from("session_requests").update({ status: "cancelled", decided_at: new Date().toISOString() }).in("id", ids); requests = requests.filter((r) => !ids.includes(r.id)); }
  toNotify.push({ clientId, reason, session: previous });
}
async function notifySuspended(clientId) {
  const item = toNotify.find((x) => x.clientId === clientId); const c = clientById(clientId); if (!item || !c) return;
  try {
    const link = await ensureLink(clientId);
    const text = fill(messages().suspend, messageValues(c, item.session, { motivo: item.reason, link: linkUrl(link.token) }));
    if (openWhatsapp(c, text)) { toNotify = toNotify.filter((x) => x.clientId !== clientId); deps.addHistory(clientId, { type: "booking_link_sent", text: "Aviso de suspensión + link para reprogramar enviado" }); }
  } catch (e) { console.error(e); deps.toast("No se pudo crear el link"); }
  deps.render();
}

// ── Vista "Books" ───────────────────────────────────────────────────────
function lastUpdate() {
  const t = availabilityRows.reduce((m, r) => (r.fetched_at > m ? r.fetched_at : m), "");
  return t ? new Intl.DateTimeFormat("es-AR", { dateStyle: "short", timeStyle: "short" }).format(new Date(t)) : "";
}
function sessionLine(c, s) { const kind = s.location && !isSalonSession(s) ? ` <span class="bk-tag">${esc(sessionKind(c, s).replace(/^(el|la) /, ""))}</span>` : ""; return `<strong>${esc(c.honoree)}</strong> <span class="muted">#${esc(c.code)}</span>${kind}<br><span>${esc(deps.dateText(s.date))} · ${esc(s.time)} · ${esc(s.location || s.salon)}</span>`; }

// Viático del pedido (calculado por el link del cliente desde el salón de su fiesta).
function money(n) { return "$" + Math.round(Number(n) || 0).toLocaleString("es-AR"); }
function travelText(r) {
  if (r.travel_km == null) return "";
  const km = (n) => String(Math.round(Number(n) * 10) / 10).replace(".", ",");
  return Number(r.travel_extra_km) > 0
    ? `Viático: ${km(r.travel_km)} km ida y vuelta · ${km(r.travel_extra_km)} km excedentes = ${money(r.travel_amount)}`
    : `Viático: ${km(r.travel_km)} km ida y vuelta · sin cargo (dentro de los 40 km)`;
}

function pendingHtml() {
  const list = requests.filter((r) => r.status === "pending");
  if (!list.length) return `<p class="muted">No hay pedidos esperando.</p>`;
  return list.map((r) => {
    const c = clientById(r.client_id); if (!c) return "";
    const st = slotStatus(r.session_date, r.salon, r.session_time, availability, takenSessions(r.client_id));
    return `<div class="bk-row"><div>${sessionLine(c, { date: r.session_date, time: r.session_time, location: r.salon })}${r.client_note ? `<br><small class="muted">“${esc(r.client_note)}”</small>` : ""}${travelText(r) ? `<br><small class="${Number(r.travel_extra_km) > 0 ? "bk-warn" : "muted"}">${esc(travelText(r))}</small>` : (isSalonSession({ location: r.salon }) ? "" : `<br><small class="bk-warn">Viático sin calcular: revisalo con el cliente</small>`)}${st.free ? "" : `<br><small class="bk-warn">${esc(REASON_TEXT[st.reason] || "")}</small>`}${isConditionalDay(r.session_date) ? `<br><small class="bk-warn">${esc(CONDITIONAL_TEXT)}</small>` : ""}</div><div class="bk-actions"><button class="primary-btn" data-bk-approve="${r.id}">Aprobar</button><button class="ghost-btn" data-bk-reject="${r.id}">Rechazar</button></div></div>`;
  }).join("");
}
function upcomingHtml() {
  const list = upcomingSessions(400);
  if (!list.length) return `<p class="muted">No hay sesiones confirmadas por delante.</p>`;
  const soon = addDays(todayIso(), 2);
  return list.map((c) => {
    const s = c.photoSession; const due = s.date <= soon;
    const form = suspendOpen === c.id ? `<div class="bk-suspend"><label class="fl">Motivo<select data-bk-reason="${c.id}">${SUSPEND_REASONS.map((r) => `<option>${esc(r)}</option>`).join("")}</select></label><div class="bk-actions"><button class="danger-btn" data-bk-suspend-ok="${c.id}">Confirmar suspensión</button><button class="ghost-btn" data-bk-suspend-cancel>Cancelar</button></div></div>` : "";
    return `<div class="bk-row"><div>${sessionLine(c, s)}${due ? `<br><small class="${reminded(c) ? "muted" : "bk-warn"}">${reminded(c) ? "Recordatorio enviado" : "Faltan menos de 48 h: mandá el recordatorio"}</small>` : ""}</div><div class="bk-actions">${due ? `<button class="${reminded(c) ? "ghost-btn" : "primary-btn"}" data-bk-remind="${c.id}">${reminded(c) ? "Recordar de nuevo" : "Recordar"}</button>` : ""}<button class="secondary-btn" data-bk-change="${c.id}" title="Cambiar día, horario o salón (por ejemplo, si lo arreglaste con el cliente por WhatsApp)">Cambiar</button>${calendarButton(c)}<button class="ghost-btn" data-bk-suspend="${c.id}">Suspender</button></div>${form}</div>`;
  }).join("");
}
function dayHtml() {
  const matches = dayFilter.date ? deps.getClients().filter((c) => c.photoSession?.date === dayFilter.date && (!dayFilter.salon || c.photoSession.location === dayFilter.salon)) : [];
  return `<p class="muted">Para cuando se cae un salón o llueve: suspende todas las sesiones de ese día (y salón) y te deja los avisos listos.</p>
  <div class="bk-dayform"><label class="fl">Día<input type="date" id="bkDayDate" value="${esc(dayFilter.date)}"></label><label class="fl">Salón<select id="bkDaySalon"><option value="">Todos</option>${SESSION_SALONS.map((s) => `<option ${dayFilter.salon === s ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label><label class="fl">Motivo<select id="bkDayReason">${SUSPEND_REASONS.map((r) => `<option>${esc(r)}</option>`).join("")}</select></label></div>
  ${dayFilter.date ? (matches.length ? `<p>${matches.length} sesión${matches.length === 1 ? "" : "es"}: ${matches.map((c) => esc(c.honoree)).join(", ")}</p><button class="danger-btn" id="bkDaySuspend">Suspender ${matches.length === 1 ? "esta sesión" : `estas ${matches.length} sesiones`}</button>` : `<p class="muted">No hay sesiones ese día${dayFilter.salon ? " en ese salón" : ""}.</p>`) : ""}`;
}
function notifyHtml() {
  if (!toNotify.length) return "";
  return `<div class="panel bk-panel bk-alert"><div class="panel-head"><h2>Avisar a estos clientes</h2><span class="muted">Suspendidas · el mensaje lleva el link para elegir otro turno</span></div>${toNotify.map((x) => { const c = clientById(x.clientId); return c ? `<div class="bk-row"><div><strong>${esc(c.honoree)}</strong><br><span class="muted">${esc(x.reason)}</span></div><div class="bk-actions"><button class="primary-btn" data-bk-notify="${c.id}">Avisar en el grupo</button></div></div>` : ""; }).join("")}</div>`;
}
function waitingRebookHtml() {
  const list = deps.getClients().filter((c) => !c.photoSession?.date && !pendingRequestFor(c.id) && (() => { const h = [...(c.history || [])].reverse().find((x) => x.type === "photo_session" || x.type === "photo_session_suspended" || x.type === "rebook_dismissed"); return h?.type === "photo_session_suspended"; })() && c.eventDate >= todayIso());
  if (!list.length) return `<p class="muted">Nadie esperando nuevo turno.</p>`;
  return list.map((c) => `<div class="bk-row"><div><strong>${esc(c.honoree)}</strong> <span class="muted">#${esc(c.code)} · evento ${esc(deps.dateText(c.eventDate))}</span></div><div class="bk-actions"><button class="ghost-btn" data-bk-send-link="${c.id}">Reenviar link</button><button class="ghost-btn" data-bk-dismiss-wait="${c.id}" title="Sacarlo de esta lista (por ejemplo, si fue una prueba o ya lo arreglaste por otro lado)">Quitar de la lista</button></div></div>`).join("");
}
// ── Viernes condicionales: si VANTIS marca un evento ese día en el salón,
// la sesión hay que reprogramarla (norma de Pablo).
function fridayAtRisk() {
  const today = todayIso();
  return deps.getClients().filter((c) => {
    const s = c.photoSession;
    if (!s?.date || s.date < today || !isSalonSession(s) || !isConditionalDay(s.date)) return false;
    const row = availability.get(`${s.date}|${s.location}`);
    return Boolean(row?.has_event);
  }).sort((a, b) => a.photoSession.date.localeCompare(b.photoSession.date));
}
function fridayAtRiskHtml() {
  const list = fridayAtRisk();
  if (!list.length) return "";
  return `<div class="panel bk-panel bk-alert"><div class="panel-head"><h2>Viernes para reprogramar</h2><span class="muted">Entró un evento en el salón · el aviso lleva el link para elegir otro turno</span></div>${list.map((c) => `<div class="bk-row"><div>${sessionLine(c, c.photoSession)}<br><small class="bk-warn">Hay evento en el salón ese viernes (VANTIS)</small></div><div class="bk-actions"><button class="danger-btn" data-bk-suspend-event="${c.id}">Suspender y avisar</button></div></div>`).join("")}</div>`;
}

// ── Días bloqueados a mano (vacaciones, otro trabajo, etc.) ─────────────
let blockForm = { from: "", to: "" };
function blockedHtml() {
  const today = todayIso();
  const list = cfg().blockedDays.filter((d) => d >= today).sort();
  const fmt = (d) => new Intl.DateTimeFormat("es-AR", { weekday: "short", day: "numeric", month: "short" }).format(new Date(`${d}T12:00:00`));
  return `<p class="muted">Los días bloqueados no se ofrecen en el link del cliente ni en tu agendador (en ningún salón). Para un solo día, dejá "Hasta" vacío.</p>
  <div class="bk-dayform"><label class="fl">Desde<input type="date" id="bkBlockFrom" min="${today}" value="${esc(blockForm.from)}"></label><label class="fl">Hasta<input type="date" id="bkBlockTo" min="${today}" value="${esc(blockForm.to)}"></label><div class="bk-actions" style="align-self:flex-end"><button class="primary-btn" id="bkBlockAdd">Bloquear</button></div></div>
  ${list.length ? `<div class="bk-chips">${list.map((d) => `<span class="bk-chip">${esc(fmt(d))}<button type="button" class="bk-chip-x" data-bk-unblock="${d}" aria-label="Desbloquear ${esc(fmt(d))}">×</button></span>`).join("")}</div>` : `<p class="muted">No tenés días bloqueados.</p>`}`;
}
function saveBlocked(days) {
  const booking = { ...(deps.getSettings()?.booking || {}), blockedDays: [...new Set(days)].sort() };
  deps.saveBookingSettings(booking);
  availability = indexAvailability(availabilityRows, booking.blockedDays);
  deps.render();
}
function addBlocked() {
  const from = document.getElementById("bkBlockFrom").value, to = document.getElementById("bkBlockTo").value || from;
  if (!from) { deps.toast("Elegí el día a bloquear"); return; }
  if (to < from) { deps.toast("\"Hasta\" tiene que ser después de \"Desde\""); return; }
  const days = [];
  for (let d = from; d <= to && days.length < 366; d = addDays(d, 1)) days.push(d);
  const taken = deps.getClients().filter((c) => c.photoSession?.date && days.includes(c.photoSession.date));
  if (taken.length && !confirm(`Ojo: ya hay sesión agendada en esos días (${taken.map((c) => c.honoree).join(", ")}). Bloquear no la suspende. ¿Bloquear igual?`)) return;
  blockForm = { from: "", to: "" };
  saveBlocked([...cfg().blockedDays, ...days]);
  deps.toast(days.length === 1 ? "Día bloqueado" : `${days.length} días bloqueados`);
}

function settingsHtml() {
  const b = cfg(), m = messages();
  return `<details class="panel bk-panel"><summary class="panel-head rates-summary"><h2>Normas y mensajes de reserva</h2><span class="collapse-icon">▶</span></summary><div class="panel-body stack">
    <label class="bk-check"><input type="checkbox" id="bkAuto" ${b.autoConfirm ? "checked" : ""}> Confirmar solo (sin que yo apruebe) cuando el cliente elige un turno libre</label>
    <label class="fl">Días mínimos de anticipación para reservar<input type="number" id="bkNotice" min="0" max="30" value="${b.minNoticeDays}"></label>
    <label class="fl">Normas que ve el cliente antes de elegir<textarea id="bkRules" rows="8">${esc(b.rules)}</textarea></label>
    <label class="fl">Mensaje con el link<textarea id="bkMsgLink" rows="5">${esc(m.link)}</textarea></label>
    <label class="fl">Recordatorio 48 h<textarea id="bkMsgReminder" rows="5">${esc(m.reminder)}</textarea></label>
    <label class="fl">Aviso de suspensión<textarea id="bkMsgSuspend" rows="5">${esc(m.suspend)}</textarea></label>
    <label class="fl">Aviso de solicitud rechazada<textarea id="bkMsgReject" rows="5">${esc(m.reject)}</textarea></label>
    <p class="template-help">Variables: <code>{nombre}</code> <code>{homenajeado}</code> <code>{link}</code> <code>{dia}</code> <code>{hora}</code> <code>{lugar}</code> <code>{mapa}</code> <code>{motivo}</code> <code>{cuando}</code> (hoy / mañana / el día) <code>{sesion}</code> (ej.: "el book de Sofi" o, si le escribís al homenajeado, solo "el book") · en el aviso de rechazo: <code>{dia_pedido}</code> <code>{opciones}</code></p>
    <div class="modal-actions"><button class="primary-btn" id="bkSaveSettings">Guardar</button></div></div></details>`;
}

export function renderReservas() {
  const view = document.getElementById("booksView");
  if (!view || !deps) return;
  if (status === "error") { view.innerHTML = `<div class="panel"><p class="muted">No se pudieron cargar las reservas: ${esc(loadError)}</p><button class="secondary-btn" data-bk-reload>Reintentar</button></div>`; return; }
  const pend = requests.filter((r) => r.status === "pending").length;
  const gcalBanner = deps.calendarNeedsReconnect() ? `<div class="panel bk-panel bk-alert"><div class="panel-head"><h2>Reconectá Google Calendar</h2><span class="muted">Para que las sesiones que aprobás se guarden solas en el calendario de fotoyvideojanosquinta@gmail.com hace falta darle permiso de edición (una sola vez).</span></div><div class="bk-actions"><button class="primary-btn" data-bk-gcal-connect>Reconectar Google Calendar</button></div></div>` : "";
  view.innerHTML = `${gcalBanner}${fridayAtRiskHtml()}${notifyHtml()}
  <div class="panel bk-panel"><div class="panel-head"><h2>Pedidos para aprobar ${pend ? `<b class="bk-count">${pend}</b>` : ""}</h2><span class="muted">${cfg().autoConfirm ? "Confirmación automática activada" : "Los clientes solicitan; vos aprobás"} · se actualiza solo <button class="ghost-btn" data-bk-refresh title="Buscar pedidos nuevos ahora">↻ Actualizar</button></span></div>${pendingHtml()}</div>
  <div class="panel bk-panel"><div class="panel-head"><h2>Próximas sesiones</h2><span class="muted">Todas las confirmadas · recordatorio 48 h antes</span></div>${upcomingHtml()}</div>
  <div class="panel bk-panel"><div class="panel-head"><h2>Esperando nuevo turno</h2><span class="muted">Sesiones suspendidas</span></div>${waitingRebookHtml()}</div>
  <details class="panel bk-panel"><summary class="panel-head rates-summary"><h2>Bloquear fechas</h2><span class="collapse-icon">▶</span></summary><div class="panel-body">${blockedHtml()}</div></details>
  <details class="panel bk-panel"><summary class="panel-head rates-summary"><h2>Suspender un día completo</h2><span class="collapse-icon">▶</span></summary><div class="panel-body">${dayHtml()}</div></details>
  ${settingsHtml()}
  <p class="muted bk-foot">Disponibilidad de salones (VANTIS): ${availabilityRows.length ? `actualizada ${esc(lastUpdate())}` : "todavía sin datos"}.</p>
  <p class="muted bk-foot">Las sesiones que aprobás se guardan solas en Google Calendar (fotoyvideojanosquinta@gmail.com). <button class="ghost-btn" data-bk-gcal-connect>Conectar / reconectar Google Calendar</button></p>`;
}

// Panel en la ficha del cliente.
export function reservasPanelHtml(c) {
  if (!deps || c.isExternal || !deps.canScheduleSession(c)) return "";
  const pend = pendingRequestFor(c.id);
  const link = links.get(c.id);
  return `<div class="speech-panel bk-client"><div class="speech-panel-head"><h3>Reserva del book</h3><span class="muted">${pend ? `Pidió ${esc(deps.dateText(pend.session_date))} · ${esc(pend.session_time)} · ${esc(pend.salon)} — falta aprobar` : link ? "Link creado" : "El cliente elige día, salón y horario desde un link"}</span></div><div class="speech-buttons"><button class="secondary-btn" type="button" data-bk-send-link="${c.id}">Enviar link al grupo</button><button class="ghost-btn" type="button" data-bk-copy-link="${c.id}">Copiar link</button>${pend ? `<button class="primary-btn" type="button" data-bk-approve="${pend.id}">Aprobar pedido</button>` : ""}${c.photoSession?.date ? `<button class="ghost-btn" type="button" data-bk-suspend-detail="${c.id}">Suspender sesión</button>` : ""}</div></div>`;
}

function saveSettings() {
  const booking = {
    ...(deps.getSettings()?.booking || {}),
    autoConfirm: document.getElementById("bkAuto").checked,
    minNoticeDays: Number(document.getElementById("bkNotice").value || 0),
    rules: document.getElementById("bkRules").value.trim(),
    messages: { link: document.getElementById("bkMsgLink").value.trim(), reminder: document.getElementById("bkMsgReminder").value.trim(), suspend: document.getElementById("bkMsgSuspend").value.trim(), reject: document.getElementById("bkMsgReject").value.trim() },
  };
  deps.saveBookingSettings(booking);
  deps.toast("Normas y mensajes guardados");
}

export function initReservas(dependencies) {
  deps = dependencies;
  setInterval(() => { if (document.visibilityState === "visible") refreshRequests(); }, 60000);
  window.addEventListener("focus", () => refreshRequests());
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshRequests(); });
  document.addEventListener("click", async (e) => {
    const cal = e.target.closest("a[data-bk-cal]");
    if (cal) { const c = clientById(cal.dataset.bkCal); setTimeout(() => markCalendar(c), 0); return; }
    const t = e.target.closest("button"); if (!t) return;
    const d = t.dataset;
    if (d.bkSendLink) { await sendLink(d.bkSendLink); return; }
    if (d.bkCopyLink) { await copyLink(d.bkCopyLink); return; }
    if (d.bkApprove) { await decide(d.bkApprove, true); return; }
    if (t.hasAttribute("data-bk-gcal-connect")) { deps.connectGoogleCalendar(); return; }
    if (d.bkReject) { openReject(d.bkReject); return; }
    if (d.bkRemind) { sendReminder(d.bkRemind); return; }
    if (d.bkDismissWait) {
      const c = clientById(d.bkDismissWait); if (!c) return;
      if (!confirm(`¿Quitar a ${c.honoree} de "Esperando nuevo turno"? No se le avisa nada al cliente.`)) return;
      deps.addHistory(c.id, { type: "rebook_dismissed", text: "Quitado de \"Esperando nuevo turno\" (sin reprogramar)" });
      deps.toast("Quitado de la lista"); deps.render(); return;
    }
    if (d.bkChange) { deps.openSessionForm(d.bkChange); return; }
    if (d.bkSuspend) { suspendOpen = d.bkSuspend; deps.render(); return; }
    if (d.bkSuspendEvent) { await suspend(d.bkSuspendEvent, SUSPEND_REASONS[0]); deps.render(); return; }
    if (t.hasAttribute("data-bk-suspend-cancel")) { suspendOpen = null; deps.render(); return; }
    if (d.bkSuspendOk) {
      const reason = document.querySelector(`[data-bk-reason="${CSS.escape(d.bkSuspendOk)}"]`)?.value || SUSPEND_REASONS[0];
      suspendOpen = null; await suspend(d.bkSuspendOk, reason); deps.render(); return;
    }
    if (d.bkSuspendDetail) {
      const reason = prompt(`Motivo de la suspensión (va en el mensaje al cliente):\n${SUSPEND_REASONS.map((r, i) => `${i + 1}. ${r}`).join("\n")}\n\nEscribí el número o el motivo:`, "1");
      if (reason === null) return;
      const r = SUSPEND_REASONS[Number(reason) - 1] || reason.trim() || SUSPEND_REASONS[0];
      await suspend(d.bkSuspendDetail, r); deps.closeDetail(); deps.setView("books"); return;
    }
    if (d.bkNotify) { await notifySuspended(d.bkNotify); return; }
    if (t.id === "bkDaySuspend") {
      const reason = document.getElementById("bkDayReason").value;
      const list = deps.getClients().filter((c) => c.photoSession?.date === dayFilter.date && (!dayFilter.salon || c.photoSession.location === dayFilter.salon));
      if (!list.length || !confirm(`¿Suspender ${list.length} sesión(es) del ${deps.dateText(dayFilter.date)}? Después te quedan los avisos para mandar.`)) return;
      for (const c of list) await suspend(c.id, reason);
      dayFilter = { date: "", salon: "" }; deps.render(); return;
    }
    if (t.id === "bkSaveSettings") { saveSettings(); return; }
    if (t.id === "bkBlockAdd") { addBlocked(); return; }
    if (d.bkUnblock) { saveBlocked(cfg().blockedDays.filter((x) => x !== d.bkUnblock)); deps.toast("Día desbloqueado"); return; }
    if (t.hasAttribute("data-bk-reload")) { loadReservas(); return; }
    if (t.hasAttribute("data-bk-refresh")) { await refreshRequests(); deps.toast("Pedidos actualizados"); deps.render(); return; }
  });
  document.addEventListener("change", (e) => {
    if (e.target.id === "bkDayDate") { dayFilter.date = e.target.value; renderReservas(); }
    if (e.target.id === "bkDaySalon") { dayFilter.salon = e.target.value; renderReservas(); }
    if (e.target.id === "bkBlockFrom") blockForm.from = e.target.value;
    if (e.target.id === "bkBlockTo") blockForm.to = e.target.value;
  });
}
