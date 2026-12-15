import { raiseAlert } from "../alerts/alerts.js";

// INCIDENCIA REAL (03-15/12/2026): el webhook de Zernio que entrega los
// WhatsApp entrantes a Carolina falló 18 veces seguidas (el servidor no
// respondió a tiempo) y Zernio lo desactivó solo el 08/12 ("auto:sustained_failure").
// Esa desactivación NO se revierte sola: Carolina estuvo 7 días más sin
// recibir mensajes sin que nadie se enterase. Esta comprobación, cada hora,
// mira si el webhook entrante sigue activo; si Zernio lo ha desactivado, lo
// reactiva y deja un aviso técnico (CRM + correo de ALERT_EMAILS). Nunca
// envía nada a clientes.

const ZERNIO_API = "https://zernio.com/api/v1";
const INBOUND_PATH = "/webhooks/zernio-whatsapp";
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

type ZernioWebhook = {
  _id?: string;
  id?: string;
  name?: string;
  url?: string;
  isActive?: boolean;
  disabledAt?: string | null;
  disabledReason?: string | null;
};

export type WatchdogResult =
  | { ok: true; status: "activo" | "reactivado"; webhookId: string; disabledReason?: string | null }
  | { ok: false; error: string };

async function zernioFetch(path: string, init?: RequestInit): Promise<Response> {
  const key = process.env.ZERNIO_API_KEY;
  if (!key) throw new Error("ZERNIO_API_KEY no configurada");
  return fetch(`${ZERNIO_API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function extractWebhooks(body: unknown): ZernioWebhook[] {
  if (Array.isArray(body)) return body as ZernioWebhook[];
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["webhooks", "data", "settings"]) {
      if (Array.isArray(b[k])) return b[k] as ZernioWebhook[];
    }
  }
  return [];
}

export async function checkZernioInboundWebhook(): Promise<WatchdogResult> {
  try {
    const res = await zernioFetch("/webhooks/settings");
    if (!res.ok) return { ok: false, error: `GET webhooks/settings HTTP ${res.status}` };
    const hooks = extractWebhooks(await res.json());
    const configuredId = process.env.ZERNIO_INBOUND_WEBHOOK_ID?.trim();
    const hook = hooks.find((h) => (configuredId ? (h._id ?? h.id) === configuredId : h.url?.includes(INBOUND_PATH)));
    const webhookId = hook?._id ?? hook?.id;
    if (!hook || !webhookId) return { ok: false, error: "webhook entrante de WhatsApp no encontrado en Zernio" };
    if (hook.isActive !== false) return { ok: true, status: "activo", webhookId };

    const put = await zernioFetch("/webhooks/settings", {
      method: "PUT",
      body: JSON.stringify({ webhookId, isActive: true }),
    });
    if (!put.ok) return { ok: false, error: `Webhook desactivado y no se pudo reactivar (HTTP ${put.status})` };
    return { ok: true, status: "reactivado", webhookId, disabledReason: hook.disabledReason ?? null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

let lastResult: (WatchdogResult & { at: string }) | null = null;
export function lastZernioWatchdogResult() {
  return lastResult;
}

async function runOnce(): Promise<void> {
  const result = await checkZernioInboundWebhook();
  lastResult = { ...result, at: new Date().toISOString() };
  if (result.ok && result.status === "activo") return;
  if (result.ok) {
    console.warn(`[zernio-watchdog] webhook ${result.webhookId} estaba desactivado (${result.disabledReason ?? "sin motivo"}); reactivado`);
    raiseAlert({
      kind: "fallo_tecnico",
      lead_phone: null,
      reason: `Zernio había desactivado la entrada de WhatsApp de Carolina (${result.disabledReason ?? "sin motivo indicado"}). Se ha reactivado sola. Revisa si el servidor está respondiendo lento y si hay mensajes de clientes sin contestar.`,
    });
    return;
  }
  console.error(`[zernio-watchdog] ${result.error}`);
  raiseAlert({
    kind: "fallo_tecnico",
    lead_phone: null,
    reason: `No se pudo comprobar la entrada de WhatsApp de Carolina en Zernio: ${result.error}. Revisa la clave de Zernio y el webhook.`,
  });
}

export function startZernioWebhookWatchdog(): void {
  if (process.env.ZERNIO_WEBHOOK_WATCHDOG === "0") return;
  if (!process.env.ZERNIO_API_KEY) return;
  setTimeout(() => void runOnce(), 60_000);
  setInterval(() => void runOnce(), CHECK_INTERVAL_MS);
}
