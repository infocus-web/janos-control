// ─────────────────────────────────────────────────────────────────────────
// Reglas de turnos para books (sesiones de fotos en salón).
// Lo usan las dos puntas, para que calculen exactamente lo mismo:
//  - app.js / reservas.js (agendador interno de Janos Control)
//  - api/client-booking.js (link de reserva que se le manda al cliente)
//
// Fuente de la disponibilidad de los salones: VANTIS > Books, copiada a la
// tabla salon_book_availability (una fila por salón y día).
// ─────────────────────────────────────────────────────────────────────────

export const SESSION_SALONS = ["Pilar Hotel","Del Viso","Acceso Oeste","Hurlingham","Maschwitz","Benavidez 1","Benavidez 2","Villa de Mayo","Ituzaingó 2","Sans Souci"];
export const SESSION_SLOTS = ["13:00","15:00","17:00"];
// Nuestros books duran 2 horas (turnos 13, 15 y 17: hay 2 h entre book y book).
export const SESSION_MINUTES = 120;
// Los books de VANTIS que no traen hora de fin ocupan el salón 3 horas (norma de VANTIS).
export const VANTIS_BOOK_MINUTES = 180;
// Norma de Pablo: books de lunes a jueves, excepto feriados.
export const SESSION_WEEKDAYS = [1, 2, 3, 4];
// Viernes: se puede pedir, pero es CONDICIONAL: si después se suma un evento
// en el salón ese día, hay que reprogramar. Sábados y domingos, nunca.
export const SESSION_CONDITIONAL_WEEKDAYS = [5];

// Feriados nacionales en días de semana. Fuente: argentina.gob.ar y
// argentina.travel (calendario 2027, 3/12/2026): trasladables 2027 → 21/6,
// 16/8 y 11/10. Faltan los 3 días no laborables con fines turísticos de 2027:
// sumarlos cuando se publiquen.
export const SESSION_HOLIDAYS = new Set([
  "2025-01-01","2025-03-03","2025-03-04","2025-03-24","2025-04-02","2025-04-18","2025-05-01","2025-05-25",
  "2026-01-01","2026-02-16","2026-02-17","2026-03-23","2026-03-24","2026-04-02","2026-04-03","2026-05-25","2026-06-15",
  "2026-07-09","2026-08-17","2026-10-12","2026-11-23","2026-12-07","2026-12-08","2026-12-25",
  "2027-01-01","2027-02-08","2027-02-09","2027-03-24","2027-03-25","2027-03-26","2027-04-02","2027-05-25",
  "2027-06-21","2027-07-09","2027-08-16","2027-10-11","2027-12-08"
]);

export function toMinutes(hm) { const [h, m] = String(hm || "").split(":").map(Number); return (h || 0) * 60 + (m || 0); }
function overlap(aFrom, aTo, bFrom, bTo) { return aFrom < bTo && bFrom < aTo; }
function weekday(dateStr) { return new Date(`${dateStr}T12:00:00`).getDay(); }

export function isSessionWeekday(dateStr) { return SESSION_WEEKDAYS.includes(weekday(dateStr)); }
export function isHoliday(dateStr) { return SESSION_HOLIDAYS.has(dateStr); }
// Viernes (no feriado): turno condicional.
export function isConditionalDay(dateStr) { return SESSION_CONDITIONAL_WEEKDAYS.includes(weekday(dateStr)) && !isHoliday(dateStr); }
// Día en que se puede pedir un book (lunes a jueves, o viernes condicional), sin contar feriados.
export function isBookableWeekday(dateStr) { return isSessionWeekday(dateStr) || SESSION_CONDITIONAL_WEEKDAYS.includes(weekday(dateStr)); }

// Agrupa las filas de salon_book_availability por "fecha|salón".
// blockedDays: días que Pablo bloqueó a mano (no se ofrecen en ningún salón).
export function indexAvailability(rows, blockedDays = []) {
  const map = new Map();
  (rows || []).forEach((r) => map.set(`${r.day}|${r.salon}`, r));
  map.blockedDays = new Set(blockedDays || []);
  return map;
}

// Estado del salón ese día según VANTIS.
// → { ok, reason, conditional } reason: "holiday" | "weekday" | "event" | "blocked" | "nodata"
// conditional: true los viernes (se puede reservar, pero se reprograma si entra un evento).
export function salonDayStatus(dateStr, salon, availability) {
  if (isHoliday(dateStr)) return { ok: false, reason: "holiday" };
  if (!isBookableWeekday(dateStr)) return { ok: false, reason: "weekday" };
  if (availability.blockedDays?.has(dateStr)) return { ok: false, reason: "ownBlocked" };
  const row = availability.get(`${dateStr}|${salon}`);
  if (!row) return { ok: false, reason: "nodata" };
  if (row.has_event) return { ok: false, reason: "event" };
  if (row.blocked || !row.bookable) return { ok: false, reason: "blocked" };
  return { ok: true, reason: "", conditional: isConditionalDay(dateStr) };
}

