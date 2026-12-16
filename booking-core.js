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
// En VANTIS una sesión normal ocupa el salón 3 horas.
export const SESSION_MINUTES = 180;
// Norma de Pablo: books de lunes a jueves, excepto feriados (aunque VANTIS
// tome books también los viernes).
export const SESSION_WEEKDAYS = [1, 2, 3, 4];

// Feriados nacionales en días de semana. Fuente: argentina.gob.ar y
// cronista.com/feriados (2027). Los trasladables de 2027 (17/6, 17/8, 12/10,
// 20/11) todavía no tienen fecha final publicada: sumarlos cuando salga.
export const SESSION_HOLIDAYS = new Set([
  "2025-01-01","2025-03-03","2025-03-04","2025-03-24","2025-04-02","2025-04-18","2025-05-01","2025-05-25",
  "2026-01-01","2026-02-16","2026-02-17","2026-03-23","2026-03-24","2026-04-02","2026-04-03","2026-05-25","2026-06-15",
  "2026-07-09","2026-08-17","2026-10-12","2026-11-23","2026-12-07","2026-12-08","2026-12-25",
  "2027-01-01","2027-02-08","2027-02-09","2027-03-24","2027-03-25","2027-03-26","2027-04-02","2027-05-25",
  "2027-07-09","2027-12-08"
]);

export function toMinutes(hm) { const [h, m] = String(hm || "").split(":").map(Number); return (h || 0) * 60 + (m || 0); }
function overlap(aFrom, aTo, bFrom, bTo) { return aFrom < bTo && bFrom < aTo; }
function weekday(dateStr) { return new Date(`${dateStr}T12:00:00`).getDay(); }

export function isSessionWeekday(dateStr) { return SESSION_WEEKDAYS.includes(weekday(dateStr)); }
export function isHoliday(dateStr) { return SESSION_HOLIDAYS.has(dateStr); }

// Agrupa las filas de salon_book_availability por "fecha|salón".
// blockedDays: días que Pablo bloqueó a mano (no se ofrecen en ningún salón).
export function indexAvailability(rows, blockedDays = []) {
  const map = new Map();
  (rows || []).forEach((r) => map.set(`${r.day}|${r.salon}`, r));
  map.blockedDays = new Set(blockedDays || []);
  return map;
}

// Estado del salón ese día según VANTIS.
// → { ok, reason } reason: "holiday" | "weekday" | "event" | "blocked" | "nodata"
export function salonDayStatus(dateStr, salon, availability) {
  if (isHoliday(dateStr)) return { ok: false, reason: "holiday" };
  if (!isSessionWeekday(dateStr)) return { ok: false, reason: "weekday" };
  if (availability.blockedDays?.has(dateStr)) return { ok: false, reason: "ownBlocked" };
  const row = availability.get(`${dateStr}|${salon}`);
  if (!row) return { ok: false, reason: "nodata" };
  if (row.has_event) return { ok: false, reason: "event" };
  if (row.blocked || !row.bookable) return { ok: false, reason: "blocked" };
  return { ok: true, reason: "" };
}

// ownSessions: sesiones nuestras ya tomadas [{date,time,salon,code}] (sin la
// del cliente que está eligiendo). Si un book de VANTIS tiene el mismo código
// de evento que una sesión nuestra de ese día, es la misma: no se cuenta dos veces.
// → { free, reason } reason: "own" (ya tenemos sesión a esa hora) |
//   "otherSalon" (ese día ya estamos en otro salón) | "full" (VANTIS sin cupo) | salonDayStatus.reason
export function slotStatus(dateStr, salon, time, availability, ownSessions) {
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
    const bFrom = toMinutes(b.from), bTo = b.to ? toMinutes(b.to) : bFrom + SESSION_MINUTES;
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
  weekday: "Solo lunes a jueves",
  event: "Hay evento en el salón",
  blocked: "El salón no toma books ese día",
  nodata: "Sin datos de VANTIS",
  otherSalon: "Ese día ya hay sesión en otro salón",
  own: "Ya hay una sesión a esa hora",
  full: "Salón sin cupo en VANTIS",
};

export function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function todayArgentina() { return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); }

// Reglas que el cliente ve antes de elegir (editables en Configuración).
export const DEFAULT_BOOKING_RULES = `• El book se hace en un salón de Jano's, de lunes a jueves (excepto feriados), en el horario que elijas acá.
• Tu turno queda reservado cuando te lo confirmamos por WhatsApp.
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
