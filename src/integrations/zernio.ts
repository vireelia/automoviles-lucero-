// Integración con Zernio (https://zernio.com): API unificada de mensajería
// y publicación en redes. Aquí cubrimos dos usos reales del negocio:
//
// 1) WhatsApp Business sin pasar por la verificación de negocio de Meta
//    (Embedded Signup de Zernio) -- sustituye a integrations/whatsapp.ts
//    cuando ZERNIO_API_KEY + ZERNIO_WHATSAPP_ACCOUNT_ID están puestos.
// 2) Publicar en redes el contenido que genera el Studio (ver crm/app.ts).
//
// Mismo patrón honesto que el resto de integraciones: sin credenciales no
// se intenta nada, y un error de la API nunca se traduce en "enviado".
import { Zernio, ZernioApiError, type SocialAccount } from "@zernio/node";
import crypto from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { readCollection, writeCollection } from "../store.js";

// Mismo patrón que src/studio/jobs.ts (saveUploadedPhoto): archivo real en
// el volumen persistente, nombre aleatorio (nunca el nombre que mande
// quien sube el archivo), servido después por una ruta del CRM con sesión.
const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const WHATSAPP_MEDIA_DIR = path.join(DATA_DIR, "whatsapp_media");
if (!existsSync(WHATSAPP_MEDIA_DIR)) mkdirSync(WHATSAPP_MEDIA_DIR, { recursive: true });
// Ampliado a fotos (27/10/2026, "que se pueda ver fotos") -- mismo archivo
// y misma ruta que ya servía solo audio: el cliente también puede mandar
// una foto real por WhatsApp, antes se guardaba el texto de respaldo
// ("Unsupported message") y la foto en sí se perdía sin descargar.
const INBOUND_MEDIA_EXT_BY_MIME: Record<string, string> = {
  "audio/ogg": ".ogg", "audio/opus": ".ogg", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/amr": ".amr",
  "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
};
export function saveWhatsAppMedia(buffer: Buffer, mimeType: string): string {
  const ext = INBOUND_MEDIA_EXT_BY_MIME[mimeType] ?? (mimeType.startsWith("image/") ? ".jpg" : ".ogg");
  const fileName = `${crypto.randomUUID()}${ext}`;
  writeFileSync(path.join(WHATSAPP_MEDIA_DIR, fileName), buffer);
  return fileName;
}
export function absoluteWhatsAppAudioPath(fileName: string): string {
  return path.join(WHATSAPP_MEDIA_DIR, fileName);
}

// Adjuntos SALIENTES, enviados de verdad al cliente desde el CRM (27/10/2026,
// "que se pueda enviar audios", "ver fotos... enviar y recibir audios") --
// carpeta distinta de whatsapp_media (esa es solo lo que el cliente nos
// manda a nosotros). Zernio/Meta descargan este archivo ellos mismos desde
// una URL pública -- no admiten subida directa de binario en este SDK --
// así que, a diferencia de whatsapp_media, esta carpeta se sirve SIN sesión
// (mismo criterio ya aceptado para las fotos públicas del Studio: contenido
// del propio negocio, nombre de archivo aleatorio, nunca un dato sensible
// del cliente).
const WHATSAPP_OUTBOUND_DIR = path.join(DATA_DIR, "whatsapp_outbound");
if (!existsSync(WHATSAPP_OUTBOUND_DIR)) mkdirSync(WHATSAPP_OUTBOUND_DIR, { recursive: true });
export const OUTBOUND_ATTACHMENT_EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
  "audio/ogg": ".ogg", "audio/opus": ".ogg", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/amr": ".amr", "audio/wav": ".wav",
};
export function saveOutboundWhatsappAttachment(buffer: Buffer, mimeType: string): { fileName: string; publicUrl: string } | null {
  const ext = OUTBOUND_ATTACHMENT_EXT_BY_MIME[mimeType];
  if (!ext) return null;
  const fileName = `${crypto.randomUUID()}${ext}`;
  writeFileSync(path.join(WHATSAPP_OUTBOUND_DIR, fileName), buffer);
  const publicUrl = `${process.env.PUBLIC_BASE_URL ?? "https://virelia-hub-lucero.lzc0bh.easypanel.host"}/crm/whatsapp/adjunto/${fileName}`;
  return { fileName, publicUrl };
}
export function absoluteOutboundWhatsappAttachmentPath(fileName: string): string {
  return path.join(WHATSAPP_OUTBOUND_DIR, fileName);
}

