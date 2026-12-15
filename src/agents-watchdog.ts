import { raiseAlert } from "./alerts/alerts.js";
import { emailPollerStatus } from "./email/poller.js";
import { listPendingReplies } from "./chat/pending-replies.js";
import { isEmailAutoSendEnabled, isWhatsappZernioAgentEnabled } from "./tools/agent-toggle.js";

// Vigilante de los agentes de IA (15/12/2026, "tenemos que hacer algo para
// que no se vuelvan a caer los agentes de ia"). Las caídas de diciembre
// (Daniel parado el 09/12, Carolina sin responder del 03/12 al 15/12) se
// descubrieron tarde, a mano. Cada 10 minutos se mira la señal de vida real
// de cada agente; si algo está parado se deja un aviso técnico (CRM +
// correo ALERT_EMAILS, deduplicado 6 h por raiseAlert). Nunca envía nada a
// clientes. La entrada de WhatsApp de Carolina la vigila aparte
// zernio-webhook-watchdog.ts (cada hora, y la reactiva sola).

const CHECK_MS = 10 * 60 * 1000;
const DANIEL_STALE_MS = 10 * 60 * 1000; // el sondeo va cada 30 s
const PENDING_STALE_MS = 30 * 60 * 1000;
const startedAt = Date.now();

export type AgentHealth = {
  at: string;
  daniel: { ok: boolean; detail: string };
  respuestas_pendientes: { ok: boolean; detail: string };
};

let last: AgentHealth | null = null;
export function lastAgentHealth(): AgentHealth | null {
  return last;
}

export function checkAgentsHealth(now = Date.now()): AgentHealth {
  // Daniel (correo): el ciclo de sondeo tiene que seguir terminando.
  const mail = emailPollerStatus();
  let daniel = { ok: true, detail: "sondeo de correo al día" };
  if (!isEmailAutoSendEnabled()) daniel = { ok: true, detail: "apagado a propósito" };
  else if (!mail.googleConnected) daniel = { ok: false, detail: "Google (Gmail) desconectado" };
  else if (mail.inCooldown) daniel = { ok: true, detail: "en pausa temporal por cuota/token de Google" };
  else {
    const ref = mail.lastCycleEndedAt || startedAt;
    if (now - ref > DANIEL_STALE_MS) {
      daniel = { ok: false, detail: `el sondeo de correo no termina un ciclo desde hace ${Math.round((now - ref) / 60000)} min` };
    }
  }

  // Carolina / chat: mensajes de clientes que la IA no ha podido contestar.
  const atascados = listPendingReplies().filter(
    (p) => p.status === "pendiente" && now - new Date(p.received_at).getTime() > PENDING_STALE_MS,
  );
  const respuestas_pendientes = atascados.length
    ? { ok: false, detail: `${atascados.length} mensaje(s) de clientes sin respuesta desde hace más de 30 min (la IA está fallando)` }
    : { ok: true, detail: "sin mensajes atascados" };

  return { at: new Date(now).toISOString(), daniel, respuestas_pendientes };
}

function runOnce(): void {
  try {
    const h = checkAgentsHealth();
    last = h;
    if (!h.daniel.ok) {
      raiseAlert({ kind: "fallo_tecnico", lead_phone: null, reason: `Daniel (correo) parado: ${h.daniel.detail}. Revisa el servicio o reinícialo.` });
    }
    if (!h.respuestas_pendientes.ok && isWhatsappZernioAgentEnabled()) {
      raiseAlert({ kind: "fallo_tecnico", lead_phone: null, reason: `Agentes de chat: ${h.respuestas_pendientes.detail}. Revisa la clave/créditos de OpenAI.` });
    }
  } catch (err) {
    console.error("[agents-watchdog]", err instanceof Error ? err.message : err);
  }
}

export function startAgentsWatchdog(): void {
  if (process.env.AGENTS_WATCHDOG === "0") return;
  setInterval(runOnce, CHECK_MS);
}
