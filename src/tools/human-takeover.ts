// Human Takeover -- control de intervención humana (01/12/2026).
//
// Fuente ÚNICA de verdad para "¿está una persona del equipo llevando esta
// conversación ahora mismo?". Carolina (WhatsApp) y Daniel (correo) lo
// consultan ANTES de generar una respuesta y otra vez ANTES de enviarla
// (outbound-guard), así que una intervención que llegue mientras la IA está
// pensando también bloquea el envío.
//
// Detección (ver docs/HUMAN-TAKEOVER.md):
//  - WhatsApp: webhook Zernio "message.sent" con source=whatsapp_business_app
//    (escrito desde el móvil, número Coexistence) o sentVia=human (escrito
//    desde el panel de Zernio). Los envíos de Carolina salen con
//    sentVia=api/source=cloud_api y NO cuentan como humanos.
//  - Gmail: sondeo de la carpeta Enviados; un enviado cuyo id no está en la
//    lista de ids que envió Daniel es de una persona.
//  - CRM: las rutas de respuesta manual ya existentes lo registran.
//  - Manual: botones "Tomar control" / "Reactivar agente" / pausa indefinida.
//
// Reactivación: automática tras N minutos sin intervención humana (WhatsApp
// 15, correo 60, editables), sin reenviar nada antiguo: todo mensaje del
// cliente recibido ANTES del último mensaje humano se considera atendido por
// la persona y la IA nunca lo contesta (shouldAgentAnswer).
//
// Identidad entre canales: solo se pausa el otro canal si el lead existe con
// teléfono Y email ciertos en el MISMO registro (findLeadByIdentity, que ya
// exige coincidencia exacta). Nunca se fusiona nada por parecido.

import { claimOnce, mutateCollectionSync, readCollection } from "../store.js";
import { findLeadByIdentity, normalizePhone } from "./leads.js";

export type TakeoverChannel = "whatsapp" | "email";
export type TakeoverSource = "whatsapp_app" | "zernio_panel" | "gmail" | "crm" | "manual";
export type TakeoverState = "HUMAN_ACTIVE" | "AGENT_ACTIVE";

type HistoryEntry = { at: string; action: "human_message" | "take_control" | "reactivate_manual" | "reactivate_auto" | "pause_indefinite"; by: string | null; source: TakeoverSource | "system"; note?: string };

export type TakeoverRecord = {
  key: string; // "wa:34600111222" | "email:cliente@x.com" | "thread:<gmail threadId>"
  channel: TakeoverChannel;
  contact: string;
  state: TakeoverState;
  responsible: string | null;
  last_human_at: string | null;
  indefinite: boolean;
  reactivated_at: string | null;
  history: HistoryEntry[];
};

type TakeoverConfig = { id: "config"; whatsapp_minutes: number; email_minutes: number; updated_at: string; updated_by: string | null };

const COLLECTION = "human_takeover";
const CONFIG_COLLECTION = "human_takeover_config";
const MAX_HISTORY = 50;
export const DEFAULT_MINUTES: Record<TakeoverChannel, number> = { whatsapp: 15, email: 60 };

// ---------- claves ----------

export function waKey(phone: string): string {
  return `wa:${(normalizePhone(phone) ?? phone).replace(/^\+/, "")}`;
}
export function emailKey(email: string): string {
  return `email:${email.trim().toLowerCase()}`;
}
export function threadKey(threadId: string): string {
  return `thread:${threadId}`;
}

// ---------- configuración ----------

export function getTakeoverConfig(): { whatsapp_minutes: number; email_minutes: number } {
  const row = readCollection<TakeoverConfig>(CONFIG_COLLECTION).find((r) => r.id === "config");
  return {
    whatsapp_minutes: row?.whatsapp_minutes ?? DEFAULT_MINUTES.whatsapp,
    email_minutes: row?.email_minutes ?? DEFAULT_MINUTES.email,
  };
}

export function setTakeoverConfig(input: { whatsapp_minutes: number; email_minutes: number }, by: string | null): void {
  const clamp = (n: number, def: number) => (Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? Math.round(n) : def);
  mutateCollectionSync<TakeoverConfig>(CONFIG_COLLECTION, () => [
    {
      id: "config",
      whatsapp_minutes: clamp(input.whatsapp_minutes, DEFAULT_MINUTES.whatsapp),
      email_minutes: clamp(input.email_minutes, DEFAULT_MINUTES.email),
      updated_at: new Date().toISOString(),
      updated_by: by,
    },
  ]);
}

function timeoutMs(channel: TakeoverChannel): number {
  const cfg = getTakeoverConfig();
  return (channel === "whatsapp" ? cfg.whatsapp_minutes : cfg.email_minutes) * 60_000;
}

// ---------- lectura ----------

function isExpired(rec: TakeoverRecord, nowMs: number): boolean {
  if (rec.state !== "HUMAN_ACTIVE" || rec.indefinite || !rec.last_human_at) return false;
  return nowMs - new Date(rec.last_human_at).getTime() >= timeoutMs(rec.channel);
}

