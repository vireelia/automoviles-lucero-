import { readCollection, mutateCollectionSync } from "./store.js";
import { findWhatsappConversation, getRealDeliveryStatus } from "./integrations/zernio.js";
import { extractWallapopContact, parseCochesNetJsonBlock } from "./email/interest.js";
import { raiseAlert } from "./alerts/alerts.js";

// "Haz que el CRM diga la verdad... siempre tiene que ser así, porque si no
// eso será error constantemente" (Eliud, 15/12/2026). Caso real: Wallapop,
// Angel Fernández, 15/12 15:06 -- el CRM decía "Plantilla enviada, entrega
// sin confirmar" cuando Meta la había RECHAZADO (131042: la cuenta de
// WhatsApp Business no tiene método de pago). Zernio acepta el envío y el
// resultado real llega después, así que aquí se consulta ese resultado real
// para cada WhatsApp enviado a un lead de portal y se guarda en la ficha
// (wa_delivery). El CRM pinta ese dato, nunca una suposición. Si falla, se
// deja un aviso técnico con el motivo exacto. Nunca envía nada a nadie.

const CHECK_MS = 3 * 60 * 1000;
const MAX_PER_CYCLE = 8; // pocas consultas por ciclo: el 09/12 un barrido masivo disparó el límite de Zernio
const WINDOW_MS = 72 * 3600 * 1000;
const SENT_OUTCOMES = new Set(["sent_whatsapp_plantilla", "sent_whatsapp_automatico"]);
const FINAL = new Set(["delivered", "read", "failed"]);

type InboxRow = {
  id: string;
  text: string;
  outcome: string;
  created_at: string;
  wa_phone?: string;
  wa_delivery?: { status: string; error_code?: number | null; error_title?: string | null; checked_at: string };
};

const META_ERRORS: Record<number, string> = {
  131042: "la cuenta de WhatsApp Business no tiene método de pago configurado en Meta",
  131026: "el número no tiene WhatsApp o no puede recibir este mensaje",
  131047: "han pasado más de 24 h desde el último mensaje del cliente",
  131049: "Meta lo frenó para no saturar al cliente con mensajes de empresa",
  131050: "el cliente ha bloqueado los mensajes de empresas",
  132001: "la plantilla no existe o no está aprobada",
};

export function explainDeliveryError(code: number | null | undefined, title: string | null | undefined): string {
  return (code != null && META_ERRORS[code]) || title || "Meta no dio motivo";
}

function phoneFor(row: InboxRow): string | null {
  const raw = row.wa_phone ?? extractWallapopContact(row.text)?.phone ?? parseCochesNetJsonBlock(row.text)?.phone ?? null;
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length === 9 ? `34${digits}` : digits;
}

export async function checkPendingDeliveries(now = Date.now()): Promise<number> {
  const pending = readCollection<InboxRow>("email_inbox")
    .filter((r) => SENT_OUTCOMES.has(r.outcome) && !FINAL.has(r.wa_delivery?.status ?? "") && now - new Date(r.created_at).getTime() < WINDOW_MS)
    // Los que llevan más tiempo sin mirarse primero, para que ninguno se quede atrás.
    .sort((a, b) => (a.wa_delivery?.checked_at ?? "").localeCompare(b.wa_delivery?.checked_at ?? ""))
    .slice(0, MAX_PER_CYCLE);
  const touch = (id: string, status: string) =>
    mutateCollectionSync<InboxRow>("email_inbox", (items) => {
      const it = items.find((x) => x.id === id);
      if (it) it.wa_delivery = { ...(it.wa_delivery ?? {}), status, checked_at: new Date().toISOString() };
      return items;
    });
  let updated = 0;
  for (const row of pending) {
    const phone = phoneFor(row);
    const convo = phone ? findWhatsappConversation(phone) : undefined;
    if (!convo) { touch(row.id, "desconocido"); continue; }
    const r = await getRealDeliveryStatus(convo.conversation_id, 5);
    if (!r.ok) { touch(row.id, row.wa_delivery?.status ?? "desconocido"); continue; }
    const sentAfter = new Date(row.created_at).getTime() - 5 * 60 * 1000;
    const msg = r.messages.find((m) => m.direction === "outgoing" && new Date(m.createdAt).getTime() >= sentAfter);
    if (!msg?.deliveryStatus) { touch(row.id, "desconocido"); continue; }
    const delivery = {
      status: msg.readAt ? "read" : msg.deliveryStatus,
      error_code: msg.deliveryError?.code ?? null,
      error_title: msg.deliveryError?.title ?? null,
      checked_at: new Date().toISOString(),
    };
    mutateCollectionSync<InboxRow>("email_inbox", (items) => {
      const it = items.find((x) => x.id === row.id);
      if (it) it.wa_delivery = delivery;
      return items;
    });
    updated++;
    if (delivery.status === "failed") {
      // Mismo texto para el mismo motivo: raiseAlert lo deduplica (6 h), así un
      // fallo general (p. ej. sin método de pago) da UN aviso, no uno por lead.
      raiseAlert({
        kind: "fallo_tecnico",
        lead_phone: null,
        reason: `WhatsApp a clientes de portales NO se está entregando: ${explainDeliveryError(delivery.error_code, delivery.error_title)}${delivery.error_code ? ` (error ${delivery.error_code} de Meta)` : ""}. Esos clientes hay que contactarlos a mano hasta arreglarlo.`,
      });
    }
  }
  return updated;
}

let running = false;
export function startWhatsappDeliveryTruth(): void {
  if (process.env.WHATSAPP_DELIVERY_TRUTH === "0") return;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await checkPendingDeliveries();
    } catch (err) {
      console.error("[whatsapp-delivery-truth]", err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  }, CHECK_MS);
}