let client: Zernio | null = null;

function getClient(): Zernio | null {
  if (!process.env.ZERNIO_API_KEY) return null;
  if (!client) client = new Zernio({ apiKey: process.env.ZERNIO_API_KEY, timeout: 20_000 }); // por defecto el SDK espera 5 min: un Zernio lento colgaba a Carolina/Daniel
  return client;
}

export function isZernioConnected(): boolean {
  return Boolean(process.env.ZERNIO_API_KEY);
}

// ---------- Publicación en redes (Studio) ----------

export type ZernioAccount = { id: string; platform: string; displayName?: string };

// La API de Zernio identifica cada cuenta por `_id` (confirmado contra la
// API real 19/10/2026 -- la cuenta de WhatsApp recién conectada venía con
// `id: undefined` hasta corregir esto), nunca `id` -- se normaliza aquí para
// que el resto del código (crm/app.ts, ZERNIO_WHATSAPP_ACCOUNT_ID) solo
// tenga que conocer `id`.
function toZernioAccount(a: SocialAccount): ZernioAccount {
  return { id: a._id, platform: a.platform, displayName: a.displayName };
}

export async function listZernioAccounts(): Promise<
  { ok: true; accounts: ZernioAccount[] } | { ok: false; error: string }
> {
  const zernio = getClient();
  if (!zernio) return { ok: false, error: "zernio_no_configurado" };
  try {
    const { data } = await zernio.accounts.listAccounts();
    return { ok: true, accounts: (data?.accounts ?? []).map(toZernioAccount) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type PublishPostInput = {
  content: string;
  mediaUrls?: string[];
  platforms: { platform: string; accountId: string }[];
  scheduledFor?: string; // ISO; si se omite y publishNow no es true, queda como borrador
  publishNow?: boolean;
};

export async function publishZernioPost(
  input: PublishPostInput
): Promise<{ ok: true; postId: string; status: string } | { ok: false; error: string }> {
  const zernio = getClient();
  if (!zernio) return { ok: false, error: "zernio_no_configurado" };
  if (!input.platforms.length) return { ok: false, error: "sin_cuentas_destino" };
  try {
    const { data } = await zernio.posts.createPost({
      body: {
        content: input.content,
        mediaUrls: input.mediaUrls,
        platforms: input.platforms,
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
        ...(input.publishNow ? { publishNow: true } : {}),
      },
    });
    return { ok: true, postId: data.post._id, status: data.post.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------- WhatsApp Business (inbox unificado) ----------

export function isZernioWhatsappConfigured(): boolean {
  return Boolean(process.env.ZERNIO_API_KEY && process.env.ZERNIO_WHATSAPP_ACCOUNT_ID);
}

// Embedded Signup de Meta, pero gestionado por Zernio: un clic, sin la
// verificación de negocio de Meta ni la revisión de app (según Zernio).
// profileId es el "workspace" de Zernio -- ZERNIO_PROFILE_ID en el .env.
export async function getWhatsappConnectUrl(redirectUrl: string): Promise<
  { ok: true; authUrl: string } | { ok: false; error: string }
> {
  const zernio = getClient();
  if (!zernio) return { ok: false, error: "zernio_no_configurado" };
  const profileId = process.env.ZERNIO_PROFILE_ID;
  if (!profileId) return { ok: false, error: "falta_zernio_profile_id" };
  try {
    const { data } = await zernio.connect.getConnectUrl({
      path: { platform: "whatsapp" },
      query: { profileId, redirect_url: redirectUrl, onboarding: "api" },
    });
    return { ok: true, authUrl: data.authUrl };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function normalizeParticipantId(phone: string): string {
  return phone.replace(/[^\d]/g, "");
}

// Backlog real de WhatsApp (19/10/2026, "mira los 100 mensajes reales de
// los clientes y ve respondiendo, pero verifica que son clientes"):
// conversaciones reales importadas del historial de coexistencia al
// conectar el número, de antes de que existiera este webhook -- hay que
// leerlas y responderlas con el mismo agente de siempre, nunca inventando
// una respuesta aparte.
export type WhatsappConversationSummary = {
  conversationId: string;
  phone: string;
  name: string | null;
  lastMessage: string | null;
  updatedTime: string | null;
  unreadCount: number;
};

// Mismo criterio que el webhook (server.ts): un cliente real es un número
// individual (solo dígitos, 8-15 -- el máximo real de E.164), nunca un
// grupo ni un id con otra forma.
function looksLikeRealCustomerPhone(phone: string): boolean {
  return /^\d{8,15}$/.test(phone);
}

export async function listRecentWhatsappConversations(limit = 100): Promise<
  { ok: true; conversations: WhatsappConversationSummary[] } | { ok: false; error: string }
> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data } = await zernio.messages.listInboxConversations({ query: { accountId, platform: "whatsapp", limit, sortOrder: "desc" } });
    const rows = (data?.data ?? []) as Array<{
      id: string;
      participantUsername?: string;
      participantId?: string;
      participantName?: string;
      lastMessage?: string;
      updatedTime?: string;
      unreadCount?: number | null;
    }>;
    const conversations = rows.map((r) => ({
      conversationId: r.id,
      phone: normalizeParticipantId(r.participantId ?? r.participantUsername ?? ""),
      name: r.participantName && !/^\d+$/.test(r.participantName) ? r.participantName : null,
      lastMessage: r.lastMessage ?? null,
      updatedTime: r.updatedTime ?? null,
      unreadCount: r.unreadCount ?? 0,
    }));
    return { ok: true, conversations };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function isRealCustomerConversation(c: WhatsappConversationSummary): boolean {
  return looksLikeRealCustomerPhone(c.phone);
}

// Últimos mensajes de una conversación, del más reciente al más antiguo --
// para ver de verdad qué preguntó el cliente, no solo el resumen corto de
// listRecentWhatsappConversations.
export async function getRecentWhatsappMessages(
  conversationId: string,
  limit = 10,
): Promise<{ ok: true; messages: { text: string | null; direction: "incoming" | "outgoing"; createdAt: string }[] } | { ok: false; error: string }> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data } = await zernio.messages.getInboxConversationMessages({ path: { conversationId }, query: { accountId, limit, sortOrder: "desc" } });
    const messages = (data.messages ?? []).map((m: { message?: string | null; direction: "incoming" | "outgoing"; createdAt: string }) => ({
      text: m.message ?? null,
      direction: m.direction,
      createdAt: m.createdAt,
    }));
    return { ok: true, messages };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Verificación real de entrega (11/11/2026, "verifica si de verdad le llegó
// ese mensaje a Ramón"): team_notifications solo guarda si Meta ACEPTÓ el
// envío (equivalente a deliveryStatus "sent"), no si el teléfono de verdad
// lo recibió o lo leyó -- eso solo lo sabe Meta, vía los estados reales de
// WhatsApp (sent/delivered/read) que Zernio expone por mensaje.
export async function getRealDeliveryStatus(
  conversationId: string,
  limit = 10,
): Promise<{ ok: true; messages: { text: string | null; direction: string; createdAt: string; deliveryStatus: string | null; deliveredAt: string | null; readAt: string | null; deliveryError: { code: number | null; title: string | null } | null }[] } | { ok: false; error: string }> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data } = await zernio.messages.getInboxConversationMessages({ path: { conversationId }, query: { accountId, limit, sortOrder: "desc" } });
    const messages = (data.messages ?? []).map((m: { message?: string | null; direction: string; createdAt: string; deliveryStatus?: string | null; deliveredAt?: string | null; readAt?: string | null; deliveryError?: { code?: number; title?: string; message?: string } | null }) => ({
      text: m.message ?? null,
      direction: m.direction,
      createdAt: m.createdAt,
      deliveryStatus: m.deliveryStatus ?? null,
      deliveredAt: m.deliveredAt ?? null,
      readAt: m.readAt ?? null,
      // Motivo real que da Meta cuando falla (p. ej. 131042 = falta método de pago).
      deliveryError: m.deliveryError ? { code: m.deliveryError.code ?? null, title: m.deliveryError.title ?? m.deliveryError.message ?? null } : null,
    }));
    return { ok: true, messages };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Recuerda qué conversationId de Zernio corresponde a cada número de
// teléfono, para poder responder dentro de la ventana de 24h sin tener
// que crear una conversación nueva (que en WhatsApp exige plantilla).
// Se rellena sola al recibir mensajes por el webhook (server.ts).
type ConversationMapping = { phone: string; conversation_id: string; account_id: string; updated_at: string };
const CONVERSATIONS_COLLECTION = "zernio_whatsapp_conversations";

export function rememberWhatsappConversation(phone: string, conversationId: string, accountId: string): void {
  const rows = readCollection<ConversationMapping>(CONVERSATIONS_COLLECTION);
  const key = normalizeParticipantId(phone);
  const next = rows.filter((r) => r.phone !== key);
  next.push({ phone: key, conversation_id: conversationId, account_id: accountId, updated_at: new Date().toISOString() });
  writeCollection(CONVERSATIONS_COLLECTION, next);
}

export function findWhatsappConversation(phone: string): ConversationMapping | undefined {
  const key = normalizeParticipantId(phone);
  return readCollection<ConversationMapping>(CONVERSATIONS_COLLECTION).find((r) => r.phone === key);
}

export type ZernioWhatsappSendResult = { ok: true; messageId: string } | { ok: false; error: string };

// Envío real a un número con el que ya hay conversación abierta (respuesta
// dentro de las 24h desde su último mensaje). Si no hay conversación
// conocida, Zernio exige una plantilla aprobada -- eso no se intenta aquí
// (ver nota en whatsapp.ts), igual que la API de Meta directa tampoco
// permite texto libre a un contacto nuevo.
// FALLO REAL detectado (21/10/2026, prueba real contra la API de Zernio):
// una conversación recordada de hace más de 24h se trataba igual que una
// abierta -- se intentaba sendInboxMessage sobre ella, Meta la rechazaba en
// silencio (sin excepción, solo sin messageId) y nunca se probaba el camino
// de Direct Send de verdad. Ahora solo se usa la conversación existente si
// su último mensaje real es de menos de 24h; en cualquier otro caso (sin
// conversación, caducada, o el intento sobre ella no da messageId) se cae a
// Direct Send como último intento real antes de rendirse.
const WHATSAPP_WINDOW_HOURS = 24;

export async function sendZernioWhatsappText(phone: string, body: string): Promise<ZernioWhatsappSendResult> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };

  const existing = findWhatsappConversation(phone);
  const withinWindow = Boolean(existing) && Date.now() - new Date(existing!.updated_at).getTime() < WHATSAPP_WINDOW_HOURS * 60 * 60 * 1000;

  // FALLO REAL detectado (27/10/2026, "algunos mensajes no se pueden
  // enviar... revisar errores"): cuando el envío normal (dentro de la
  // ventana) fallaba por CUALQUIER motivo -- una excepción real de la API,
  // o una respuesta sin messageId -- el motivo real se descartaba en
  // silencio y se caía al intento de Direct Send, que para esta cuenta
  // (no elegible, confirmado real) SIEMPRE falla. El error final que veía
  // el equipo era "Direct Send rechazado", que no tiene nada que ver con
  // el motivo real del fallo normal -- confuso y, sobre todo, inútil para
  // diagnosticar el problema real. Se guarda el motivo real de este primer
  // intento para incluirlo en el error final si Direct Send también falla.
  let normalAttemptError: string | null = null;
  if (existing && withinWindow) {
    try {
      // FALLO REAL detectado (21/10/2026, prueba real contra la API):
      // la respuesta real viene anidada un nivel más de lo que el código
      // leía -- {success, data:{messageId,...}} -- así que esto llevaba
      // SIEMPRE devolviendo "sin message id" (zernio_sin_message_id) tal
      // cual, incluso cuando Meta entregó el mensaje de verdad: confirmado
      // con un envío real a José, Meta devolvió un wamid real y el código
      // lo seguía contando como fallo. Hay que leer data.data, no data.
      const { data } = await zernio.messages.sendInboxMessage({
        path: { conversationId: existing.conversation_id },
        body: { accountId, message: body },
      });
      const messageId = data.data?.messageId ?? data.data?.messageIds?.[0];
      if (messageId) return { ok: true, messageId };
      normalAttemptError = "zernio_sin_message_id";
    } catch (err) {
      // Sigue al intento de Direct Send en vez de rendirse aquí -- puede ser
      // que la ventana ya se hubiera cerrado justo en el lado de Meta --
      // pero el motivo real de ESTE intento ya no se descarta, se guarda.
      normalAttemptError = err instanceof ZernioApiError ? `${err.code ?? "zernio_api_error"}: ${err.message}` : err instanceof Error ? err.message : String(err);
    }
  }

  // Petición real (20/10/2026, auditoría de llamadas de voz: "el agente no
  // debería ofrecer [WhatsApp] en voz... busquemos la manera de que el
  // agente... le envíe cogiendo el número de la llamada"): en vez de
  // rendirse, se intenta iniciar la conversación de verdad con Meta Direct
  // Send (categoría "utility", sin plantilla aprobada). Si la cuenta no es
  // elegible, Meta/Zernio lo rechaza con un error real (nunca se finge un
  // envío) y aquí se devuelve tal cual -- pero si YA había una conversación
  // abierta de verdad (existing) y el intento normal falló por un motivo
  // real que no sea simplemente "no hay conversación", ese motivo real se
  // antepone: es casi seguro la causa real, el rechazo de Direct Send que
  // viene detrás es solo ruido de un intento que nunca debería haber hecho
  // falta.
  const directSendResult = await sendZernioWhatsappNewConversation(zernio, accountId, phone, body);
  if (!directSendResult.ok && normalAttemptError) {
    return { ok: false, error: `${normalAttemptError} (intento normal) -- ${directSendResult.error} (direct send)` };
  }
  return directSendResult;
}

// Enviar una foto o un audio real desde el CRM (27/10/2026, "ver fotos,
// copiar mensajes, enviar y recibir audios"). A diferencia del texto, un
// adjunto NUNCA puede pasar por Meta Direct Send ("Cannot be combined with
// template, attachments, location, or contacts" -- documentado en el propio
// SDK) -- solo existe la vía normal, dentro de una conversación ya abierta
// de verdad. Si no hay conversación abierta, se devuelve un error real y
// claro en vez de intentar algo que la propia API rechazaría.
export async function sendZernioWhatsappAttachment(
  phone: string,
  attachmentUrl: string,
  attachmentType: "image" | "audio",
  caption?: string,
): Promise<ZernioWhatsappSendResult> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };

  const existing = findWhatsappConversation(phone);
  const withinWindow = Boolean(existing) && Date.now() - new Date(existing!.updated_at).getTime() < WHATSAPP_WINDOW_HOURS * 60 * 60 * 1000;
  if (!existing || !withinWindow) return { ok: false, error: "sin_conversacion_abierta" };

  try {
    const { data } = await zernio.messages.sendInboxMessage({
      path: { conversationId: existing.conversation_id },
      body: { accountId, attachmentUrl, attachmentType, ...(caption ? { message: caption } : {}) },
    });
    const messageId = data.data?.messageId ?? data.data?.messageIds?.[0];
    if (messageId) return { ok: true, messageId };
    return { ok: false, error: "zernio_sin_message_id" };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Inicia una conversación de WhatsApp nueva con un número que nunca escribió
// antes, usando Meta Direct Send (mensaje de categoría "utility", sin
// plantilla aprobada -- Meta la empareja o la crea sola de forma asíncrona).
// Requiere que la cuenta de WhatsApp Business del negocio sea elegible para
// Direct Send; si no lo es, Meta devuelve DIRECT_SEND_NOT_ELIGIBLE (u otro
// código de la lista) y aquí se propaga el error real, nunca se asume
// entregado. Solo para contenido realmente "utility" (ubicación, horarios,
// confirmaciones) -- nunca para enlaces de vehículos ni nada promocional,
// eso arriesgaría que Meta reclasifique o restrinja el número del negocio.
async function sendZernioWhatsappNewConversation(zernio: Zernio, accountId: string, phone: string, body: string): Promise<ZernioWhatsappSendResult> {
  try {
    const { data, error } = await zernio.messages.createInboxConversation({
      body: { accountId, participantId: normalizeParticipantId(phone), message: body, category: "utility" },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const message = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_direct_send_rechazado${code ? `: ${code}` : ""}${message ? ` (${message})` : ""}` };
    }
    const messageId = data?.data?.messageId;
    const conversationId = data?.data?.conversationId;
    if (!messageId || !conversationId) return { ok: false, error: "zernio_sin_message_id_direct_send" };
    rememberWhatsappConversation(phone, conversationId, accountId);
    return { ok: true, messageId };
  } catch (err) {
    if (err instanceof ZernioApiError) {
      return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Plantilla real enviada a revisión de Meta (27/10/2026, "construye la
// plantilla" -- tras el caso real de Robert Leonardo, cliente de Coches.net
// que pidió WhatsApp y al que Direct Send rechazó). Deja contactar primero
// a un cliente nuevo cuando la cuenta no es elegible para Direct Send
// (TIER_250 de momento, confirmado real). Meta tarda en revisarla (días,
// nunca instantáneo) -- se comprueba el estado real cada vez que se usa,
// nunca se asume aprobada. Texto real registrado en Meta: "Hola, le
// escribe Automóviles Lucero. Vimos su interés en el {{1}}. Escríbanos por
// aquí si quiere que le ayudemos con más información o para agendar una
// visita." -- categoría UTILITY, español.
const CONTACTO_INICIAL_TEMPLATE_ID = "2797957090597965";
const CONTACTO_INICIAL_TEMPLATE_NAME = "contacto_inicial_vehiculo";

export async function isContactoInicialTemplateApproved(): Promise<boolean> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return false;
  try {
    const { data } = await zernio.whatsapp.getWhatsAppTemplateById({
      path: { templateId: CONTACTO_INICIAL_TEMPLATE_ID },
      query: { accountId },
    });
    return data?.template?.status === "APPROVED";
  } catch {
    return false;
  }
}

// Solo para abrir conversación con un vehículo real como único parámetro --
// el texto de la plantilla ya aprobada por Meta no se puede reescribir
// (Meta solo aprobó esa frase exacta), así que esto nunca sustituye la
// respuesta real que Carolina ya redactó, solo abre la puerta para que esa
// respuesta se pueda enviar después dentro de la ventana de 24h que esto
// abre.
// Plantilla de aviso interno a Ramón/José (03/11/2026, incidente real:
// TODOS los avisos de visita/reserva/urgencia a Ramón y José por WhatsApp
// llevaban fallando siempre con "DIRECT_SEND_NOT_ELIGIBLE" -- Meta nunca
// permite texto libre a alguien que no te ha escrito antes dentro de las
// últimas 24h, y Ramón/José nunca le escriben primero al número del
// negocio, así que esa ventana nunca se abre. Una sola plantilla genérica
// con el texto real ya redactado como único parámetro -- en vez de una
// plantilla por cada tipo de aviso (visita/reserva/urgente) -- cubre todos
// los casos presentes y futuros de notifyTeam() sin pedir aprobación de
// Meta cada vez que se añada un aviso nuevo.
const TEAM_ALERT_TEMPLATE_NAME = "aviso_interno_equipo_lucero";

// Se guarda el id real devuelto por Meta (nunca inventado) en una
// colección propia -- así notifyTeam() lo puede usar en cuanto se apruebe
// sin necesidad de un segundo despliegue para codificar el id a mano.
export function getTeamAlertTemplateId(): string | null {
  return readCollection<{ id: "team_alert_template"; template_id: string }>("zernio_template_ids").find((r) => r.id === "team_alert_template")?.template_id ?? null;
}

export async function createTeamAlertTemplate(): Promise<{ ok: boolean; templateId?: string; error?: string }> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data, error } = await zernio.whatsapp.createWhatsAppTemplate({
      body: {
        accountId,
        name: TEAM_ALERT_TEMPLATE_NAME,
        category: "UTILITY",
        language: "es",
        components: [
          {
            type: "body",
            // FALLO REAL detectado (05/11/2026, investigando por qué ningún
            // aviso de visita/reserva llegaba nunca a Ramón/José): Meta
            // rechazaba esta plantilla con "Variables can't be at the start
            // or end of the template" -- la variable {{1}} estaba al final,
            // así que la plantilla nunca llegó ni siquiera a quedar
            // pendiente de revisión. Se añade texto fijo real después de la
            // variable para que Meta la acepte.
            text: "🔔 Aviso de Automóviles Lucero: {{1}}. Revisa el CRM para más detalles.",
            example: { body_text: [["Nueva visita -- Marta Gómez (655123456) -- Toyota RAV4 2018 -- 2026-11-04 a las 11:00"]] },
          },
        ],
      },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const message = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_template_rechazada${code ? `: ${code}` : ""}${message ? ` (${message})` : ""}` };
    }
    const templateId = data?.template?.id;
    if (templateId) {
      const existing = readCollection<{ id: string; template_id: string }>("zernio_template_ids").filter((r) => r.id !== "team_alert_template");
      writeCollection("zernio_template_ids", [...existing, { id: "team_alert_template", template_id: templateId }]);
    }
    return { ok: true, templateId };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function teamAlertTemplateStatus(templateId: string): Promise<string | null> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return null;
  try {
    const { data } = await zernio.whatsapp.getWhatsAppTemplateById({ path: { templateId }, query: { accountId } });
    return data?.template?.status ?? null;
  } catch {
    return null;
  }
}

// Envía el texto real ya redactado por notifyTeam() (nunca lo reescribe --
// Meta solo aprobó la frase fija "🔔 Aviso de Automóviles Lucero: {{1}}",
// el {{1}} es el único hueco libre) dentro de una conversación nueva, sin
// depender de que Ramón/José hayan escrito antes. A diferencia de
// sendZernioWhatsappVehicleContactTemplate (abre la puerta para una
// respuesta de Carolina después), aquí el propio mensaje de la plantilla
// YA ES el aviso completo -- no hace falta enviar nada más después.
export async function sendTeamAlertViaTemplate(phone: string, message: string): Promise<ZernioWhatsappSendResult> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  const templateId = getTeamAlertTemplateId();
  if (!templateId) return { ok: false, error: "plantilla_aviso_equipo_no_creada_todavia" };
  try {
    const status = await teamAlertTemplateStatus(templateId);
    if (status !== "APPROVED") return { ok: false, error: `plantilla_aviso_equipo_no_aprobada (estado: ${status ?? "desconocido"})` };
    const { data, error } = await zernio.messages.createInboxConversation({
      body: {
        accountId,
        participantId: normalizeParticipantId(phone),
        templateName: TEAM_ALERT_TEMPLATE_NAME,
        templateLanguage: "es",
        templateParams: [message],
      },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const errMessage = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_template_rechazada${code ? `: ${code}` : ""}${errMessage ? ` (${errMessage})` : ""}` };
    }
    const messageId = data?.data?.messageId;
    const conversationId = data?.data?.conversationId;
    if (!messageId || !conversationId) return { ok: false, error: "zernio_sin_message_id_template" };
    rememberWhatsappConversation(phone, conversationId, accountId);
    return { ok: true, messageId };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Plantilla de recordatorio/confirmación de cita al CLIENTE (11/11/2026,
// fallo real detectado: varios clientes reales de hoy reservaron por voz o
// email/portal, nunca escribieron primero por WhatsApp, así que la ventana
// de 24h para texto libre nunca se abrió -- sendApptReminder (scheduler.ts)
// solo mandaba texto libre, sin alternativa, y el recordatorio se perdía en
// silencio. Mismo patrón que TEAM_ALERT_TEMPLATE_NAME: una sola plantilla
// genérica aprobada por Meta, con nombre/fecha/hora como variables, usada
// como respaldo cuando el texto libre falla.
const CLIENT_REMINDER_TEMPLATE_NAME = "recordatorio_cita_lucero";

export function getClientReminderTemplateId(): string | null {
  return readCollection<{ id: "client_reminder_template"; template_id: string }>("zernio_template_ids").find((r) => r.id === "client_reminder_template")?.template_id ?? null;
}

export async function createClientReminderTemplate(): Promise<{ ok: boolean; templateId?: string; error?: string }> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data, error } = await zernio.whatsapp.createWhatsAppTemplate({
      body: {
        accountId,
        name: CLIENT_REMINDER_TEMPLATE_NAME,
        category: "UTILITY",
        language: "es",
        components: [
          {
            type: "body",
            text: "Hola {{1}}, te recordamos tu cita en Automóviles Lucero el {{2}} a las {{3}}. Si necesitas cambiarla, llámanos.",
            example: { body_text: [["Marta", "2026-11-12", "11:00"]] },
          },
        ],
      },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const message = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_template_rechazada${code ? `: ${code}` : ""}${message ? ` (${message})` : ""}` };
    }
    const templateId = data?.template?.id;
    if (templateId) {
      const existing = readCollection<{ id: string; template_id: string }>("zernio_template_ids").filter((r) => r.id !== "client_reminder_template");
      writeCollection("zernio_template_ids", [...existing, { id: "client_reminder_template", template_id: templateId }]);
    }
    return { ok: true, templateId };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function clientReminderTemplateStatus(templateId: string): Promise<string | null> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return null;
  try {
    const { data } = await zernio.whatsapp.getWhatsAppTemplateById({ path: { templateId }, query: { accountId } });
    return data?.template?.status ?? null;
  } catch {
    return null;
  }
}

export async function sendClientReminderViaTemplate(phone: string, name: string, date: string, time: string): Promise<ZernioWhatsappSendResult> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  const templateId = getClientReminderTemplateId();
  if (!templateId) return { ok: false, error: "plantilla_recordatorio_cliente_no_creada_todavia" };
  try {
    const status = await clientReminderTemplateStatus(templateId);
    if (status !== "APPROVED") return { ok: false, error: `plantilla_recordatorio_cliente_no_aprobada (estado: ${status ?? "desconocido"})` };
    const { data, error } = await zernio.messages.createInboxConversation({
      body: {
        accountId,
        participantId: normalizeParticipantId(phone),
        templateName: CLIENT_REMINDER_TEMPLATE_NAME,
        templateLanguage: "es",
        templateParams: [name, date, time],
      },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const errMessage = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_template_rechazada${code ? `: ${code}` : ""}${errMessage ? ` (${errMessage})` : ""}` };
    }
    const messageId = data?.data?.messageId;
    const conversationId = data?.data?.conversationId;
    if (!messageId || !conversationId) return { ok: false, error: "zernio_sin_message_id_template" };
    rememberWhatsappConversation(phone, conversationId, accountId);
    return { ok: true, messageId };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendZernioWhatsappVehicleContactTemplate(phone: string, vehicleLabel: string): Promise<ZernioWhatsappSendResult> {
  const zernio = getClient();
  const accountId = process.env.ZERNIO_WHATSAPP_ACCOUNT_ID;
  if (!zernio || !accountId) return { ok: false, error: "zernio_whatsapp_no_configurado" };
  try {
    const { data, error } = await zernio.messages.createInboxConversation({
      body: {
        accountId,
        participantId: normalizeParticipantId(phone),
        templateName: CONTACTO_INICIAL_TEMPLATE_NAME,
        templateLanguage: "es",
        templateParams: [vehicleLabel],
      },
    });
    if (error) {
      const code = (error as { code?: string })?.code;
      const message = (error as { error?: string })?.error;
      return { ok: false, error: `zernio_template_rechazada${code ? `: ${code}` : ""}${message ? ` (${message})` : ""}` };
    }
    const messageId = data?.data?.messageId;
    const conversationId = data?.data?.conversationId;
    if (!messageId || !conversationId) return { ok: false, error: "zernio_sin_message_id_template" };
    rememberWhatsappConversation(phone, conversationId, accountId);
    return { ok: true, messageId };
  } catch (err) {
    if (err instanceof ZernioApiError) {
      return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Notas de voz reales de WhatsApp (27/10/2026, "que se escuche el audio
// que envió"): el adjunto que llega en el webhook message.received apunta
// a un endpoint de Zernio que caduca de verdad y pronto (Meta borra el
// medio original) -- hay que descargarlo YA, en el momento del webhook,
// nunca guardar solo la URL para "verla después". mediaId sale de la
// propia URL del adjunto (.../whatsapp/media/{mediaId}), que es lo único
// que pide esta llamada real.
export async function downloadWhatsAppMedia(attachmentUrl: string, accountId: string): Promise<{ ok: true; buffer: Buffer; mimeType: string } | { ok: false; error: string }> {
  const zernio = getClient();
  if (!zernio) return { ok: false, error: "zernio_no_configurado" };
  const mediaIdMatch = /\/whatsapp\/media\/([^/?]+)/.exec(attachmentUrl);
  if (!mediaIdMatch) return { ok: false, error: "zernio_media_id_no_encontrado" };
  try {
    const { data, error } = await zernio.whatsapp.getWhatsAppMedia({ path: { mediaId: mediaIdMatch[1] }, query: { accountId } });
    if (error || !data) return { ok: false, error: `zernio_media_error${error ? `: ${JSON.stringify(error).slice(0, 200)}` : ""}` };
    const blob = data as unknown as Blob;
    const buffer = Buffer.from(await blob.arrayBuffer());
    const mimeType = (blob as { type?: string }).type || "audio/ogg";
    return { ok: true, buffer, mimeType };
  } catch (err) {
    if (err instanceof ZernioApiError) return { ok: false, error: `${err.code ?? "zernio_api_error"}: ${err.message}` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Verificación de la firma del webhook (HMAC-SHA256 sobre el cuerpo crudo,
// hex, sin prefijo) -- igual que retell-signature.ts/twilio-signature.ts:
// si no coincide, nunca se procesa el evento.
export function verifyZernioSignature(rawBody: string, signatureHeader: string | undefined | null, secret: string | undefined): boolean {
  if (!signatureHeader || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  if (expected.length !== signatureHeader.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
}
