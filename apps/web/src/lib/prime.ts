// Datos que el servidor web lee de la API local (1-2 ms) al preparar la página y manda dentro de ella: el navegador
// se ahorra un viaje de ida y vuelta por cada uno (unos 185 ms desde Chile). Solo en componentes de servidor. Si algo
// falla o tarda, sale `null` y el navegador lo pide como siempre.
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { API_PORT, SESSION_COOKIE } from "@nebula/shared";
import type { PrimedLive } from "@/lib/live";

const API = `http://127.0.0.1:${process.env.NEBULA_API_PORT ?? API_PORT}`;

/** Respuesta en texto (se pasa tal cual al navegador) con la sesión de quien pide la página. Nunca se guarda. */
async function read(path: string, timeoutMs: number): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    // x-nox-prime: esta lectura no renueva la sesión (la cookie renovada no llegaría al navegador)
    const r = await fetch(`${API}/api${path}`, { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(token)}`, "x-nox-prime": "1" }, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}

/** La sesión, para que la app no empiece preguntando quién eres. */
export const primeSession = () => read("/auth/me", 1000);

/** Todo lo que pinta el Live al abrirse. No se espera: viaja en la misma respuesta según va estando. */
export function primeLive(mint: string): PrimedLive {
  return {
    id: randomUUID(),
    mint,
    snapshot: read(`/live/${mint}?after=0`, 5000),
    position: read(`/live/${mint}/position`, 5000),
    holders: read(`/live/${mint}/holders`, 5000),
    wallets: read("/wallets", 5000),
    folders: read("/folders", 5000),
  };
}