// ownSessions: sesiones nuestras ya tomadas [{date,time,salon,code}] (sin la
// del cliente que está eligiendo). Si un book de VANTIS tiene el mismo código
// de evento que una sesión nuestra de ese día, es la misma: no se cuenta dos veces.
// → { free, reason } reason: "own" (ya tenemos sesión a esa hora) |
//   "otherSalon" (ese día ya estamos en otro salón) | "full" (VANTIS sin cupo) | salonDayStatus.reason
// ── Viático del book ───────────────────────────────────────────────────
// Los km se cuentan ida y vuelta desde el salón de la FIESTA del cliente
// (Quinta o Pilar Hotel) hasta el lugar del book. 40 km bonificados; lo que
// pasa se cobra con la misma tarifa de la calculadora de viáticos
// (public/viaticos.html): hasta 90 km totales $2.000 por km, después $1.000.
// Coordenadas de cada salón (Google Maps) para que la ruta sea exacta.
export const SALON_COORDS = {
  "Quinta": "-34.4692568,-58.7977026",
  "Pilar Hotel": "-34.4573969,-58.8880006",
  "Del Viso": "-34.4472496,-58.7936733",
  "Acceso Oeste": "-34.6300881,-58.7367376",
  "Hurlingham": "-34.6015691,-58.6521531",
  "Maschwitz": "-34.3782028,-58.7523144",
  "Benavidez 1": "-34.4133638,-58.7050894",
  "Benavidez 2": "-34.4130343,-58.7162762",
  "Villa de Mayo": "-34.5145588,-58.6821507",
  "Ituzaingó 2": "-34.6644271,-58.6730388",
  "Sans Souci": "-34.445773,-58.5426716",
};
export const TRAVEL = { freeKm: 40, tier2UntilKm: 90, tier2Rate: 2000, tier3Rate: 1000 };
// roundTripKm: km totales (ida y vuelta) → { km, extraKm, amount }
export function travelQuote(roundTripKm) {
  const km = Math.round(Math.max(0, Number(roundTripKm) || 0) * 10) / 10;
  const t2 = Math.max(0, Math.min(km, TRAVEL.tier2UntilKm) - TRAVEL.freeKm);
  const t3 = Math.max(0, km - TRAVEL.tier2UntilKm);
  return { km, extraKm: Math.round((t2 + t3) * 10) / 10, amount: Math.round(t2 * TRAVEL.tier2Rate + t3 * TRAVEL.tier3Rate) };
}

