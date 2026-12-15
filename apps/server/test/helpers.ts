import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type BuildOpts, type Ctx } from "../src/app";

export const PW = "correct horse battery staple";
export const ORIGIN = "http://127.0.0.1:4317";
export const HOST = "127.0.0.1:4318";
/** Clave maestra fija de pruebas (NOX_MASTER_KEY). */
export const TEST_MASTER_KEY = Buffer.alloc(32, 7);
/** Admin que se crea al arrancar cada app de pruebas. */
export const TEST_ADMIN = { username: "admin", password: PW };

export const tmpDir = () => mkdtempSync(join(tmpdir(), "nebula-test-"));

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type TestCtx = Ctx & { cookie: string };

/** Inicia sesión y devuelve la cabecera `cookie` lista para usar (o lanza si falla). */
export async function loginCookie(app: Awaited<ReturnType<typeof buildApp>>["app"], username: string, password: string): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ username, password }) });
  if (r.statusCode !== 200) throw new Error(`login ${username}: ${r.statusCode} ${r.body}`);
  const set = String(r.headers["set-cookie"] ?? "");
  return set.split(";")[0];
}

/** buildApp de pruebas: clave maestra fija, admin creado y sesión iniciada (`ctx.cookie`). */
export async function buildTestApp(opts: Omit<BuildOpts, "masterKey"> & { masterKey?: Buffer }): Promise<{ app: Awaited<ReturnType<typeof buildApp>>["app"]; ctx: TestCtx }> {
  const { app, ctx } = await buildApp({ masterKey: TEST_MASTER_KEY, bootstrapAdmin: { ...TEST_ADMIN, mustChangePassword: false }, ...opts });
  const cookie = await loginCookie(app, TEST_ADMIN.username, TEST_ADMIN.password);
  return { app, ctx: Object.assign(ctx, { cookie }) as TestCtx };
}

export async function makeApp(dataDir = tmpDir()) {
  const { app, ctx } = await buildTestApp({ profile: "test", dataDir, logToStdout: false, chainMode: "mock" });
  const request = async (cookie: string | null, method: Method, url: string, body?: unknown, extra: Record<string, string> = {}) => {
    const res = await app.inject({
      method,
      url,
      headers: {
        host: HOST,
        origin: ORIGIN,
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = undefined;
    try {
      json = res.json();
    } catch {}
    return { status: res.statusCode, json, raw: res.rawPayload, headers: res.headers };
  };
  const call = (method: Method, url: string, body?: unknown, extra: Record<string, string> = {}) => request(ctx.cookie, method, url, body, extra);
  /** Crea una cuenta normal (directamente en el servidor) y devuelve un `call` con su sesión. */
  const asNewUser = async (username: string, password = PW) => {
    await ctx.auth.createUser({ username, password, role: "user", mustChangePassword: false }, null);
    const cookie = await loginCookie(app, username, password);
    return { cookie, call: (method: Method, url: string, body?: unknown, extra: Record<string, string> = {}) => request(cookie, method, url, body, extra) };
  };
  return { app, ctx, call, request, asNewUser, dataDir };
}
