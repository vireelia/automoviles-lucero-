// Human Takeover -- vigilante de la carpeta Enviados de Gmail (01/12/2026).
//
// Si alguien del equipo contesta a un cliente directamente desde Gmail (web o
// móvil), ese correo aparece en Enviados con un id que el sistema NO envió
// (sendGmail anota todos los suyos en system_sent_gmail_ids). Eso pausa a
// Daniel en ese hilo y para ese destinatario.
//
// Solo lectura de Gmail (gmail.readonly/modify ya concedido): nunca envía,
// marca ni borra nada. Arranca desde "ahora": jamás procesa enviados
// antiguos al desplegarse.

import { readCollection, writeCollection } from "../store.js";
import { isGoogleConnected, googleStatus, gmailListSentSince, gmailGetSentMeta, isSystemSentGmail } from "../integrations/google.js";
import { registerHumanIntervention } from "../tools/human-takeover.js";
import { withPersistentLockOrSkip } from "../locks.js";

const INTERVAL_MS = 2 * 60_000;
type Cursor = { id: "cursor"; after_epoch: number };

export async function checkGmailSentOnce(nowMs = Date.now()): Promise<number> {
  const rows = readCollection<Cursor>("gmail_sent_watch");
  const cursor = rows.find((r) => r.id === "cursor");
  if (!cursor) {
    writeCollection("gmail_sent_watch", [{ id: "cursor", after_epoch: Math.floor(nowMs / 1000) }]);
    return 0;
  }
  // Solape de 5 min: Gmail filtra "after:" por segundos y puede indexar con
  // retraso; el dedupe por id (claimOnce) evita contar dos veces.
  const since = cursor.after_epoch - 300;
  const list = await gmailListSentSince(since);
  const own = googleStatus().connected_email?.toLowerCase() ?? null;
  let registered = 0;
  for (const item of list) {
    if (isSystemSentGmail(item.id)) continue;
    const meta = await gmailGetSentMeta(item.id);
    for (const to of meta.to) {
      if (own && to === own) continue;
      const r = await registerHumanIntervention({ channel: "email", contact: to, threadId: meta.threadId, by: "Gmail (equipo)", source: "gmail", messageId: `${meta.id}:${to}`, at: meta.sentAt });
      if (r.registered) registered++;
    }
  }
  writeCollection("gmail_sent_watch", [{ id: "cursor", after_epoch: Math.floor(nowMs / 1000) }]);
  return registered;
}

export function startGmailSentWatcher() {
  setInterval(() => {
    if (!isGoogleConnected()) return;
    withPersistentLockOrSkip("gmail_sent_watch", async () => {
      const n = await checkGmailSentOnce();
      if (n) console.log(`[human-takeover] ${n} respuesta(s) manual(es) detectada(s) en Gmail: Daniel en pausa en esos hilos.`);
    }).catch((err) => console.error("[gmail-sent-watch]", err instanceof Error ? err.message : err));
  }, INTERVAL_MS);
}