// Estado efectivo SIN escribir (la reactivación automática se materializa en
// sweepExpiredTakeovers; aquí basta con no bloquear si ya caducó).
function effective(rec: TakeoverRecord | undefined, nowMs = Date.now()): TakeoverState {
  if (!rec) return "AGENT_ACTIVE";
  if (rec.state === "HUMAN_ACTIVE" && isExpired(rec, nowMs)) return "AGENT_ACTIVE";
  return rec.state;
}

export function getTakeover(key: string): TakeoverRecord | undefined {
  return readCollection<TakeoverRecord>(COLLECTION).find((r) => r.key === key);
}

export function listTakeovers(): TakeoverRecord[] {
  return readCollection<TakeoverRecord>(COLLECTION);
}

export type TakeoverStatus = {
  state: TakeoverState;
  responsible: string | null;
  last_human_at: string | null;
  indefinite: boolean;
  reactivates_at: string | null; // null si indefinida o agente activo
};

export function takeoverStatus(key: string, nowMs = Date.now()): TakeoverStatus {
  const rec = getTakeover(key);
  const state = effective(rec, nowMs);
  if (!rec || state === "AGENT_ACTIVE") return { state: "AGENT_ACTIVE", responsible: rec?.responsible ?? null, last_human_at: rec?.last_human_at ?? null, indefinite: false, reactivates_at: null };
  const reactivates = rec.indefinite || !rec.last_human_at ? null : new Date(new Date(rec.last_human_at).getTime() + timeoutMs(rec.channel)).toISOString();
  return { state, responsible: rec.responsible, last_human_at: rec.last_human_at, indefinite: rec.indefinite, reactivates_at: reactivates };
}

// Claves que aplican a un contacto concreto: la suya, el hilo (correo) y,
// solo con identidad cierta en el mismo lead, la del otro canal.
export function keysFor(input: { channel: TakeoverChannel; contact: string; threadId?: string | null }): string[] {
  const keys = new Set<string>();
  if (input.channel === "whatsapp") keys.add(waKey(input.contact));
  else keys.add(emailKey(input.contact));
  if (input.threadId) keys.add(threadKey(input.threadId));
  return [...keys];
}

/** Guardia central: true si la IA NO debe actuar sobre este contacto/hilo. */
export function isHumanActive(input: { channel: TakeoverChannel; contact: string; threadId?: string | null }, nowMs = Date.now()): boolean {
  const all = readCollection<TakeoverRecord>(COLLECTION);
  return keysFor(input).some((k) => effective(all.find((r) => r.key === k), nowMs) === "HUMAN_ACTIVE");
}

/**
 * Además de isHumanActive: un mensaje del cliente que llegó ANTES (o a la
 * vez) que la última intervención humana ya lo atendió la persona -- la IA
 * nunca lo contesta tras reactivarse (no se reenvía nada antiguo).
 */
export function shouldAgentAnswer(input: { channel: TakeoverChannel; contact: string; threadId?: string | null; inboundAt?: string | number | null }, nowMs = Date.now()): { ok: boolean; reason?: string } {
  if (isHumanActive(input, nowMs)) return { ok: false, reason: "human_active" };
  if (input.inboundAt == null) return { ok: true };
  const inboundMs = typeof input.inboundAt === "number" ? input.inboundAt : new Date(input.inboundAt).getTime();
  if (!Number.isFinite(inboundMs)) return { ok: true };
  const all = readCollection<TakeoverRecord>(COLLECTION);
  for (const k of keysFor(input)) {
    const rec = all.find((r) => r.key === k);
    const marks = [rec?.last_human_at, rec?.reactivated_at].filter(Boolean).map((d) => new Date(d as string).getTime());
    if (marks.some((m) => inboundMs <= m)) return { ok: false, reason: "inbound_before_human_or_reactivation" };
  }
  return { ok: true };
}

// ---------- escritura ----------

function pushHistory(rec: TakeoverRecord, h: HistoryEntry) {
  rec.history = [...rec.history, h].slice(-MAX_HISTORY);
}

function upsert(key: string, channel: TakeoverChannel, contact: string, fn: (rec: TakeoverRecord) => void): void {
  mutateCollectionSync<TakeoverRecord>(COLLECTION, (items) => {
    let rec = items.find((r) => r.key === key);
    if (!rec) {
      rec = { key, channel, contact, state: "AGENT_ACTIVE", responsible: null, last_human_at: null, indefinite: false, reactivated_at: null, history: [] };
      items.push(rec);
    }
    fn(rec);
    return items;
  });
}

// Otro canal con identidad CIERTA (mismo lead, dato exacto). Si no hay lead o
// le falta el otro dato, no se toca nada.
function crossChannelKey(channel: TakeoverChannel, contact: string): { key: string; channel: TakeoverChannel; contact: string } | null {
  const lead = channel === "whatsapp" ? findLeadByIdentity({ phone: contact }) : findLeadByIdentity({ email: contact });
  if (!lead) return null;
  if (channel === "whatsapp" && lead.email) return { key: emailKey(lead.email), channel: "email", contact: lead.email };
  if (channel === "email" && lead.phone) return { key: waKey(lead.phone), channel: "whatsapp", contact: lead.phone };
  return null;
}

