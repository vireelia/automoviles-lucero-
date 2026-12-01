// Pruebas del Human Takeover. Ejecutar con:
//   DATA_DIR=$(mktemp -d) npx tsx scripts/test-human-takeover.ts
// Usa un DATA_DIR temporal: nunca toca datos reales ni envía nada.
import assert from "node:assert/strict";
import { writeCollection } from "../src/store.js";
import {
  classifyZernioSent, registerHumanIntervention, isHumanActive, shouldAgentAnswer, takeControl,
  reactivateAgent, sweepExpiredTakeovers, takeoverStatus, waKey, setTakeoverConfig,
} from "../src/tools/human-takeover.js";
import { authorizeOutboundMessage } from "../src/outbound-guard.js";

if (!process.env.DATA_DIR) throw new Error("Pon DATA_DIR temporal");
const MIN = 60_000;
const WA = "+34600111222";
const MAIL = "cliente@example.com";
let n = 0;
async function t(name: string, fn: () => Promise<void> | void) {
  await fn();
  console.log(`✔ ${++n}. ${name}`);
}

writeCollection("leads", [{ id: "L1", phone: "+34600111222", email: MAIL, name: "Cliente Prueba", created_at: new Date().toISOString() }]);
setTakeoverConfig({ whatsapp_minutes: 15, email_minutes: 60 }, "test");

await t("Mensaje desde la app de WhatsApp Business se detecta como humano; los de Carolina no", () => {
  assert.equal(classifyZernioSent({ message: { direction: "outgoing", source: "whatsapp_business_app", sentVia: null } }), "human");
  assert.equal(classifyZernioSent({ message: { direction: "outgoing", source: "cloud_api", sentVia: "human" } }), "human");
  assert.equal(classifyZernioSent({ message: { direction: "outgoing", source: "cloud_api", sentVia: "api" } }), "agent");
  assert.equal(classifyZernioSent({ message: { direction: "outgoing", source: "cloud_api", sentVia: "broadcast" } }), "agent");
});

const t0 = Date.now();
await t("Intervención humana pausa al agente (antes de generar) y bloquea el envío (antes de enviar)", async () => {
  const r = await registerHumanIntervention({ channel: "whatsapp", contact: WA, by: "Ramón", source: "whatsapp_app", messageId: "wamid.1", at: new Date(t0).toISOString() });
  assert.equal(r.registered, true);
  assert.equal(isHumanActive({ channel: "whatsapp", contact: WA }), true);
  const g = authorizeOutboundMessage({ phone: WA, channel: "whatsapp", lastInboundAt: Date.now(), reason: "test" });
  assert.deepEqual(g, { ok: false, motivo: "human_takeover_activo" });
});

await t("El mismo message_id no se registra dos veces (idempotencia)", async () => {
  const r = await registerHumanIntervention({ channel: "whatsapp", contact: WA, by: "Ramón", source: "whatsapp_app", messageId: "wamid.1" });
  assert.equal(r.registered, false);
});

await t("Cada mensaje humano reinicia el temporizador", async () => {
  await registerHumanIntervention({ channel: "whatsapp", contact: WA, by: "Ramón", source: "whatsapp_app", messageId: "wamid.2", at: new Date(t0 + 10 * MIN).toISOString() });
  assert.equal(isHumanActive({ channel: "whatsapp", contact: WA }, t0 + 20 * MIN), true); // 10 min desde el último
  assert.equal(isHumanActive({ channel: "whatsapp", contact: WA }, t0 + 26 * MIN), false); // 16 min
});

await t("Reactivación automática tras 15 min y sin contestar mensajes antiguos", () => {
  const done = sweepExpiredTakeovers(t0 + 26 * MIN);
  assert.ok(done.includes(waKey(WA)));
  assert.equal(takeoverStatus(waKey(WA), t0 + 26 * MIN).state, "AGENT_ACTIVE");
  // mensaje del cliente durante la intervención: nunca se contesta
  assert.equal(shouldAgentAnswer({ channel: "whatsapp", contact: WA, inboundAt: t0 + 5 * MIN }, t0 + 27 * MIN).ok, false);
  // mensaje nuevo tras la reactivación: sí
  assert.equal(shouldAgentAnswer({ channel: "whatsapp", contact: WA, inboundAt: t0 + 27 * MIN }, t0 + 27 * MIN).ok, true);
});

await t("Cross-canal: identidad cierta en el mismo lead pausa también el correo", () => {
  // la intervención de WhatsApp de arriba propagó a email:cliente@example.com
  assert.equal(isHumanActive({ channel: "email", contact: MAIL }, t0 + 20 * MIN), true);
});

await t("Sin identidad cierta no se propaga a otro canal", async () => {
  await registerHumanIntervention({ channel: "whatsapp", contact: "+34699999999", by: "José", source: "zernio_panel", messageId: "wamid.x" });
  assert.equal(isHumanActive({ channel: "email", contact: "otro@example.com" }), false);
});

await t("Gmail: respuesta manual en un hilo pausa a Daniel en ese hilo durante 60 min", async () => {
  const at = Date.now();
  await registerHumanIntervention({ channel: "email", contact: "nuevo@example.com", threadId: "TH1", by: "Gmail", source: "gmail", messageId: "g1", at: new Date(at).toISOString() });
  assert.equal(isHumanActive({ channel: "email", contact: "portal@coches.net", threadId: "TH1" }, at + 59 * MIN), true);
  assert.equal(isHumanActive({ channel: "email", contact: "portal@coches.net", threadId: "TH1" }, at + 61 * MIN), false);
});

await t("Botones: Tomar control / pausa indefinida no caduca / Reactivar agente", () => {
  takeControl({ channel: "whatsapp", contact: "+34611000000", by: "admin", indefinite: true });
  assert.equal(isHumanActive({ channel: "whatsapp", contact: "+34611000000" }, Date.now() + 48 * 60 * MIN), true);
  assert.equal(sweepExpiredTakeovers(Date.now() + 48 * 60 * MIN).includes(waKey("+34611000000")), false);
  reactivateAgent({ channel: "whatsapp", contact: "+34611000000", by: "admin" });
  assert.equal(isHumanActive({ channel: "whatsapp", contact: "+34611000000" }), false);
  // excepciones explícitas (recordatorios/envíos manuales del CRM) no se bloquean
  takeControl({ channel: "whatsapp", contact: "+34611000000", by: "admin" });
  assert.deepEqual(authorizeOutboundMessage({ phone: "+34611000000", channel: "whatsapp", lastInboundAt: null, reason: "crm_responder_manual", allowProactive: true }), { ok: true });
});

console.log(`\n${n} pruebas OK`);
