import { isIP } from "node:net";
import { NextResponse, type NextRequest } from "next/server";

import { API_PORT, publicOrigin, SESSION_COOKIE, WEB_PORT } from "@nebula/shared";

// NFR-SEC-003 en el lado de Next: solo el Host local o el del origen público (NOX_PUBLIC_ORIGIN, en Railway);
// una página con DNS rebinding (Host ajeno que resuelve a esta máquina) no recibe nada.
const PUBLIC = publicOrigin();
if (process.env.NOX_PUBLIC_ORIGIN !== undefined && !PUBLIC) throw new Error("NOX_PUBLIC_ORIGIN no es válido");
const ALLOWED = new Set(PUBLIC ? [PUBLIC.host] : [`127.0.0.1:${WEB_PORT}`, `localhost:${WEB_PORT}`]);
const API = `http://127.0.0.1:${process.env.NEBULA_API_PORT ?? API_PORT}`;

const AUTH_PAGES = ["/login", "/account/password"];

/**
 * NFR-SEC-005: CSP estricta con nonce por petición y sin scripts de terceros.
 * - `style-src-attr 'unsafe-inline'`: los atributos `style` que React renderiza no admiten nonce.
 * - Solo el origen público con TLS exige HTTPS para todos los recursos.
 * - Solo en desarrollo: `'unsafe-eval'`, `<style>` en línea y el WebSocket de recarga en caliente.
 */
function csp(nonce: string, host: string) {
  const dev = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    // En desarrollo la recarga en caliente inyecta <style> sin nonce; en producción solo nonce
    dev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self'${dev ? ` ws://${host}` : ""}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    ...(PUBLIC?.protocol === "https:" ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host") ?? "";
  const path = request.nextUrl.pathname;
  const healthcheck = host === "healthcheck.railway.app" && request.method === "GET" && path === "/api/health";
  if (!healthcheck && !ALLOWED.has(host)) return new NextResponse("Host no permitido", { status: 403 });
  if (path.startsWith("/api/")) {
    const origin = request.headers.get("origin");
    if (PUBLIC && origin !== null && origin !== PUBLIC.origin) return new NextResponse("Origen no permitido", { status: 403 });
    const url = new URL(API);
    url.pathname = path;
    url.search = request.nextUrl.search;
    // Railway fija X-Real-IP. El rewrite HTTP conserva X-Forwarded-For, así que
    // reemplazamos cualquier cadena aportada por el cliente antes de llegar a clientIp.
    const headers = new Headers(request.headers);
    const ip = headers.get("x-real-ip");
    headers.delete("x-forwarded-for");
    if (PUBLIC?.protocol === "https:" && ip && isIP(ip)) headers.set("x-forwarded-for", ip);
    return NextResponse.rewrite(url, { request: { headers } });
  }
  if (path.startsWith("/_next/") || path === "/favicon.ico") return NextResponse.next();
  // Sin cookie de sesión, directo al login (sin pintar el armazón). La sesión de verdad la valida la API.
  if (!request.cookies.has(SESSION_COOKIE) && !AUTH_PAGES.some((p) => path === p || path.startsWith(`${p}/`)) && path !== "/icon.svg") {
    const url = new URL("/login", PUBLIC ?? `http://${host}`);
    url.search = path === "/" ? "" : `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(url);
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const policy = csp(nonce, host);
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", policy);
  return res;
}