export type RegisterInput = {
  channel: TakeoverChannel;
  contact: string;
  threadId?: string | null;
  by: string | null;
  source: TakeoverSource;
  messageId?: string | null; // dedupe: el mismo evento nunca cuenta dos veces
  at?: string; // hora real del mensaje humano
};

/** Un mensaje humano real: pasa a HUMAN_ACTIVE y reinicia el temporizador. */
export async function registerHumanIntervention(input: RegisterInput): Promise<{ registered: boolean }> {
  if (input.messageId && !(await claimOnce("human_takeover_seen", `${input.source}:${input.messageId}`, 2000))) return { registered: false };
  applyHuman(input, "human_message");
  return { registered: true };
}

function applyHuman(input: RegisterInput, action: HistoryEntry["action"], indefinite = false): void {
  const at = input.at ?? new Date().toISOString();
  const targets: { key: string; channel: TakeoverChannel; contact: string }[] = [];
  targets.push({ key: input.channel === "whatsapp" ? waKey(input.contact) : emailKey(input.contact), channel: input.channel, contact: input.contact });
  if (input.threadId) targets.push({ key: threadKey(input.threadId), channel: "email", contact: input.contact });
  const cross = crossChannelKey(input.channel, input.contact);
  if (cross) targets.push(cross);
  for (const t of targets) {
    upsert(t.key, t.channel, t.contact, (rec) => {
      rec.state = "HUMAN_ACTIVE";
      rec.responsible = input.by ?? rec.responsible;
      // Nunca retroceder el reloj si llega un evento viejo fuera de orden.
      if (!rec.last_human_at || new Date(at).getTime() > new Date(rec.last_human_at).getTime()) rec.last_human_at = at;
      if (indefinite) rec.indefinite = true;
      pushHistory(rec, { at: new Date().toISOString(), action, by: input.by, source: input.source, note: t.key === targets[0].key ? undefined : `propagado desde ${targets[0].key}` });
    });
  }
}

/** Botón "Tomar control" (indefinite=true para pausa indefinida). */
export function takeControl(input: { channel: TakeoverChannel; contact: string; threadId?: string | null; by: string | null; indefinite?: boolean }): void {
  applyHuman({ ...input, source: "manual" }, input.indefinite ? "pause_indefinite" : "take_control", Boolean(input.indefinite));
}

/** Botón "Reactivar agente" (también lo usa la reactivación automática). */
export function reactivateAgent(input: { channel: TakeoverChannel; contact: string; threadId?: string | null; by: string | null; auto?: boolean }): void {
  const keys = keysFor(input);
  const cross = crossChannelKey(input.channel, input.contact);
  if (cross) keys.push(cross.key);
  const now = new Date().toISOString();
  mutateCollectionSync<TakeoverRecord>(COLLECTION, (items) => {
    for (const rec of items) {
      if (!keys.includes(rec.key) || rec.state !== "HUMAN_ACTIVE") continue;
      rec.state = "AGENT_ACTIVE";
      rec.indefinite = false;
      rec.reactivated_at = now;
      pushHistory(rec, { at: now, action: input.auto ? "reactivate_auto" : "reactivate_manual", by: input.by, source: input.auto ? "system" : "manual" });
    }
    return items;
  });
}

/** Materializa la reactivación automática (se llama cada minuto). */
export function sweepExpiredTakeovers(nowMs = Date.now()): string[] {
  const done: string[] = [];
  mutateCollectionSync<TakeoverRecord>(COLLECTION, (items) => {
    for (const rec of items) {
      if (!isExpired(rec, nowMs)) continue;
      rec.state = "AGENT_ACTIVE";
      // La reactivación cuenta desde el momento real de caducidad: lo que el
      // cliente escribió mientras la persona llevaba la conversación no se
      // contesta después (shouldAgentAnswer compara con last_human_at).
      rec.reactivated_at = new Date(nowMs).toISOString();
      pushHistory(rec, { at: rec.reactivated_at, action: "reactivate_auto", by: null, source: "system" });
      done.push(rec.key);
    }
    return items;
  });
  return done;
}

// ---------- detección WhatsApp (Zernio) ----------

/**
 * Decide si un evento "message.sent" de Zernio es una intervención humana.
 * source=whatsapp_business_app -> escrito desde el móvil (Coexistence).
 * sentVia=human -> escrito a mano en el panel de Zernio.
 * Cualquier otro (api/cloud_api/broadcast/workflow...) es nuestro o automático.
 */
export function classifyZernioSent(body: { message?: { source?: string | null; sentVia?: string | null; direction?: string } }): "human" | "agent" {
  const m = body.message ?? {};
  if (m.direction && m.direction !== "outgoing") return "agent";
  if (m.source === "whatsapp_business_app") return "human";
  if (m.sentVia === "human") return "human";
  return "agent";
}
