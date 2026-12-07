// Carolina sin CRM (07/12/2026) -- función en la nube (Supabase Edge Function).
// Zernio -> (webhook) esta función -> agente de chat de Retell "Carolina sin CRM" -> Zernio.
// No depende de la VPS. Mismas protecciones que el webhook del CRM:
//   - firma HMAC de Zernio obligatoria;
//   - nunca grupos, nunca el equipo (Ramón, José, el propio número);
//   - si alguien del equipo contesta a mano desde la app, Carolina se calla 12 h en ese chat;
//   - solo responde a quien escribió (ventana de 24 h de WhatsApp), nunca inicia conversaciones;
//   - tope de turnos por cliente y día; ráfagas de mensajes => una sola respuesta.
// Secretos (Supabase > Edge Functions > Secrets): ZERNIO_API_KEY, ZERNIO_WEBHOOK_SECRET,
// RETELL_API_KEY, RETELL_CAROLINA_AGENT_ID y, opcional, ZERNIO_WHATSAPP_ACCOUNT_ID.
import { createClient } from "jsr:@supabase/supabase-js@2";

const env = (k: string) => Deno.env.get(k) ?? "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

const TEAM = new Set(["34622188213", "34624807067", "34622177052"]); // Ramón, José, el propio número del negocio
const PAUSE_HOURS = 12;
const CHAT_MAX_HOURS = 24;
const MAX_TURNS_PER_DAY = 25;
const BURST_WAIT_MS = 7000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function validSignature(raw: string, sig: string | null): Promise<boolean> {
  const secret = env("ZERNIO_WEBHOOK_SECRET");
  if (!secret || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function log(phone: string | null, direction: string, text: string, detail = "") {
  await db.from("carolina_log").insert({ phone, direction, text: text.slice(0, 2000), detail: detail.slice(0, 1000) });
}

async function retell(method: string, path: string, body?: unknown) {
  const res = await fetch(`https://api.retellai.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("RETELL_API_KEY")}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Retell ${path} ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function sendWhatsapp(conversationId: string, accountId: string, message: string) {
  const res = await fetch(`https://zernio.com/api/v1/inbox/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("ZERNIO_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, message }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Zernio ${res.status}: ${text.slice(0, 300)}`);
  const json = text ? JSON.parse(text) : {};
  return json?.data?.messageId ?? json?.data?.messageIds?.[0] ?? null;
}

// deno-lint-ignore no-explicit-any
async function handle(body: any) {
  const accountFilter = env("ZERNIO_WHATSAPP_ACCOUNT_ID");
  if (accountFilter && body.account?.accountId !== accountFilter) return;
  if (body.message?.platform && body.message.platform !== "whatsapp") return;

  // Alguien del equipo contesta a mano (app de WhatsApp Business o panel de Zernio) => Carolina se aparta.
  if (body.event === "message.sent") {
    const m = body.message ?? {};
    const human = (!m.direction || m.direction === "outgoing") && (m.source === "whatsapp_business_app" || m.sentVia === "human");
    const customer = String(body.conversation?.participantId ?? "").replace(/^\+/, "");
    if (!human || !customer) return;
    const until = new Date(Date.now() + PAUSE_HOURS * 3600e3).toISOString();
    await db.from("carolina_chats").upsert({ phone: customer, paused_until: until, updated_at: new Date().toISOString() }, { onConflict: "phone" });
    await log(customer, "nota", "El equipo ha contestado a mano: Carolina en pausa en este chat", `hasta ${until}`);
    return;
  }
  if (body.event !== "message.received") return;

  const eventId = String(body.id ?? crypto.randomUUID());
  const { error: dupe } = await db.from("carolina_events").insert({ event_id: eventId });
  if (dupe) return; // ya procesado

  const conversationId: string | undefined = body.conversation?.id;
  const accountId: string | undefined = body.account?.accountId;
  const phone = String(body.message?.sender?.participantId ?? body.message?.sender?.id ?? body.message?.sender?.phone ?? "").replace(/^\+/, "");
  const atts: Array<{ type?: string }> = Array.isArray(body.message?.attachments) ? body.message.attachments : [];
  const media = atts.find((a) => a.type === "audio") ? "audio" : atts.find((a) => a.type === "image") ? "foto" : null;
  const rawText: string = (body.message?.text ?? "").trim();
  const isGroup = Boolean(body.message?.groupId || body.message?.isGroup || body.conversation?.groupId || body.conversation?.isGroup || body.message?.sender?.groupId);
  if (!conversationId || !accountId || !phone) return;
  if (isGroup || !/^\d{8,15}$/.test(phone) || TEAM.has(phone)) return;
  if (!rawText && !media) return;
  const text = [rawText, media ? `[El cliente ha enviado ${media === "foto" ? "una foto" : "una nota de voz"} que no puedes ver ni oír]` : ""].filter(Boolean).join(" ");
  await log(phone, "entrante", text);

  const { data: cfg } = await db.from("carolina_config").select("enabled, solo_numero").eq("id", 1).single();
  if (!cfg?.enabled) return;
  if (cfg.solo_numero && cfg.solo_numero.replace(/\D/g, "") !== phone) return;

  const now = new Date();
  const { data: prev } = await db.from("carolina_chats").select("*").eq("phone", phone).maybeSingle();
  if (prev?.paused_until && new Date(prev.paused_until) > now) {
    await log(phone, "nota", "No contesta: el equipo está atendiendo este chat");
    return;
  }
  // Ráfaga: se acumula y solo el último mensaje (tras unos segundos sin más) dispara la respuesta.
  await db.from("carolina_chats").upsert({
    phone, conversation_id: conversationId, account_id: accountId, last_event_id: eventId,
    pending: [...(prev?.pending ?? []), text], updated_at: now.toISOString(),
  }, { onConflict: "phone" });
  await sleep(BURST_WAIT_MS);
  const { data: cur } = await db.from("carolina_chats").select("*").eq("phone", phone).single();
  if (!cur || cur.last_event_id !== eventId) return; // llegó otro mensaje después: responde ese
  if (cur.paused_until && new Date(cur.paused_until) > new Date()) return;
  const pending: string[] = cur.pending ?? [];
  if (!pending.length) return;
  await db.from("carolina_chats").update({ pending: [] }).eq("phone", phone);

  const onlyMedia = pending.every((p) => p.startsWith("[El cliente ha enviado"));
  if (onlyMedia && cur.last_media_reply_at && Date.now() - new Date(cur.last_media_reply_at).getTime() < 3 * 60e3) return;

  const today = new Date().toISOString().slice(0, 10);
  const turns = cur.turns_day === today ? cur.turns : 0;
  if (turns >= MAX_TURNS_PER_DAY) {
    await log(phone, "nota", "Tope diario de respuestas alcanzado: Carolina no contesta más hoy");
    return;
  }

  let chatId: string | null = cur.retell_chat_id;
  const fresh = cur.chat_started_at && Date.now() - new Date(cur.chat_started_at).getTime() < CHAT_MAX_HOURS * 3600e3;
  if (!chatId || !fresh) {
    chatId = (await retell("POST", "/create-chat", { agent_id: env("RETELL_CAROLINA_AGENT_ID"), metadata: { phone } })).chat_id;
    await db.from("carolina_chats").update({ retell_chat_id: chatId, chat_started_at: new Date().toISOString() }).eq("phone", phone);
  }
  const completion = await retell("POST", "/create-chat-completion", { chat_id: chatId, content: pending.join("\n") });
  // deno-lint-ignore no-explicit-any
  const reply = (completion.messages ?? []).filter((m: any) => m.role === "agent" && m.content).map((m: any) => m.content).join("\n").trim();
  if (!reply) return;

  // Última comprobación: si alguien del equipo ha entrado mientras tanto, no se envía.
  const { data: last } = await db.from("carolina_chats").select("paused_until").eq("phone", phone).single();
  if (last?.paused_until && new Date(last.paused_until) > new Date()) return;

  const messageId = await sendWhatsapp(conversationId, accountId, reply);
  await db.from("carolina_chats").update({
    turns_day: today, turns: turns + 1, updated_at: new Date().toISOString(),
    ...(onlyMedia ? { last_media_reply_at: new Date().toISOString() } : {}),
  }).eq("phone", phone);
  await log(phone, "saliente", reply, messageId ? `zernio ${messageId}` : "sin id de Zernio");
}

Deno.serve(async (req) => {
  if (req.method === "GET") return new Response("Carolina sin CRM: activa", { status: 200 });
  if (req.method !== "POST") return new Response("método no permitido", { status: 405 });
  const raw = await req.text();
  if (!(await validSignature(raw, req.headers.get("X-Zernio-Signature")))) return new Response("forbidden", { status: 403 });
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return new Response("bad request", { status: 400 }); }
  const work = handle(body).catch(async (err) => {
    console.error("[carolina]", err);
    await log(null, "nota", "Error procesando un mensaje", String(err?.message ?? err)).catch(() => {});
  });
  // Se contesta a Zernio al momento; el trabajo sigue en segundo plano.
  // @ts-ignore EdgeRuntime existe en Supabase
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(work); else await work;
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
});
