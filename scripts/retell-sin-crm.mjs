// MODO SIN CRM para Miguel (voz), 07/12/2026 -- la VPS de Hostinger está caída
// y todas las herramientas de Miguel (inventario, citas, avisos...) apuntan a
// ella, así que cada consulta acababa en "se me ha cortado la consulta".
//
// Este script publica una versión de Miguel que NO depende del servidor:
//   - herramientas: solo transferir a Ramón / José (lo hace Retell solo) y colgar;
//   - datos del negocio y el ÚLTIMO inventario real importado, dentro del prompt,
//     siempre presentado como "último listado", nunca como disponibilidad confirmada.
//
// Uso:   node --env-file=.env scripts/retell-sin-crm.mjs            (crea el borrador, no publica)
//        node --env-file=.env scripts/retell-sin-crm.mjs --publish  (lo pone en vivo)
// VOLVER A LA NORMALIDAD cuando el CRM esté arriba:
//        node --env-file=.env scripts/sync-retell.mjs --publish
// (vuelve a poner todas las herramientas y el prompt normal).

import { readFileSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_KEY = process.env.RETELL_API_KEY;
if (!API_KEY) throw new Error("Falta RETELL_API_KEY (usa: node --env-file=.env scripts/retell-sin-crm.mjs)");
const BASE = "https://api.retellai.com";
const SHOULD_PUBLISH = process.argv.includes("--publish");
const state = JSON.parse(readFileSync(path.join(ROOT, ".retell-state.json"), "utf8"));
const agentId = state.voice_agent_id ?? "agent_283e9ab2882dc0e65b85db9945";
const llmId = state.voice_llm_id ?? "llm_1160238e920c112c159f5a6768db";

async function api(method, urlPath, body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`${method} ${urlPath} -> HTTP ${res.status}: ${JSON.stringify(json)}`);
  return json;
}
const readData = (name) => readFileSync(path.join(ROOT, "src", "data", name), "utf8").trim();

// ---- inventario real (último import de Dealcar), en líneas compactas
const seed = readData("vehicles-seed.ts");
const start = seed.indexOf("export const vehiclesSeed: Vehicle[] = ") + "export const vehiclesSeed: Vehicle[] = ".length;
const vehicles = JSON.parse(seed.slice(start, seed.indexOf("];", start) + 1)).filter((v) => v.stock_status === "available");
const lastUpdate = vehicles.map((v) => v.source_updated_at.slice(0, 10)).sort().at(-1);
const fmt = (n) => n.toLocaleString("es-ES");
const fecha = (iso) => iso.split("-").reverse().slice(0, 2).join("/");
const inventory = vehicles
  .map((v) => [
    `${v.make} ${v.model} ${v.version}`.trim(),
    v.category,
    v.year ? `año ${v.year}` : null,
    `${fmt(v.km)} km`,
    v.fuel,
    v.gearbox ? `cambio ${v.gearbox.toLowerCase()}` : null,
    v.power_cv ? `${v.power_cv} CV` : null,
    `${fmt(v.price_eur)} €`,
    v.known_defects ? `OJO, defecto conocido: ${v.known_defects}` : null,
  ].filter(Boolean).join(" · "))
  .map((l) => `- ${l}`)
  .join("\n");

