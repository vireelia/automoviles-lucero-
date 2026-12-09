import crypto from "crypto";
import { readCollection, writeCollection, mutateCollectionSync } from "../store.js";

// Scopes mínimos para lo que hace Miguel: enviar correo desde la cuenta del
// negocio, leer su bandeja (para no contestar dos veces) y gestionar su
// calendario de citas. calendar (completo) lo ha pedido el negocio.
// gmail.modify añadido (03/11/2026, incidente real: la bandeja acumuló
// 100+ correos sin leer -- avisos automáticos de Coches.net que ya se
// clasifican correctamente como "no contestar", pero al no poder
// marcarse como leídos nunca, se quedaban para siempre enterrando los
// correos nuevos de clientes reales detrás). Con este scope, lo que ya
// se decide no contestar se marca leído de verdad, sin tocar nada que
// sí requiera respuesta.
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
];

const REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI ??
  "https://virelia-hub-lucero.lzc0bh.easypanel.host/oauth/google/callback";

type TokenRecord = {
  id: "main";
  refresh_token: string;
  access_token?: string;
  access_expires_at?: number;
  scope: string;
  connected_at: string;
  connected_email?: string | null;
};
type StateRecord = { state: string; created_at: string };

function tokenRecord(): TokenRecord | null {
  return readCollection<TokenRecord>("google_tokens").find((t) => t.id === "main") ?? null;
}

// Guarda cambios en el registro principal sin tocar el resto de filas.
function saveTokenRecord(patch: Partial<TokenRecord>) {
  const all = readCollection<TokenRecord>("google_tokens");
  const current = all.find((t) => t.id === "main");
  const others = all.filter((t) => t.id !== "main");
  writeCollection<TokenRecord>("google_tokens", [...others, { ...current, ...patch, id: "main" } as TokenRecord]);
}

export function isGoogleConnected(): boolean {
  return Boolean(tokenRecord());
}

export function googleConfigMissing(): string[] {
  return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"].filter((k) => !process.env[k]);
}

export function googleStatus() {
  const t = tokenRecord();
  return {
    configured: googleConfigMissing().length === 0,
    connected: Boolean(t),
    connected_at: t?.connected_at ?? null,
    connected_email: t?.connected_email ?? null,
    scopes: t?.scope ?? null,
  };
}

