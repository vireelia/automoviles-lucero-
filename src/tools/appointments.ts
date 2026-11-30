import { appendToCollection, readCollection, writeCollection, mutateCollectionSync } from "../store.js";
import { envelope } from "../response.js";
import { isGoogleConnected, calendarBusy, calendarCreateEvent, calendarDeleteEvent } from "../integrations/google.js";
import { deliverEmail } from "../email/agent.js";
import { isMadridHoliday } from "../data/holidays-madrid-2026.js";
import { withAppointmentLock } from "./appointment-lock.js";
import { notifyVisitScheduled, notifyVisitCancelled } from "./team-notify.js";
import { createAutoTask } from "./tasks.js";
import { sendWhatsapp } from "./delivery.js";
import { currentVehicles } from "../data/vehicles-current.js";
import { getOfficialStatus } from "./vehicle-state.js";
import { buildNoMatchGuidance } from "./vehicles.js";
import { isUnderHumanControl, isVoiceCallActive } from "./leads.js";
import { markLeadRealIntent, upsertLead, normalizePhone } from "./leads.js";
import { raiseAlert } from "../alerts/alerts.js";
import { isContactoInicialTemplateApproved } from "../integrations/zernio.js";
import { sendVehicleContactTemplateGuardedForAppointment } from "../outbound-guard.js";

function now() {
  return new Date().toISOString();
}

// Horario confirmado por el negocio 29/09/2026 (Sección 21): L-V 09:30-14:00
// y 16:30-19:00; S-D solo con cita previa y confirmación. Corregido
// 26/10/2026 ("el horario es hasta las 19:30") y vuelto a corregir
// 03/11/2026 ("de 4:30 a 7, lo de las 7:30 quítalo") -- cierre real de la
// tarde 19:00, no 19:30.
const WEEKDAY_WINDOWS = [
  { start: 9 * 60 + 30, end: 14 * 60 },
  { start: 16 * 60 + 30, end: 19 * 60 },
];

