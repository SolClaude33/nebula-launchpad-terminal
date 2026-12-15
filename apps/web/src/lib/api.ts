"use client";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryInSec = 0,
  ) {
    super(message);
  }
}

type Opts = { method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; body?: unknown; raw?: boolean };

/** Pantallas sin sesión: no redirigen a sí mismas. */
const AUTH_PAGES = ["/login", "/account/password"];

/** Cliente de la API. La sesión va en una cookie HttpOnly (`nox_session`); el navegador la envía sola. */
export async function api<T = unknown>(path: string, opts: Opts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), cache: "no-store", credentials: "same-origin" });
  } catch {
    throw new ApiError(0, "OFFLINE", "No hay conexión con el servidor.");
  }
  if (opts.raw && res.ok) return (await res.blob()) as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 500 && !data.code) throw new ApiError(503, "OFFLINE", "El servidor no responde.");
    if (data.code === "BAD_SESSION") toAuthPage("/login");
    else if (data.code === "MUST_CHANGE_PASSWORD") toAuthPage("/account/password");
    throw new ApiError(res.status, data.code ?? "ERROR", data.message ?? `Error ${res.status}`, data.retryInSec ?? 0);
  }
  return data as T;
}

/** Sin sesión (o con la contraseña temporal) se va a la pantalla que toca, recordando dónde estaba. */
function toAuthPage(page: string) {
  if (typeof window === "undefined" || AUTH_PAGES.some((p) => location.pathname.startsWith(p))) return;
  const next = location.pathname + location.search;
  // Recarga completa a propósito: ningún almacén del navegador conserva datos de la sesión anterior.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  window.location.href = `${page}?next=${encodeURIComponent(next)}`;
}

/** `next` seguro: solo rutas propias (nunca `//otro-dominio`). */
export const safeNext = (raw: string | null, fallback = "/") => (raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : fallback);