export function createAuthUrl(): string {
  if (!process.env.GOOGLE_CLIENT_ID) throw new Error("GOOGLE_CLIENT_ID no configurado");
  const state = crypto.randomBytes(24).toString("hex");
  const states = readCollection<StateRecord>("google_oauth_states").filter(
    (s) => Date.now() - new Date(s.created_at).getTime() < 15 * 60 * 1000,
  );
  states.push({ state, created_at: new Date().toISOString() });
  writeCollection("google_oauth_states", states);
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function consumeState(state: string): boolean {
  const states = readCollection<StateRecord>("google_oauth_states");
  const found = states.some((s) => s.state === state);
  writeCollection("google_oauth_states", states.filter((s) => s.state !== state));
  return found;
}

// Devuelve los scopes que Google no concedió (si el usuario desmarcó alguno).
export async function exchangeCodeAndStore(code: string): Promise<{ missingScopes: string[] }> {
  const body = new URLSearchParams({
    code,
    client_id: process.env.GOOGLE_CLIENT_ID ?? "",
    client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
    redirect_uri: REDIRECT_URI,
    grant_type: "authorization_code",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = (await res.json()) as {
    refresh_token?: string;
    access_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  };
  if (!res.ok || !data.refresh_token || !data.access_token) {
    throw new Error(`Google no devolvió refresh_token: ${data.error ?? res.status}`);
  }
  const granted = (data.scope ?? "").split(" ").filter(Boolean);
  const missingScopes = GOOGLE_SCOPES.filter((s) => !granted.includes(s));
  const others = readCollection<TokenRecord>("google_tokens").filter((t) => t.id !== "main");
  writeCollection<TokenRecord>("google_tokens", [
    ...others,
    {
      id: "main",
      refresh_token: data.refresh_token,
      access_token: data.access_token,
      access_expires_at: Date.now() + (data.expires_in ?? 3600) * 1000,
      scope: data.scope ?? "",
      connected_at: new Date().toISOString(),
      connected_email: null,
    },
  ]);
  try {
    saveTokenRecord({ connected_email: await gmailAccountEmail() });
  } catch (err) {
    console.error("[google] no se pudo leer el correo conectado:", describeGoogleError(err));
  }
  return { missingScopes };
}

// Usa el access token guardado mientras sea válido; si ha caducado (o se fuerza),
// lo renueva con el refresh token y guarda el nuevo.
async function accessToken(forceRefresh = false): Promise<string> {
  const t = tokenRecord();
  if (!t) throw new Error("google_not_connected");
  if (!forceRefresh && t.access_token && t.access_expires_at && t.access_expires_at - Date.now() > 60_000) {
    return t.access_token;
  }
  const body = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID ?? "",
    client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "",
    refresh_token: t.refresh_token,
    grant_type: "refresh_token",
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string; error?: string };
  if (!res.ok || !data.access_token) throw new Error(`google_token_refresh_failed: ${data.error ?? res.status}`);
  saveTokenRecord({
    access_token: data.access_token,
    access_expires_at: Date.now() + (data.expires_in ?? 3600) * 1000,
    ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
  });
  return data.access_token;
}

async function googleFetch(url: string, init: RequestInit = {}) {
  const send = async (token: string) =>
    fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
  let res = await send(await accessToken());
  // Si Google rechaza el access token antes de caducar, lo renovamos una vez y reintentamos.
  if (res.status === 401) res = await send(await accessToken(true));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`google_api_${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

// Traduce los errores de Google a un mensaje que se entienda en el CRM.
export function describeGoogleError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("google_not_connected")) return "Google no está conectado.";
  if (msg.includes("GOOGLE_CLIENT_ID no configurado")) return "Falta GOOGLE_CLIENT_ID en EasyPanel.";
  if (msg.includes("redirect_uri_mismatch")) return "La dirección de vuelta no coincide con la de Google Cloud (redirect_uri_mismatch).";
  if (msg.includes("invalid_client")) return "El ID o el secreto de cliente de Google no son correctos (invalid_client).";
  if (msg.includes("access_denied")) return "Se ha cancelado el permiso en Google (access_denied).";
  if (msg.includes("invalid_grant")) return "Google ya no acepta la conexión (invalid_grant). Hay que reconectar la cuenta.";
  if (msg.includes("accessNotConfigured") || msg.includes("has not been used")) return "La API no está habilitada en Google Cloud (Gmail o Calendar).";
  if (msg.includes("insufficient") || msg.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || msg.includes("google_api_403")) {
    return "Falta algún permiso de Google (insufficient_scope). Reconecta la cuenta y acepta todos los permisos.";
  }
  if (msg.includes("google_api_401")) return "Google rechazó la sesión (401). Reconecta la cuenta.";
  return msg;
}

export async function disconnectGoogle(): Promise<void> {
  const t = tokenRecord();
  if (t) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: t.refresh_token }),
    }).catch((err) => console.error("[google] revocar falló:", err));
  }
  writeCollection("google_tokens", readCollection<TokenRecord>("google_tokens").filter((x) => x.id !== "main"));
}

export async function sendGmail(
  to: string,
  subject: string,
  text: string,
  reply?: { threadId: string; inReplyTo: string },
) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
  const headers = [`To: ${to}`, `Subject: ${encodedSubject}`, "Content-Type: text/plain; charset=UTF-8"];
  if (reply) {
    headers.push(`In-Reply-To: ${reply.inReplyTo}`, `References: ${reply.inReplyTo}`);
  }
  const raw = Buffer.from(`${headers.join("\r\n")}\r\n\r\n${text}`, "utf8").toString("base64url");
  const sent = (await googleFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    body: JSON.stringify(reply ? { raw, threadId: reply.threadId } : { raw }),
  })) as { id: string; threadId: string };
  // Human Takeover (01/12/2026): todo lo que envía el SISTEMA queda anotado;
  // el vigilante de Enviados trata cualquier otro enviado como escrito por
  // una persona desde Gmail.
  try {
    if (sent?.id) markSystemSentGmail(sent.id);
  } catch (err) {
    console.error("[google] no se pudo anotar el id enviado:", err instanceof Error ? err.message : err);
  }
  return sent;
}

export function markSystemSentGmail(id: string): void {
  mutateCollectionSync<{ id: string; at: string }>("system_sent_gmail_ids", (items) => {
    if (!items.some((x) => x.id === id)) items.push({ id, at: new Date().toISOString() });
    return items.slice(-2000);
  });
}

export function isSystemSentGmail(id: string): boolean {
  return readCollection<{ id: string }>("system_sent_gmail_ids").some((x) => x.id === id);
}

// Enviados recientes (carpeta SENT) para detectar respuestas manuales.
export async function gmailListSentSince(afterEpochSec: number): Promise<{ id: string; threadId: string }[]> {
  const data = (await googleFetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" + encodeURIComponent(`in:sent after:${afterEpochSec}`) + "&maxResults=50",
  )) as { messages?: { id: string; threadId: string }[] };
  return data.messages ?? [];
}

export async function gmailGetSentMeta(id: string): Promise<{ id: string; threadId: string; to: string[]; sentAt: string }> {
  const m = (await googleFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=To&metadataHeaders=Cc`)) as any;
  const headers: { name: string; value: string }[] = m.payload?.headers ?? [];
  const to = [header(headers, "To"), header(headers, "Cc")]
    .join(",")
    .split(",")
    .map((x) => (x.match(/<([^>]+)>/)?.[1] ?? x).trim().toLowerCase())
    .filter((x) => /^[^@\s]+@[^@\s]+$/.test(x));
  return { id: m.id, threadId: m.threadId, to, sentAt: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : new Date().toISOString() };
}

