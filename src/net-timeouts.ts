// Límite de tiempo por defecto para TODA llamada HTTP externa (fetch).
//
// Causa de fondo de las caídas de diciembre 2026 (Daniel parado el 09/12,
// Carolina sin responder del 03/12 al 15/12): varias llamadas a servicios
// externos (OpenAI, Google, Graph de Meta) no tenían límite de tiempo. Si el
// servicio no contestaba, el agente se quedaba esperando para siempre y el
// ciclo entero se colgaba. Esto se carga lo primero en server.ts y envuelve
// el fetch global: si la llamada no trae ya su propio `signal`, se le pone
// un tiempo máximo según el destino. Las que ya tienen el suyo no cambian.

const DEFAULT_MS = 30_000;
const BY_HOST: { match: RegExp; ms: number }[] = [
  { match: /api\.openai\.com|\/chat\/completions/, ms: 90_000 }, // respuestas largas con herramientas
  { match: /higgsfield/i, ms: 180_000 }, // Studio: subidas/generación de vídeo
  { match: /googleapis\.com|graph\.facebook\.com|zernio\.com|retellai\.com/, ms: 30_000 },
];

const originalFetch = globalThis.fetch;

function timeoutFor(input: unknown): number {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url?: string })?.url ?? "";
  return BY_HOST.find((r) => r.match.test(url))?.ms ?? DEFAULT_MS;
}

globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const hasSignal = Boolean(init?.signal) || (typeof Request !== "undefined" && input instanceof Request && input.signal);
  if (hasSignal) return originalFetch(input, init);
  return originalFetch(input, { ...init, signal: AbortSignal.timeout(timeoutFor(input)) });
}) as typeof fetch;

export {};