function parseTime(requested_time?: string): number | null {
  if (!requested_time) return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(requested_time.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isWeekend(requested_date?: string): boolean {
  if (!requested_date) return false;
  const d = new Date(requested_date);
  if (Number.isNaN(d.getTime())) return false;
  const day = d.getUTCDay();
  return day === 0 || day === 6;
}

// Fin de semana O festivo (Comunidad/municipio de Madrid, fuente real en
// holidays-madrid-2026.ts) -- ninguno de los dos admite cita automática.
function isNonBookingDay(requested_date?: string): boolean {
  if (!requested_date) return false;
  return isWeekend(requested_date) || isMadridHoliday(requested_date);
}

function withinWeekdayWindow(minutes: number): boolean {
  return WEEKDAY_WINDOWS.some((w) => minutes >= w.start && minutes <= w.end);
}

function vehicleLabel(vehicleId: string | undefined): string {
  if (!vehicleId) return "el vehículo";
  const v = currentVehicles().find((x) => x.id === vehicleId);
  return v ? `${v.make} ${v.model} ${v.version}`.trim() : "el vehículo";
}

function formatVisitDate(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Madrid" });
}

// Mensaje de confirmación con la hora al cliente (22/10/2026, a petición
// real: "crea un sistema de automatizacion que confirme visitas y le
// envie mensajes de asistencia con la hora"). Solo cuando la cita queda de
// verdad confirmada automáticamente -- nunca para el caso de fin de
// semana/festivo ni cuando falta día u hora, porque ahí no hay nada real
// que confirmar todavía.
// FALLO REAL grave detectado (04/11/2026, "que se les envíe una
// confirmación real por WhatsApp a cada cliente que no sea falso"): esto
// llamaba a sendWhatsapp/sendGmail y solo capturaba una EXCEPCIÓN real --
// pero sendWhatsapp nunca lanza excepción si falla, devuelve
// {status:"denied", error_code:...} con éxito HTTP normal. Si Meta
// rechazaba el envío (ventana de 24h cerrada, plantilla no aprobada,
// etc.), esta función se quedaba calladita y create_appointment seguía
// diciendo "confirmada" como si el cliente SÍ hubiera recibido el aviso,
// cuando en realidad nunca le llegó nada -- una confirmación falsa. Ahora
// devuelve si de verdad se entregó, para que el llamador pueda avisar al
// equipo si no.
async function sendVisitConfirmationMessage(contact: string | undefined, vehicleId: string | undefined, dateStr: string, timeStr: string, appointmentId: string): Promise<boolean> {
  if (!contact) return false;
  const message = `Hola, le escribe Automóviles Lucero. Su visita para ver ${vehicleLabel(vehicleId)} queda confirmada para el ${formatVisitDate(dateStr)} a las ${timeStr}. Le esperamos.`;
  try {
    if (contact.includes("@")) {
      if (!isGoogleConnected()) return false;
      // Excepción explícita (18/11/2026, outbound-guard.ts): confirmación de
      // una visita YA registrada -- señal real del propio sistema, no un
      // contacto proactivo adivinado.
      const result = await deliverEmail(contact, "Visita confirmada -- Automóviles Lucero", message, undefined, { allowProactive: true, reason: "confirmacion_visita_real" });
      return result.status === "sent";
    }
    const result = await sendWhatsapp({ lead_phone: contact, message });
    if (result.status === "ok") return true;
    // FALLO REAL detectado (04/11/2026, "pero la plantilla no estaba
    // activa?" -- sendWhatsapp SOLO intenta texto libre, nunca cae en la
    // plantilla aprobada por Meta como respaldo, a diferencia del flujo
    // de contacto inicial. Si el cliente no escribió en las últimas 24h
    // (caso normal: la IA ya cerró la conversación antes de la cita),
    // esto fallaba siempre aunque la plantilla sí esté aprobada.
    if (!(await isContactoInicialTemplateApproved())) return false;
    // FASE 2D (18/11/2026): releída de la cita en el instante del envío --
    // solo se abre con la plantilla si la cita SIGUE activa (no cancelada,
    // no histórica) ahora mismo, no la que había en memoria al llamar.
    const templateSent = await sendVehicleContactTemplateGuardedForAppointment(contact, vehicleLabel(vehicleId), appointmentId, "confirmacion_visita_real");
    if (!templateSent.ok) return false;
    const retrySent = await sendWhatsapp({ lead_phone: contact, message });
    return retrySent.status === "ok";
  } catch (err) {
    console.error("[appointments] no se pudo enviar el mensaje de confirmación de visita:", err instanceof Error ? err.message : err);
    return false;
  }
}

// Con día y hora reales dentro de horario laboral se confirma sola (ver
// decisión real del negocio más abajo, 22/10/2026) -- sin eso, como mucho
// queda "requested" (Sección 22: CITA != RESERVA). Se valida el horario
// confirmado para no aceptar una solicitud claramente fuera de lo que el
// negocio ya dijo que no atiende.
// ¿Sigue el coche en el stock y sin vender? (id actual, no el de un export viejo)
export function vehicleStillSellable(vehicleId: string): { ok: true } | { ok: false; motivo: string } {
  const existe = currentVehicles().some((v) => v.id === vehicleId);
  if (!existe) return { ok: false, motivo: "no_esta_en_el_stock_actual" };
  if (getOfficialStatus(vehicleId) === "SOLD") return { ok: false, motivo: "vendido" };
  return { ok: true };
}

// Cierre silencioso de visitas de HOY o FUTURAS de coches que ya no están
// (23/11/2026): no avisa a Ramón/José ni al cliente (eso lo hace una persona);
// deja una tarea "llamar" en el CRM para que el equipo avise al cliente.
export async function closeAppointmentsForUnavailableVehicles(opts: { dryRun: boolean; today: string }) {
  const rows = readCollection<any>("appointments", []);
  const aCerrar = rows.filter(
    (a) =>
      (a.status === "requested" || a.status === "confirmed") &&
      a.vehicle_id &&
      !vehicleStillSellable(a.vehicle_id).ok &&
      typeof a.requested_date === "string" &&
      a.requested_date >= opts.today,
  );
  const pasadas = rows.filter(
    (a) => (a.status === "requested" || a.status === "confirmed") && a.vehicle_id && !vehicleStillSellable(a.vehicle_id).ok && typeof a.requested_date === "string" && a.requested_date < opts.today,
  ).length;
  const sinFecha = rows.filter((a) => (a.status === "requested" || a.status === "confirmed") && a.vehicle_id && !vehicleStillSellable(a.vehicle_id).ok && !a.requested_date).length;
  if (!opts.dryRun) {
    for (const a of aCerrar) {
      if (a.google_event_id && isGoogleConnected()) {
        try {
          await calendarDeleteEvent(a.google_event_id);
        } catch (err) {
          console.error("[appointments] no se pudo borrar el evento de Google Calendar:", err instanceof Error ? err.message : String(err));
        }
      }
      mutateCollectionSync<any>("appointments", (items) => {
        const i = items.findIndex((x) => x.id === a.id);
        if (i >= 0) items[i] = { ...items[i], status: "cancelled", cancel_reason: "coche_ya_no_disponible_stock_22_11_2026" };
        return items;
      });
      createAutoTask({
        lead_phone: a.lead_phone ?? null,
        type: "llamar",
        reason: `Avisar al cliente: su visita del ${a.requested_date} ${a.requested_time ?? ""} era para un coche que ya no está en el stock (${vehicleLabel(a.vehicle_id)}). Ofrecerle opciones parecidas.`,
        source_ref: `coche_no_disponible:${a.id}`,
        channel: a.channel ?? null,
        priority: "alta",
        due_at: null,
      });
    }
  }
  return {
    visitas_a_cerrar: aCerrar.map((a) => ({ fecha: a.requested_date, hora: a.requested_time ?? null, telefono: a.lead_phone ?? null, coche: vehicleLabel(a.vehicle_id) })),
    pasadas_sin_tocar: pasadas,
    sin_fecha_sin_tocar: sinFecha,
  };
}

export async function createAppointment(args: {
  lead_phone?: string;
  lead_name?: string;
  vehicle_id?: string;
  appointment_type?: "visita" | "prueba" | "tasacion" | "reserva_comercial";
  requested_date?: string;
  requested_time?: string;
  notes?: string;
  // Canal de origen (20/10/2026, mejora integral del CRM, sección 11.1) --
  // nunca se sobrescribe después de creada. Se guarda vía el spread de abajo.
  channel?: string;
}) {
  // Teléfono siempre en el mismo formato (+34...) al guardar (22/11/2026): antes
  // se guardaba tal cual lo dictaba el cliente ("632988965"), y no coincidía
  // con su ficha ("+34632988965") -- la tarjeta salía "Sin nombre" aunque
  // el cliente sí tuviera nombre.
  if (args.lead_phone) args = { ...args, lead_phone: normalizePhone(args.lead_phone) };
  // Regla del dueño (23/11/2026, "si esos coches no están en Coches.net no
  // podemos hacer visitas de ellos"): no se agenda una visita para un coche que
  // ya no está en el stock. Los ids cambian al reimportar el stock, así que el
  // agente debe volver a buscar el coche antes de darlo por perdido.
  // 23/11/2026 ("mejorar las visitas o reservas reales con vehículos
  // disponibles reales"): una visita, prueba o reserva comercial es SIEMPRE
  // para un coche concreto del stock. Sin vehicle_id no se agenda (la
  // tasación de su coche no lo necesita).
  const tipoCita = args.appointment_type ?? "visita";
  if (!args.vehicle_id && tipoCita !== "tasacion") {
    return envelope({
      status: "denied",
      error_code: "vehicle_required",
      data: {
        message:
          "Falta el coche. Una visita es siempre para un coche concreto del stock: pregunta cuál le interesa (marca y modelo), búscalo con search_vehicles y usa el id que devuelva. Si aún no sabe cuál, enséñale 2-3 opciones reales según su presupuesto o envíale el catálogo, y agenda cuando elija una.",
        ...buildNoMatchGuidance(),
      },
      source: "regla del negocio 23/11/2026: visitas y reservas solo con coches reales disponibles",
    });
  }
  if (args.vehicle_id) {
    const sellable = vehicleStillSellable(args.vehicle_id);
    // Un coche con reserva ya confirmada o fuera de venta tampoco se enseña.
    const cat = currentVehicles().find((v) => v.id === args.vehicle_id);
    const noEnVenta = sellable.ok && (getOfficialStatus(args.vehicle_id) === "RESERVED" || (cat !== undefined && cat.stock_status !== "available"));
    if (!sellable.ok || noEnVenta) {
      return envelope({
        status: "denied",
        error_code: "vehicle_not_available",
        data: {
          motivo: sellable.ok ? "reservado_o_fuera_de_venta" : sellable.motivo,
          message:
            "Ese coche ya no consta en el stock, así que no se puede agendar visita para él todavía. Antes de dárselo por perdido al cliente, vuelve a buscarlo con search_vehicles (marca y modelo): si aparece, usa su id actual y vuelve a intentarlo. Si no aparece, ya no está: díselo con naturalidad y aplica la regla de venta perdida (opciones reales, enlace del catálogo y pedir marca y modelo).",
          ...buildNoMatchGuidance(),
        },
        source: "regla del negocio 23/11/2026: sin visitas de coches que no están en stock",
      });
    }
  }
  const minutes = parseTime(args.requested_time);
  const nonBookingDay = isNonBookingDay(args.requested_date);
  // FALLO REAL grave detectado (21/11/2026, mismo patrón ya encontrado y
  // corregido en create_reservation_pending): esta función nunca llamaba a
  // upsertLead -- una cita real agendada por voz/WhatsApp/correo de un
  // cliente sin ficha previa se quedaba sin nombre ni datos para siempre,
  // aunque el cliente lo hubiera dicho en la conversación.
  if (args.lead_phone) {
    upsertLead({ phone: args.lead_phone, name: args.lead_name, channel: args.channel });
  }

  if (nonBookingDay) {
    const appointment = {
      id: crypto.randomUUID(),
      ...args,
      status: "requested" as const,
      created_at: now(),
    };
    appendToCollection("appointments", appointment);
    markLeadRealIntent(args.lead_phone ?? null); // 03/11/2026: una cita real es intención real, aunque sea fin de semana/festivo.
    // FALLO REAL detectado (05/11/2026, "que solo envie visitas o reservas
    // confirmadas"): esto avisaba a Ramón/José por WhatsApp incluso para
    // citas sin fecha/hora real ("fecha por confirmar") -- nunca se
    // avisa aquí, solo cuando de verdad queda "confirmed" (ver abajo).
    createAutoTask({
      lead_phone: args.lead_phone ?? null,
      type: "confirmar_visita",
      reason: `Confirmar visita del ${args.requested_date ?? "día por fijar"} ${args.requested_time ?? ""}.`,
      source_ref: appointment.id,
      channel: args.channel ?? null,
      due_at: args.requested_date && args.requested_time ? `${args.requested_date}T${args.requested_time}:00` : null,
    });
    return envelope({
      status: "ok",
      data: appointment,
      source: "registro interno (sin agenda real conectada)",
      conflicts: ["Fin de semana o festivo: el negocio solo atiende citas presenciales con confirmación expresa -- dejar muy claro que queda solicitada, no confirmada."],
    });
  }

  if (minutes !== null && !withinWeekdayWindow(minutes)) {
    return envelope({
      status: "denied",
      error_code: "outside_business_hours",
      data: { hours: "L-V 09:30-14:00 y 16:30-19:00" },
      source: "política confirmada por el negocio 29/09/2026",
    });
  }

  // FALLO REAL detectado y decisión real del negocio (22/10/2026, "que
  // confirme la visita porque el equipo no puede comprobar si el coche
  // esta disponible, lo hacemos asi"): antes toda cita quedaba "requested"
  // esperando que una persona la confirmara a mano -- en la práctica eso
  // nunca llegaba a pasar a tiempo (ver caso real de Lucía/Ignacio esta
  // misma semana, visitas perdidas por falta de confirmación a tiempo).
  // Con día y hora reales dentro de horario laboral, se confirma sola --
  // el negocio decide asumir el riesgo de disponibilidad del coche en vez
  // del riesgo de perder la visita por no confirmarla nadie. Día/hora no
  // conocidos (ej. fin de semana/festivo, ya cubierto arriba, o cuando el
  // cliente aún no ha dicho cuándo) siguen "requested" -- no hay nada real
  // que confirmar todavía.
  const canAutoConfirm = Boolean(args.requested_date && args.requested_time);
  const appointment = {
    id: crypto.randomUUID(),
    ...args,
    status: (canAutoConfirm ? "confirmed" : "requested") as "confirmed" | "requested",
    created_at: now(),
  };
  appendToCollection("appointments", appointment);
  markLeadRealIntent(args.lead_phone ?? null); // 03/11/2026: ver nota arriba -- una cita registrada ya es intención real.
  if (canAutoConfirm) {
    // Petición real de Eliud: avisar a Ramón y José SOLO de visitas y
    // reservas CONFIRMADAS. Antes se avisaba también de las que quedaban
    // "solicitadas" (fin de semana, festivo, o sin día y hora), que no son
    // un hecho todavía -- esas quedan en una tarea interna (ver el else),
    // así que no se pierde ninguna, solo deja de sonar el aviso.
    await notifyVisitScheduled({ lead_phone: args.lead_phone ?? null, vehicle_id: args.vehicle_id, requested_date: args.requested_date, requested_time: args.requested_time, channel: args.channel ?? null });
    const entregado = await sendVisitConfirmationMessage(args.lead_phone, args.vehicle_id, args.requested_date!, args.requested_time!, appointment.id);
    if (!entregado) {
      raiseAlert({
        kind: "gestion_portal",
        lead_phone: args.lead_phone ?? null,
        reason: `La confirmación automática de la visita (${args.requested_date} a las ${args.requested_time}) no se pudo entregar al cliente de verdad -- avísale a mano.`,
      });
    }
  } else {
    createAutoTask({
      lead_phone: args.lead_phone ?? null,
      type: "confirmar_visita",
      reason: `Confirmar visita del ${args.requested_date ?? "día por fijar"} ${args.requested_time ?? ""}.`,
      source_ref: appointment.id,
      channel: args.channel ?? null,
      due_at: null,
    });
  }
  return envelope({
    status: "ok",
    data: appointment,
    source: "registro interno (sin agenda real conectada)",
    conflicts: canAutoConfirm ? [] : ["Cita NO confirmada -- falta día u hora. Pendiente de que el cliente concrete cuándo."],
  });
}

export function updateAppointment(args: { appointment_id: string; requested_date?: string; requested_time?: string; notes?: string }) {
  const appointments = readCollection<any>("appointments", []);
  const appt = appointments.find((a) => a.id === args.appointment_id);
  if (!appt) return envelope({ status: "not_found", error_code: "appointment_not_found" });

  if (args.requested_time) {
    const minutes = parseTime(args.requested_time);
    if (minutes !== null && !isNonBookingDay(args.requested_date ?? appt.requested_date) && !withinWeekdayWindow(minutes)) {
      return envelope({ status: "denied", error_code: "outside_business_hours", data: { hours: "L-V 09:30-14:00 y 16:30-19:00" } });
    }
  }

  appt.requested_date = args.requested_date ?? appt.requested_date;
  appt.requested_time = args.requested_time ?? appt.requested_time;
  appt.notes = args.notes ?? appt.notes;
  appt.status = "requested";
  // Bajo bloqueo y releyendo dentro (09/11/2026): antes se reescribía la
  // lista entera leída al principio, así que cualquier cambio hecho por
  // otro proceso en ese hueco (p. ej. la marca de recordatorio enviado del
  // programador) se perdía. Ahora solo se toca ESTA cita.
  mutateCollectionSync<typeof appt>("appointments", (items) => {
    const i = items.findIndex((a) => a.id === appt.id);
    if (i >= 0) items[i] = { ...items[i], requested_date: appt.requested_date, requested_time: appt.requested_time, notes: appt.notes, status: "requested" };
    return items;
  });

  return envelope({ status: "ok", data: appt, source: "registro interno", conflicts: ["Cambio registrado como nueva solicitud -- sigue pendiente de confirmación del negocio."] });
}

export async function cancelAppointment(args: { appointment_id: string; reason?: string }) {
  const appointments = readCollection<any>("appointments", []);
  const appt = appointments.find((a) => a.id === args.appointment_id);
  if (!appt) return envelope({ status: "not_found", error_code: "appointment_not_found" });

  // FALLO REAL detectado (05/11/2026, "porque no podemos activar carolina"
  // -- investigando se encontraron 23 eventos reales en Google Calendar sin
  // ninguna cita viva detrás, bloqueando casi todos los huecos de los
  // próximos 10 días): cancelar una cita nunca liberaba su hueco real en el
  // calendario -- el evento se quedaba ahí para siempre, acumulándose con
  // cada prueba o cancelación real. Ahora, si la cita tenía un evento real
  // (google_event_id), se borra también -- best-effort, nunca bloquea la
  // cancelación si Google falla.
  if (appt.google_event_id && isGoogleConnected()) {
    try {
      await calendarDeleteEvent(appt.google_event_id);
    } catch (err) {
      console.error("[appointments] no se pudo borrar el evento real de Google Calendar al cancelar:", err instanceof Error ? err.message : String(err));
    }
  }

  appt.status = "cancelled";
  appt.cancel_reason = args.reason ?? null;
  // Mismo criterio que en updateAppointment: solo esta cita, bajo bloqueo.
  mutateCollectionSync<typeof appt>("appointments", (items) => {
    const i = items.findIndex((a) => a.id === appt.id);
    if (i >= 0) items[i] = { ...items[i], status: "cancelled", cancel_reason: args.reason ?? null };
    return items;
  });
  await notifyVisitCancelled({ lead_phone: appt.lead_phone, vehicle_id: appt.vehicle_id, requested_date: appt.requested_date, requested_time: appt.requested_time, channel: appt.channel ?? null });

  return envelope({ status: "ok", data: appt, source: "registro interno" });
}

// Hora/fecha real de Madrid ahora mismo, para que el agente sepa de verdad
// si está en horario comercial (necesario para decidir si intentar
// transferir o no -- Sección 5 del encargo de conexión telefónica,
// 13/10/2026: "comprobar horario laboral" antes de transferir). Nunca se le
// pide a la IA que adivine la hora -- se calcula aquí con datos reales.
export function isWithinBusinessHoursNow(): boolean {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Madrid",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const dateStr = `${get("year")}-${get("month")}-${get("day")}`;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  if (isNonBookingDay(dateStr)) return false;
  return withinWeekdayWindow(minutes);
}

// FALLO REAL detectado (14/10/2026): sin esto, Miguel no tenía ninguna forma
// real de saber qué día era hoy -- ni la fecha ni el día de la semana --
// así que cuando el prompt le pedía "comprueba qué día es hoy" antes de
// decidir si hoy es fin de semana/festivo, se lo inventaba (llegó a decir
// que un miércoles real era domingo). Nunca debe adivinarlo: esto se calcula
// aquí con la fecha real de Madrid y se expone en get_business_info.
const WEEKDAY_NAMES_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

export function todayInfo(): { date: string; weekday: string; is_non_booking_day_today: boolean } {
  const dateStr = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" });
  const weekdayIndex = new Date(`${dateStr}T12:00:00`).getDay();
  return {
    date: dateStr,
    weekday: WEEKDAY_NAMES_ES[weekdayIndex],
    is_non_booking_day_today: isNonBookingDay(dateStr),
  };
}

// Madrid, UTC+1/UTC+2 según la época del año. El offset se calcula con Intl
// para que el cambio de horario no desplace las citas una hora.
function madridOffsetMinutes(at: Date): number {
  const tz = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Madrid", timeZoneName: "shortOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value ?? "GMT+1";
  const m = /GMT([+-]\d{1,2})(?::?(\d{2}))?/.exec(tz);
  if (!m) return 60;
  const hours = Number(m[1]);
  const mins = m[2] ? Number(m[2]) : 0;
  return hours * 60 + (hours < 0 ? -mins : mins);
}

function madridLocalToUtcMs(date: string, minutes: number): number {
  const [y, mo, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60);
  return guess - madridOffsetMinutes(new Date(guess)) * 60000;
}

const APPOINTMENT_MINUTES = 60;

// Máximo de huecos que se ofrecen y hasta cuántos días laborables se mira.
const MAX_SLOTS = 6;
const MAX_DAYS_AHEAD = 10;

// Huecos reales de la agenda del negocio (Google Calendar), dentro del horario
// confirmado. Sin Google conectado, sigue devolviendo honestamente "denied"
// para que el prompt recoja la preferencia del cliente en vez de inventar.
export async function getAppointmentSlots() {
  if (!isGoogleConnected()) {
    return envelope({ status: "denied", error_code: "no_calendar_connected", data: null, source: null });
  }
  const slots: { date: string; time: string }[] = [];
  const today = new Date();
  for (let dayOffset = 0; dayOffset <= MAX_DAYS_AHEAD && slots.length < MAX_SLOTS; dayOffset++) {
    const day = new Date(today);
    day.setUTCDate(day.getUTCDate() + dayOffset);
    const dateStr = day.toISOString().slice(0, 10);
    if (isNonBookingDay(dateStr)) continue;

    const dayStartMs = madridLocalToUtcMs(dateStr, WEEKDAY_WINDOWS[0].start);
    const dayEndMs = madridLocalToUtcMs(dateStr, WEEKDAY_WINDOWS[WEEKDAY_WINDOWS.length - 1].end);
    let busy: { start: string; end: string }[] = [];
    try {
      busy = await calendarBusy(new Date(dayStartMs).toISOString(), new Date(dayEndMs).toISOString());
    } catch {
      continue; // si falla la consulta de un día, se prueba con el siguiente
    }

    for (const window of WEEKDAY_WINDOWS) {
      for (let m = window.start; m + APPOINTMENT_MINUTES <= window.end && slots.length < MAX_SLOTS; m += APPOINTMENT_MINUTES) {
        const slotStart = madridLocalToUtcMs(dateStr, m);
        if (dayOffset === 0 && slotStart < Date.now() + 60 * 60000) continue; // hoy, con al menos 1h de margen
        const slotEnd = slotStart + APPOINTMENT_MINUTES * 60000;
        const overlaps = busy.some((b) => Date.parse(b.start) < slotEnd && Date.parse(b.end) > slotStart);
        if (overlaps) continue;
        slots.push({ date: dateStr, time: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}` });
      }
    }
  }
  return envelope({
    status: "ok",
    data: { slots },
    source: "agenda del negocio (Google Calendar)",
    conflicts: slots.length === 0 ? ["No hay huecos libres en los próximos días dentro del horario -- recoge la preferencia del cliente."] : [],
  });
}

// Con Google Calendar conectado: se comprueba que el hueco esté libre antes
// de registrar la cita, y si lo está se crea el evento en la agenda real del
// negocio. La cita sigue en estado "requested" -- no se confirma sola.
//
// Reserva atómica real (Sección 5, encargo de festivos/reservas 13/10/2026):
// todo el bloque comprobar-hueco + crear-cita + crear-evento corre dentro de
// withAppointmentLock, así que dos llamadas concurrentes (dos clientes
// pidiendo el mismo hueco a la vez, o una misma llamada reintentada por n8n)
// nunca pueden colarse entre la comprobación y la creación del otro -- la
// revalidación "inmediatamente antes de crear" es, de hecho, la propia
// comprobación, porque nada más puede ejecutarse mientras el lock está
// tomado. Idempotencia: si ya existe una cita no cancelada para el mismo
// teléfono+fecha+hora, se devuelve esa en vez de crear un duplicado.
export async function createAppointmentWithCalendar(args: Parameters<typeof createAppointment>[0]) {
  return withAppointmentLock(async () => {
    // Red de seguridad real (Fase 3, 18/11/2026, "más allá de los 90s"):
    // esto corre DENTRO del mismo lock real, así que protege igual sea
    // Carolina, Daniel o Miguel/voz quien llame -- a diferencia de
    // checkCrossChannelCollision (capa de conversación, Miguel nunca pasa
    // por ahí), esto es el punto final real donde se persiste el dato.
    if (args.lead_phone && isUnderHumanControl({ phone: args.lead_phone })) {
      return envelope({
        status: "denied",
        error_code: "human_intervention_active",
        source: "un comercial ya está gestionando a este cliente -- la visita no se crea sola mientras tanto.",
      });
    }
    // Coordinación con Miguel/voz: solo bloquea si quien llama NO es la
    // propia llamada activa (si args.channel === "VOICE", es Miguel
    // creando su propia visita durante SU llamada -- nunca se bloquea a
    // sí mismo).
    if (args.lead_phone && args.channel !== "VOICE" && isVoiceCallActive(args.lead_phone)) {
      return envelope({
        status: "denied",
        error_code: "voice_call_active",
        source: "Miguel está atendiendo una llamada real con este mismo cliente ahora mismo -- la visita no se crea en paralelo.",
      });
    }
    const existing = readCollection<{ id: string; lead_phone?: string; vehicle_id?: string; requested_date?: string; requested_time?: string; status: string }>(
      "appointments",
    ).find(
      (a) =>
        a.status !== "cancelled" &&
        a.lead_phone === args.lead_phone &&
        (
          (a.requested_date === args.requested_date && a.requested_time === args.requested_time) ||
          // Mismo cliente + mismo vehículo, visita todavía abierta (sin
          // fecha exacta coincidente) -- caso real que pide la auditoría:
          // Miguel ya creó una visita para este vehículo y este cliente,
          // Carolina no debe crear una segunda aunque proponga otra hora.
          (Boolean(a.vehicle_id) && a.vehicle_id === args.vehicle_id && (a.status === "requested" || a.status === "confirmed"))
        ),
    );
    if (existing) {
      return envelope({
        status: "ok",
        data: existing,
        source: "registro interno (ya existía una visita abierta para este cliente y vehículo -- reintento o duplicado evitado)",
        conflicts: [],
      });
    }

    const minutes = parseTime(args.requested_time);
    const dateOk = Boolean(args.requested_date && /^\d{4}-\d{2}-\d{2}$/.test(args.requested_date));
    if (!isGoogleConnected() || minutes === null || !dateOk || isNonBookingDay(args.requested_date)) {
      return await createAppointment(args);
    }
    const startMs = madridLocalToUtcMs(args.requested_date!, minutes);
    const endMs = startMs + APPOINTMENT_MINUTES * 60000;
    // Si Google no responde (token caducado, caída), la visita se guarda igual en el CRM
    // como pendiente de confirmar: antes se perdía entera (caso real 29/11/2026, invalid_grant).
    let busy: { start: string; end: string }[];
    try {
      busy = await calendarBusy(new Date(startMs).toISOString(), new Date(endMs).toISOString());
    } catch (err) {
      console.error("[create_appointment] Google Calendar no responde, se guarda sin comprobar agenda:", err);
      const aviso = "Agenda de Google sin comprobar (no respondía): revisar que el hueco esté libre al confirmar.";
      return await createAppointment({ ...args, notes: args.notes ? `${args.notes} · ${aviso}` : aviso });
    }
    if (busy.some((b) => Date.parse(b.start) < endMs && Date.parse(b.end) > startMs)) {
      // 23/11/2026 (24% de intentos chocaban): se devuelven ya los huecos
      // libres reales para ofrecer otro al momento, sin otra consulta.
      let alternativas: { date: string; time: string }[] = [];
      try {
        const libres = (await getAppointmentSlots()) as unknown as { data?: { slots?: { date: string; time: string }[] } | null };
        alternativas = (libres.data?.slots ?? []).slice(0, 4);
      } catch { /* sin alternativas: el agente vuelve a pedir get_appointment_slots */ }
      return envelope({
        status: "denied",
        error_code: "slot_busy",
        data: { alternativas },
        source: "agenda del negocio (Google Calendar)",
        conflicts: ["Ese hueco ya está ocupado -- ofrece al momento uno de data.alternativas (son huecos libres reales), sin disculparte de más."],
      });
    }
    const result = await createAppointment(args);
    const registered = result as unknown as { status: string; data: { id: string } | null };
    if (registered.status !== "ok" || !registered.data) return result;

    const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
    const mm = String(minutes % 60).padStart(2, "0");
    const endMinutes = minutes + APPOINTMENT_MINUTES;
    const eh = String(Math.floor(endMinutes / 60)).padStart(2, "0");
    const em = String(endMinutes % 60).padStart(2, "0");
    // Agente que la solicitó (20/10/2026, sección 15: tres identidades) --
    // antes decía siempre "Miguel" aunque viniera de WhatsApp/correo.
    const requestedByAgent = args.channel === "VOICE" ? "Miguel" : args.channel === "EMAIL" ? "Daniel" : args.channel === "WHATSAPP" || args.channel === "CHAT" || args.channel === "FACEBOOK" ? "Carolina" : "el asistente virtual";
    let event: { id: string };
    try {
      event = await calendarCreateEvent({
      summary: `Cita Lucero (${args.appointment_type ?? "visita"}) -- pendiente de confirmar`,
      description: `Solicitada por ${requestedByAgent}. Teléfono: ${args.lead_phone ?? "sin teléfono"}. Vehículo: ${args.vehicle_id ?? "sin vehículo"}. ${args.notes ?? ""}`.trim(),
      startLocal: `${args.requested_date}T${hh}:${mm}:00`,
      endLocal: `${args.requested_date}T${eh}:${em}:00`,
      });
    } catch (err) {
      // La visita ya está guardada en el CRM; solo falta el evento en Google.
      console.error("[create_appointment] visita guardada pero sin evento en Google Calendar:", err);
      return result;
    }

    // Bajo bloqueo, solo este campo de esta cita (09/11/2026): antes se
    // reescribía la lista entera leída al principio de la función, pudiendo
    // perder un cambio concurrente (cancelación, recordatorio marcado).
    mutateCollectionSync<{ id: string; google_event_id?: string }>("appointments", (items) => {
      const i = items.findIndex((a) => a.id === registered.data!.id);
      if (i >= 0) items[i] = { ...items[i], google_event_id: event.id };
      return items;
    });
    return result;
  });
}