export async function gmailListUnread(extraQuery = ""): Promise<{ id: string; threadId: string }[]> {
  const data = (await googleFetch(
    // Subido de 20 a 100 (03/11/2026, incidente real: correos nuevos en
    // tiempo real quedaban enterrados detrás de un backlog de no leídos
    // acumulado durante días de apagón real, decisión explícita de Eliud
    // de aceptar el riesgo de contestar tarde al backlog antes que seguir
    // perdiendo correos nuevos).
    // extraQuery permite restringir por remitente (p.ej. solo Coches.net/
    // Wallapop en el sondeo de Daniel); vacío = toda la bandeja no leída (debug).
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" + encodeURIComponent(`is:unread in:inbox${extraQuery ? ` ${extraQuery}` : ""}`) + "&maxResults=100",
  )) as { messages?: { id: string; threadId: string }[] };
  return data.messages ?? [];
}

// FALLO REAL detectado (09/12/2026, incidente real: un aviso de Coches.net
// -- "AUDI A7" -- se quedó sin contestar para siempre porque dejó de salir
// como "is:unread" antes de que el poller llegara a procesarlo -- no hay
// confirmación de cómo se marcó leído, pero el efecto es el mismo:
// gmailListUnread() nunca vuelve a verlo). Daniel no puede depender SOLO de
// que Gmail siga marcando el correo como no leído hasta que lo procese --
// la deduplicación real ya vive en email_processed (por id de mensaje), así
// que es seguro buscar por ventana de tiempo en vez de por estado de
// lectura: lo que ya se gestionó se salta por esa colección, nunca por
// esto.
export async function gmailListRecent(extraQuery: string, sinceEpochSeconds: number): Promise<{ id: string; threadId: string }[]> {
  const data = (await googleFetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" +
      encodeURIComponent(`in:inbox after:${sinceEpochSeconds}${extraQuery ? ` ${extraQuery}` : ""}`) +
      "&maxResults=100",
  )) as { messages?: { id: string; threadId: string }[] };
  return data.messages ?? [];
}

export type GmailMessage = {
  id: string;
  threadId: string;
  from: string;
  fromName: string;
  subject: string;
  messageId: string;
  automated: boolean;
  text: string;
  // Fecha real de recepción del correo (03/11/2026, "de donde sacaste tantos
  // correos" -- un backlog real de correos viejos sin leer se procesó hoy y
  // el log (email_inbox) solo guardaba cuándo se PROCESÓ, no cuándo llegó de
  // verdad, inflando el conteo de "hoy" con correos de días anteriores.
  // internalDate de Gmail es la fecha real de recepción del servidor, nunca
  // la hora de procesado local).
  received_at: string;
};

