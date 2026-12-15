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

type Opts = { method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; body?: unknown; raw?: boolean; signal?: AbortSignal };

/**
 * Cuenta con la que esta pestaña cree estar (la fija `useSession`). Va en cada petición (`x-nox-user`): si otra
 * pestaña cambió de cuenta, la API responde SESSION_CHANGED sin hacer nada y esta pestaña se recarga, así nunca
 * envía datos de una cuenta (p. ej. el autoguardado de un borrador) con la cookie de otra.
 */
let expectedUser: string | null = null;
export const setExpectedUser = (id: string | null) => {
  expectedUser = id;
};

/** Pantallas sin sesión: no redirigen a sí mismas. */
const AUTH_PAGES = ["/login", "/account/password"];

/** Cliente de la API. La sesión va en una cookie HttpOnly (`nox_session`); el navegador la envía sola. */
export async function api<T = unknown>(path: string, opts: Opts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (expectedUser) headers["x-nox-user"] = expectedUser;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), cache: "no-store", credentials: "same-origin", signal: opts.signal });
  } catch (e) {
    // una petición cancelada (`signal`) no es «sin conexión»: quien la canceló ya no espera respuesta
    if (opts.signal?.aborted) throw e;
    throw new ApiError(0, "OFFLINE", "No hay conexión con el servidor.");
  }
  if (opts.raw && res.ok) return (await res.blob()) as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 500 && !data.code) throw new ApiError(503, "OFFLINE", "El servidor no responde.");
    if (data.code === "SESSION_CHANGED" && typeof window !== "undefined") window.location.reload();
    else if (data.code === "BAD_SESSION") toAuthPage("/login");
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

/**
 * `next` seguro: solo rutas propias. Se rechazan `//otro`, barras invertidas y caracteres de control (el analizador
 * de URL convierte una barra invertida o un tabulador en parte de otro origen) y se comprueba el origen tras normalizar.
 */
export function safeNext(raw: string | null, fallback = "/") {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  try {
    const base = "http://nox.invalid";
    const u = new URL(raw, base);
    return u.origin === base ? `${u.pathname}${u.search}${u.hash}` : fallback;
  } catch {
    return fallback;
  }
}