const HEADER = `## MODO SIN SISTEMA -- PRIORIDAD MÁXIMA (anula cualquier instrucción de más abajo que hable de herramientas)
Ahora mismo el sistema interno del concesionario no está disponible. Las ÚNICAS herramientas que tienes son transfer_to_ramon, transfer_to_jose y end_call. Ignora cualquier instrucción de más abajo que te pida usar otra herramienta (search_vehicles, get_vehicle, get_vehicle_status, find_similar_vehicles, get_business_info, create_handoff, score_lead, citas, avisos, WhatsApp...): esas herramientas NO existen en esta llamada. Nunca digas "voy a comprobarlo en el sistema", "se me ha cortado la consulta" ni que hay un fallo técnico.

Cómo trabajar en este modo:
- Coches: usa SOLO el "Último listado de vehículos" de abajo (actualizado por última vez el ${fecha(lastUpdate)}). Cuando des un dato de un coche, di que es según el último listado que tienes y que la disponibilidad te la confirma Ramón o José. Nunca afirmes que un coche sigue disponible seguro, ni que está reservado o vendido. Nunca des la matrícula.
- Si un dato no está en el listado o en los datos del negocio (color, equipamiento, historial, ITV...), di con naturalidad que ese dato no lo tienes y que te lo confirma el equipo. No inventes nada.
- Citas, visitas, pruebas, reservas de 500 €, tasaciones, financiación concreta o cualquier gestión: tú no puedes agendar ni registrar nada ahora. Ofrece pasarle la llamada ya con Ramón o José (pregunta con cuál prefiere; si no tiene preferencia, Ramón). Si no contestan, dile que puede escribir por WhatsApp al 622 177 052 o pasarse por el concesionario en horario de visitas.
- Nunca prometas que el equipo le llamará: en este modo no puedes dejar aviso a nadie.

Datos del negocio (confirmados por el propio negocio):
- Automóviles Lucero, compraventa de vehículos. Calle Cayetano Pando, 3, 28047 Madrid (Caraban-chel, zona Lucero).
- Cómo llegar: Metro línea 6, parada Laguna; Cercanías C-5, parada Laguna; autobuses 31, 119 y 138.
- Horario de visitas: de lunes a viernes de 9:30 a 14:00 y de 16:30 a 19:00. Fines de semana solo con cita previa confirmada por el equipo.
- Garantía: 12 meses o 20.000 km (lo que ocurra primero), cubre motor y caja de cambios. Si preguntan si una avería concreta entra, lo decide el equipo.
- Financiación (solo si el cliente la saca): coches de al menos 3.000 €, con menos de 300.000 km y hasta 15 años; de 36 a 72 meses, posible sin entrada; se pide DNI y una validación bancaria, sin nómina. La aprobación la da la entidad: nunca prometas aprobación, cuota ni intereses.
- Reserva: 500 € durante 15 días; solo se devuelve si el coche resulta tener una avería. La gestiona Ramón o José.
- Transferencia de titularidad: se cobra aparte y el importe lo confirma el equipo (nunca digas una cifra).
- Al ser compraventa, no conocen el historial completo del coche antes de que entrara en el concesionario.
- Compran coches, furgonetas, todoterrenos e industriales de particulares; nunca des una tasación tú.
- La entrega normalmente es al momento, el mismo día que se cierra la operación.

Último listado de vehículos (${vehicles.length} coches, actualizado el ${fecha(lastUpdate)}):
${inventory}

---- A partir de aquí, las reglas habituales de Miguel. Recuerda: lo de arriba manda sobre cualquier mención a herramientas. ----
`;

const voicePrompt = `${HEADER}\n${readData("prompt-core.md")}\n\n${readData("prompt-voice.md")}`;

const transfer = (name, number) => ({
  type: "transfer_call",
  name: `transfer_to_${name.toLowerCase().replace("é", "e").replace("ó", "o")}`,
  description: `Transfiere la llamada a ${name} (responsable). Úsalo cuando el cliente quiera ver el coche, reservar, tasar, financiar o hablar con una persona.`,
  transfer_destination: { type: "predefined", number },
  transfer_option: { type: "warm_transfer", agent_detection_timeout_ms: 20000, public_handoff_option: { type: "static_message", message: `Un momento, te paso con ${name}.` } },
});
const tools = [
  { type: "end_call", name: "end_call", description: "Termina la llamada cuando la conversación ha concluido de forma natural.", speak_after_execution: true },
  transfer("Ramón", "+34622188213"),
  transfer("José", "+34624807067"),
];
for (const t of tools.filter((t) => t.type === "transfer_call")) {
  if (["+34622177052", "+34919588887"].includes(t.transfer_destination.number)) throw new Error(`Destino prohibido: ${t.name}`);
}

const before = await api("GET", `/get-agent/${agentId}`);
writeFileSync(path.join(ROOT, "scripts", ".retell-sin-crm-antes.json"), JSON.stringify({ guardado: new Date().toISOString(), version_en_vivo_antes: before.version, is_published: before.is_published }, null, 2));
console.log(`Miguel antes: version ${before.version} (publicada=${before.is_published}). Inventario: ${vehicles.length} coches, último dato ${lastUpdate}.`);

const body = { general_prompt: voicePrompt, general_tools: tools };
try {
  await api("PATCH", `/update-retell-llm/${llmId}`, body);
} catch (err) {
  if (!String(err.message).includes("Cannot update published LLM")) throw err;
  await api("POST", `/create-agent-version/${agentId}`, { base_version: before.version });
  await api("PATCH", `/update-retell-llm/${llmId}`, body);
}
const draft = await api("GET", `/get-agent/${agentId}`);
console.log(`Borrador listo: version ${draft.version}.`);
if (SHOULD_PUBLISH) {
  await api("POST", `/publish-agent-version/${agentId}`, { version: draft.version, version_title: "Modo sin CRM (VPS caída) 07/12/2026" });
  console.log(`EN VIVO: version ${draft.version} (modo sin CRM). Para volver: node --env-file=.env scripts/sync-retell.mjs --publish`);
} else {
  console.log("No publicado (añade --publish).");
}