function header(headers: { name: string; value: string }[], name: string): string {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

// FALLO REAL detectado (28/10/2026, confirmado real: 111 de 111 avisos
// reales de Wallapop en producción llegan con texto vacío): esto solo
// buscaba una parte "text/plain" -- un correo que solo trae "text/html"
// (sin parte de texto plano, caso real de Wallapop) siempre devolvía "",
// aunque el HTML sí lleve contenido real (por ejemplo, el teléfono del
// comprador interesado). Ahora, si no hay ninguna parte de texto plano
// en todo el árbol MIME, se usa el HTML real y se le quitan las
// etiquetas -- nunca se inventa contenido, solo se deja de descartar el
// que ya llegaba.
function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<(br|p|div|tr|li|h[1-6])[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
function findPart(payload: any, mimeType: string): string {
  if (!payload) return "";
  if (payload.mimeType === mimeType && payload.body?.data) {
    return Buffer.from(payload.body.data, "base64url").toString("utf8");
  }
  for (const part of payload.parts ?? []) {
    const t = findPart(part, mimeType);
    if (t) return t;
  }
  return "";
}
function plainText(payload: any): string {
  const plain = findPart(payload, "text/plain");
  if (plain) return plain;
  const html = findPart(payload, "text/html");
  return html ? htmlToText(html) : "";
}

// FALLO REAL grave detectado (15/10/2026, confirmado en producción): el
// regex anterior (^(?:"?([^"<]*?)"?\s*)?<?([^<>\s]+@[^<>\s]+)>?$) recortaba
// la PRIMERA LETRA de la dirección cuando el remitente llegaba como
// dirección "pelada", sin nombre ni "<>" (p. ej. "no-reply@coches.net" ->
// "o-reply@coches.net", "correo@pro.coches.net" -> "orreo@pro.coches.net").
// Esto no es solo un dato mal mostrado: al perder la "n" de "no-reply",
// dejaba de coincidir con el filtro /no-?reply/i que detecta remitentes
// automáticos -- así que un no-reply real se trataba como cliente de
// verdad y recibía respuestas reales con datos de coches, una y otra vez
// en el día. Parser nuevo, sin regex frágil: si hay "<email>", el nombre es
// lo de antes y el email lo de dentro; si no hay "<>", la cadena entera ES
// la dirección (caso más simple y común para remitentes sin nombre).
function parseFromHeader(fromRaw: string): { email: string; name: string } {
  const trimmed = fromRaw.trim();
  const angle = /<([^<>]+)>\s*$/.exec(trimmed);
  if (angle) {
    const email = angle[1].trim();
    const name = trimmed.slice(0, angle.index).trim().replace(/^"(.*)"$/, "$1").trim();
    return { email: email.toLowerCase(), name };
  }
  return { email: trimmed.toLowerCase(), name: "" };
}

// Búsqueda real de Gmail (28/10/2026, para confirmar con un correo real de
// Wallapop si el arreglo de plainText de verdad rescata contenido antes
// descartado) -- misma sintaxis de búsqueda de Gmail de siempre.
export async function gmailSearch(query: string, maxResults = 5): Promise<{ id: string; threadId: string }[]> {
  const data = (await googleFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`)) as any;
  return (data.messages ?? []).map((m: { id: string; threadId: string }) => ({ id: m.id, threadId: m.threadId }));
}

// Metadatos baratos (20/11/2026, causa real de un 429/403 de cuota en
// produccion): el endpoint de "candidatos sin responder" listaba hasta 200
// correos de un rango de fechas y pedia el CUERPO COMPLETO (`format=full`,
// ~5 unidades cada uno en la API de Gmail) de los 200 a la vez con
// Promise.all -- eso agotaba "Units per minute per user" de un solo golpe,
// de forma sostenida (confirmado con varios reintentos reales espaciados
// minutos). Esta version usa `format=metadata` con solo los headers que
// hacen falta para filtrar (From/Subject) mas el snippet que Gmail ya
// incluye gratis en la respuesta -- mucho mas barato, suficiente para
// decidir que correos son candidatos reales. El cuerpo completo (gmailGet)
// solo se pide despues, para los pocos que de verdad sobrevivan el filtro.
export async function gmailGetMetadata(id: string): Promise<GmailMessage> {
  const m = (await googleFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=List-Unsubscribe&metadataHeaders=Auto-Submitted`,
  )) as any;
  const headers: { name: string; value: string }[] = m.payload?.headers ?? [];
  const fromRaw = header(headers, "From");
  const parsedFrom = parseFromHeader(fromRaw);
  const from = parsedFrom.email;
  const automated =
    /no-?reply|mailer-daemon|postmaster|do-?not-?reply/i.test(from) ||
    Boolean(header(headers, "List-Unsubscribe")) ||
    /auto/i.test(header(headers, "Auto-Submitted"));
  return {
    id: m.id,
    threadId: m.threadId,
    from,
    fromName: parsedFrom.name,
    subject: header(headers, "Subject"),
    messageId: "",
    automated,
    text: typeof m.snippet === "string" ? m.snippet : "",
    received_at: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : new Date().toISOString(),
  };
}

export async function gmailGet(id: string): Promise<GmailMessage> {
  const m = (await googleFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`)) as any;
  const headers: { name: string; value: string }[] = m.payload?.headers ?? [];
  const fromRaw = header(headers, "From");
  const parsedFrom = parseFromHeader(fromRaw);
  const from = parsedFrom.email;
  const automated =
    /no-?reply|mailer-daemon|postmaster|do-?not-?reply/i.test(from) ||
    Boolean(header(headers, "List-Unsubscribe")) ||
    /auto/i.test(header(headers, "Auto-Submitted"));
  return {
    id: m.id,
    threadId: m.threadId,
    from,
    fromName: parsedFrom.name,
    subject: header(headers, "Subject"),
    messageId: header(headers, "Message-ID"),
    automated,
    text: plainText(m.payload).slice(0, 4000),
    received_at: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : new Date().toISOString(),
  };
}

// Marca un correo como leído de verdad (requiere gmail.modify -- hasta que
// la cuenta no se reconecte aceptando ese permiso nuevo, Google devuelve
// insufficient_scope aquí; se captura en el llamador para no romper nada,
// nunca bloquea el procesamiento real del correo por esto).
export async function gmailMarkRead(id: string): Promise<void> {
  await googleFetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/modify`, {
    method: "POST",
    body: JSON.stringify({ removeLabelIds: ["UNREAD"] }),
  });
}

export async function gmailAccountEmail(): Promise<string> {
  const p = (await googleFetch("https://gmail.googleapis.com/gmail/v1/users/me/profile")) as { emailAddress: string };
  return p.emailAddress.toLowerCase();
}

export async function calendarBusy(timeMin: string, timeMax: string): Promise<{ start: string; end: string }[]> {
  const data = (await googleFetch("https://www.googleapis.com/calendar/v3/freeBusy", {
    method: "POST",
    body: JSON.stringify({ timeMin, timeMax, timeZone: "Europe/Madrid", items: [{ id: "primary" }] }),
  })) as { calendars?: { primary?: { busy?: { start: string; end: string }[] } } };
  return data.calendars?.primary?.busy ?? [];
}

export async function calendarCreateEvent(input: {
  summary: string;
  description: string;
  startLocal: string;
  endLocal: string;
}) {
  return googleFetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
    method: "POST",
    body: JSON.stringify({
      summary: input.summary,
      description: input.description,
      start: { dateTime: input.startLocal, timeZone: "Europe/Madrid" },
      end: { dateTime: input.endLocal, timeZone: "Europe/Madrid" },
    }),
  }) as Promise<{ id: string; htmlLink: string }>;
}

// Diagnóstico temporal (05/11/2026): calendarBusy solo da franjas ocupadas,
// sin título -- esto lista los eventos reales (con summary) para ver qué
// está bloqueando el calendario del negocio.
export async function calendarListEvents(timeMin: string, timeMax: string): Promise<{ summary?: string; start?: unknown; end?: unknown; id?: string }[]> {
  const params = new URLSearchParams({ timeMin, timeMax, singleEvents: "true", orderBy: "startTime" });
  const data = (await googleFetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`)) as {
    items?: { summary?: string; start?: unknown; end?: unknown; id?: string }[];
  };
  return data.items ?? [];
}

export async function calendarDeleteEvent(eventId: string): Promise<void> {
  await googleFetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
  });
}
