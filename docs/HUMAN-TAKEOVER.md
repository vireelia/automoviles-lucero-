# Human Takeover — control de intervención humana

## Auditoría (01/12/2026)
| Canal | ¿Se detecta la intervención externa? | Cómo |
|---|---|---|
| WhatsApp desde el móvil (app WhatsApp Business, número Coexistence) | Sí | Webhook Zernio `message.sent` con `message.source = "whatsapp_business_app"` |
| WhatsApp desde el panel de Zernio | Sí | `message.sent` con `sentVia = "human"` |
| WhatsApp enviado por Carolina | Se excluye | `sentVia = "api"` / `source = "cloud_api"` |
| Gmail (web o móvil) | Sí, con un retraso de hasta 2 min | Revisión periódica de la carpeta Enviados; cualquier id que no esté en `system_sent_gmail_ids` lo escribió una persona |
| CRM | Sí | Las rutas de respuesta manual llaman a `registerHumanIntervention` |
| Manual | — | Botones "Tomar control", "Pausa indefinida" y "Reactivar" en cada conversación |

**REQUISITO ANTES DE ACTIVARLO:** en el panel de webhooks de Zernio hay que añadir el evento `message.sent` a la suscripción actual, que hoy solo incluye `message.received`. Sin ese paso, la detección de WhatsApp desde el móvil no funciona; los demás canales sí.

## Funcionamiento
- Estado por conversación (`data/human_takeover.json`). Claves:
  - `wa:<teléfono>` para WhatsApp.
  - `email:<dirección>` para correo.
  - `thread:<threadId>` para un hilo de Gmail.
- Cada mensaje humano pone la conversación en `HUMAN_ACTIVE` y reinicia el temporizador.
- La reactivación es automática tras 15 min en WhatsApp y 60 min en correo. Los tiempos se cambian en `/crm/control-humano`, solo con rol admin.
- **No se reenvía nada antiguo:** la IA no contesta ningún mensaje del cliente recibido antes de la última intervención humana o de la reactivación (`shouldAgentAnswer`).
- **Guardia doble:**
  1. Antes de generar: `chat/agent.ts` (devuelve `silent`, no encola) y `email/agent.ts` (lo marca como procesado con el resultado `intervencion_humana`).
  2. Antes de enviar: `outbound-guard.ts` por destinatario y `deliverEmail` por hilo.
- Las excepciones explícitas con `allowProactive` siguen funcionando: recordatorios de cita, avisos al equipo y envíos manuales desde el CRM.
- **Entre canales:** solo se pausa el otro canal si el mismo lead tiene teléfono y email exactos; nunca se fusionan contactos por parecido.
- Las protecciones anteriores se mantienen intactas:
  - el corte de conversaciones antiguas;
  - la deduplicación (`claimOnce`);
  - los topes de envío;
  - la restricción de solo responder a portales;
  - la pausa por chat existente.
- Idempotencia: `human_takeover_seen` por id de mensaje.

## Pruebas
`DATA_DIR=$(mktemp -d) npx tsx scripts/test-human-takeover.ts` ejecuta 9 casos.