// Lugar elegido por el cliente fuera de los salones (plaza, parque, su casa…).
// No depende de VANTIS; valen los mismos días y horarios, y la norma de un
// solo lugar por día (no nos trasladamos de un lugar a otro el mismo día).
export const CUSTOM_PLACE = "__custom__";
export const PLACE_KM_TEXT = "Tenés 40 km de traslado bonificados: 20 km de ida y 20 km de vuelta, contados desde el salón de tu fiesta.";
export const CUSTOM_PLACE_TEXT = "La elección y la reserva del lugar quedan por tu cuenta y a tu cargo.";
export const SANS_SOUCI_TEXT = 'El Palacio Sans Souci no está incluido entre los salones, salvo que hayas contratado el servicio "Book de fotos Palacio Sans Souci".';
export function mentionsSansSouci(text) { return /sans\s*-?\s*souci|san\s+souci/i.test(String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")); }
export function isCustomPlace(place) { return Boolean(place) && !SESSION_SALONS.includes(place); }
export function customSlotStatus(dateStr, place, time, availability, ownSessions) {
  if (isHoliday(dateStr)) return { free: false, reason: "holiday" };
  if (!isBookableWeekday(dateStr)) return { free: false, reason: "weekday" };
  if (availability?.blockedDays?.has(dateStr)) return { free: false, reason: "ownBlocked" };
  const sameDay = (ownSessions || []).filter((s) => s.date === dateStr);
  if (sameDay.some((s) => s.salon && s.salon !== place)) return { free: false, reason: "otherSalon" };
  if (sameDay.some((s) => s.salon === place && s.time === time)) return { free: false, reason: "own" };
  return { free: true, reason: "" };
}
export function freeCustomSlots(dateStr, availability, ownSessions) {
  return SESSION_SLOTS.filter((t) => customSlotStatus(dateStr, CUSTOM_PLACE, t, availability, ownSessions).free);
}

export function slotStatus(dateStr, salon, time, availability, ownSessions) {
  if (isCustomPlace(salon)) return customSlotStatus(dateStr, salon, time, availability, ownSessions);
  const day = salonDayStatus(dateStr, salon, availability);
  if (!day.ok) return { free: false, reason: day.reason };
  const sameDay = (ownSessions || []).filter((s) => s.date === dateStr);
  if (sameDay.some((s) => s.salon && s.salon !== salon)) return { free: false, reason: "otherSalon" };
  if (sameDay.some((s) => s.salon === salon && s.time === time)) return { free: false, reason: "own" };
  const row = availability.get(`${dateStr}|${salon}`);
  const from = toMinutes(time), to = from + SESSION_MINUTES;
  const codes = new Set(sameDay.map((s) => String(s.code || "")).filter(Boolean));
  const vantis = (row.books || []).filter((b) => {
    if (!b.from || (b.code && codes.has(String(b.code)))) return false;
    const bFrom = toMinutes(b.from), bTo = b.to ? toMinutes(b.to) : bFrom + VANTIS_BOOK_MINUTES;
    return overlap(from, to, bFrom, bTo);
  }).length;
  const ours = sameDay.filter((s) => s.salon === salon && overlap(from, to, toMinutes(s.time), toMinutes(s.time) + SESSION_MINUTES)).length;
  if (vantis + ours + 1 > Number(row.capacity || 1)) return { free: false, reason: "full" };
  return { free: true, reason: "" };
}

// Opciones libres de un día: [{ salon, slots: ["13:00", ...] }]
export function freeOptionsForDay(dateStr, availability, ownSessions, salons = SESSION_SALONS) {
  return salons.map((salon) => ({
    salon,
    slots: SESSION_SLOTS.filter((t) => slotStatus(dateStr, salon, t, availability, ownSessions).free),
  })).filter((o) => o.slots.length);
}

export const REASON_TEXT = {
  holiday: "Feriado",
  ownBlocked: "Día bloqueado por vos",
  weekday: "Sábados y domingos no hay books",
  event: "Hay evento en el salón",
  blocked: "El salón no toma books ese día",
  nodata: "Sin datos de VANTIS",
  otherSalon: "Ese día ya hay sesión en otro salón",
  own: "Ya hay una sesión a esa hora",
  full: "Salón sin cupo en VANTIS",
};
export const CONDITIONAL_TEXT = "Viernes condicional: si se suma un evento en el salón, se reprograma";

export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function todayArgentina() { return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); }

// Reglas que el cliente ve antes de elegir (editables en Configuración).
export const DEFAULT_BOOKING_RULES = `• El book se hace en un salón de Jano's, de lunes a jueves (excepto feriados), en el horario que elijas acá.
• El Palacio Sans Souci no está incluido entre los salones, salvo que hayas contratado el servicio "Book de fotos Palacio Sans Souci".
• Los viernes también se pueden pedir, pero son turnos condicionales: si se suma un evento en el salón ese día, vamos a tener que reprogramarlo.
• También podés hacerlo en otro lugar que elijas vos (una plaza, un parque, tu casa). La elección y la reserva de ese lugar quedan por tu cuenta y a tu cargo.
• Tenés 40 km de traslado bonificados: 20 km de ida y 20 km de vuelta, contados desde el salón de tu fiesta. Si el lugar queda más lejos, se suma un viático por los km excedentes: te lo calculamos acá cuando elegís el lugar.
• Lo que elegís acá es una solicitud, no una reserva: queda sujeta a que la confirmemos por WhatsApp. Si esa fecha no se puede, te avisamos y te proponemos otras opciones.
• Si surge un evento en el salón, mal clima u otro imprevisto, puede que tengamos que reprogramar. Te avisamos lo antes posible y elegís un nuevo turno desde este mismo link, sin costo.
• Si necesitás cambiar el día, avisanos con al menos 48 horas de anticipación.
• Si no venís y no avisaste, el nuevo turno queda sujeto a disponibilidad.
• Llegá 15 minutos antes para cambiarte y prepararte.`;

export const DEFAULT_BOOKING_SETTINGS = { autoConfirm: false, minNoticeDays: 2, maxDaysAhead: 120, rules: DEFAULT_BOOKING_RULES };
export function bookingSettings(settings) {
  const b = (settings && typeof settings.booking === "object" && settings.booking) || {};
  return {
    autoConfirm: Boolean(b.autoConfirm),
    minNoticeDays: Number.isFinite(Number(b.minNoticeDays)) ? Math.max(0, Math.min(30, Number(b.minNoticeDays))) : DEFAULT_BOOKING_SETTINGS.minNoticeDays,
    maxDaysAhead: Number.isFinite(Number(b.maxDaysAhead)) ? Math.max(7, Math.min(365, Number(b.maxDaysAhead))) : DEFAULT_BOOKING_SETTINGS.maxDaysAhead,
    rules: String(b.rules || "").trim() || DEFAULT_BOOKING_RULES,
    blockedDays: (Array.isArray(b.blockedDays) ? b.blockedDays : []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))),
  };
}
