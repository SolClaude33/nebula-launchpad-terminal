import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildTestApp, HOST, loginCookie, makeApp, ORIGIN, PW, TEST_MASTER_KEY, tmpDir } from "./helpers";
import { open, parseMasterKey, seal } from "../src/signer";
import { buildApp } from "../src/app";

type Closable = { app: { close: () => Promise<unknown> } };
const apps: Closable[] = [];
const track = <T extends Closable>(a: T) => (apps.push(a), a);
afterEach(async () => {
  while (apps.length) await apps.pop()!.app.close();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const login = (app: Closable["app"] & { inject: Awaited<ReturnType<typeof makeApp>>["app"]["inject"] }, body: unknown, origin = ORIGIN) =>
  app.inject({ method: "POST", url: "/api/auth/login", headers: { host: HOST, origin, "content-type": "application/json" }, payload: JSON.stringify(body) });

describe("Clave maestra del servidor (multiusuario, bloque 1)", () => {
  it("la base nueva queda abierta con la clave maestra; la base en disco no contiene ni la contraseña ni claves legibles", async () => {
    const { call, ctx, dataDir } = track(await makeApp());
    expect(ctx.vault.isUnlocked()).toBe(true);
    const w = await call("POST", "/api/wallets", { count: 3 });
    expect(w.json.wallets).toHaveLength(3);
    const keys = (await call("POST", "/api/wallets/export", { ids: w.json.created })).json.keys;
    ctx.db().pragma("wal_checkpoint(TRUNCATE)");
    const disk = readFileSync(join(dataDir, "nebula.sqlite")).toString("latin1");
    expect(disk).not.toContain(PW);
    expect(disk).not.toContain(TEST_MASTER_KEY.toString("base64"));
    for (const k of keys) expect(disk).not.toContain(k.secretKey);
    expect(disk).toContain(keys[0].address); // las direcciones son públicas
  });

  it("al reiniciar con la misma clave las claves siguen siendo las mismas; con otra clave el servidor no arranca y no toca nada", async () => {
    const dir = tmpDir();
    const a = await makeApp(dir);
    const ids = (await a.call("POST", "/api/wallets", { count: 2 })).json.created;
    const before = (await a.call("POST", "/api/wallets/export", { ids })).json.keys;
    await a.app.close();
    await expect(buildApp({ profile: "test", dataDir: dir, masterKey: randomBytes(32), logToStdout: false, chainMode: "mock" })).rejects.toMatchObject({ code: "BAD_MASTER_KEY" });
    await expect(buildApp({ profile: "test", dataDir: dir, masterKey: Buffer.alloc(16), logToStdout: false, chainMode: "mock" })).rejects.toMatchObject({ code: "BAD_MASTER_KEY" });
    const b = track(await makeApp(dir));
    const after = (await b.call("POST", "/api/wallets/export", { ids })).json.keys;
    expect(after.map((k: { secretKey: string }) => k.secretKey)).toEqual(before.map((k: { secretKey: string }) => k.secretKey));
  });

  it("una base con bóveda local antigua (protegida con contraseña) no arranca sin migrarla", async () => {
    const dir = tmpDir();
    const a = await makeApp(dir);
    a.ctx.db().prepare("UPDATE vault_meta SET wrap = 'password'").run();
    await a.app.close();
    await expect(buildApp({ profile: "test", dataDir: dir, masterKey: TEST_MASTER_KEY, logToStdout: false, chainMode: "mock" })).rejects.toMatchObject({ code: "LEGACY_VAULT" });
  });

  it("parseMasterKey acepta 32 bytes en base64 o hex y nada más", () => {
    const k = randomBytes(32);
    expect(parseMasterKey(k.toString("base64"))?.equals(k)).toBe(true);
    expect(parseMasterKey(k.toString("hex"))?.equals(k)).toBe(true);
    expect(parseMasterKey(randomBytes(16).toString("base64"))).toBeNull();
    expect(parseMasterKey("")).toBeNull();
    expect(parseMasterKey(undefined)).toBeNull();
  });
});

describe("Cifrado · AES-256-GCM con AAD", () => {
  it("un byte alterado o un cifrado movido a otra fila no descifra", () => {
    const key = randomBytes(32);
    const blob = seal(key, "wallet:a", Buffer.from("secreto"));
    expect(open(key, "wallet:a", blob).toString()).toBe("secreto");
    const tampered = Buffer.from(blob);
    tampered[14] ^= 1;
    expect(() => open(key, "wallet:a", tampered)).toThrow();
    expect(() => open(key, "wallet:b", blob)).toThrow();
  });
});

describe("Login y sesiones", () => {
  it("sin sesión no hay API; con una cookie inventada tampoco; tras cerrar sesión la cookie deja de valer", async () => {
    const { request, ctx } = track(await makeApp());
    expect((await request(null, "GET", "/api/wallets")).status).toBe(401);
    expect((await request("nox_session=inventada", "GET", "/api/wallets")).status).toBe(401);
    expect((await request(ctx.cookie, "GET", "/api/wallets")).status).toBe(200);
    expect((await request(ctx.cookie, "GET", "/api/auth/me")).json).toMatchObject({ profile: "test", user: { username: "admin", role: "admin", mustChangePassword: false }, paused: [] });
    expect((await request(ctx.cookie, "POST", "/api/auth/logout", {})).status).toBe(200);
    expect((await request(ctx.cookie, "GET", "/api/wallets")).status).toBe(401);
    expect((await request(null, "GET", "/api/health")).json).toEqual({ ok: true, profile: "test" });
  });

  it("la cookie es HttpOnly y SameSite; Secure solo con un origen público https", async () => {
    const a = track(await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock" }));
    const r = await login(a.app, { username: "admin", password: PW });
    expect(String(r.headers["set-cookie"])).toMatch(/^nox_session=[\w-]{20,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
    const pub = track(await buildApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock", publicOrigin: "https://nox.example.com", masterKey: TEST_MASTER_KEY, bootstrapAdmin: { username: "admin", password: PW, mustChangePassword: false } }));
    const r2 = await pub.app.inject({ method: "POST", url: "/api/auth/login", headers: { host: "nox.example.com", origin: "https://nox.example.com", "content-type": "application/json" }, payload: JSON.stringify({ username: "admin", password: PW }) });
    expect(r2.statusCode).toBe(200);
    expect(String(r2.headers["set-cookie"])).toMatch(/; Secure$/);
    // El Host de loopback sirve para el transporte de Next, pero el Origin debe ser el público.
    expect((await login(pub.app, { username: "admin", password: PW })).statusCode).toBe(403);
    expect((await login(pub.app, { username: "admin", password: PW }, "https://nox.example.com")).statusCode).toBe(200);
    expect((await pub.app.inject({ method: "GET", url: "/api/health", headers: { host: "localhost:4317" } })).statusCode).toBe(403);
    expect((await login(pub.app, { username: "admin", password: PW }, "https://evil.example.com")).statusCode).toBe(403);
  });

  it("error genérico, retardo creciente por usuario antes de calcular Argon2, y persiste tras reiniciar", async () => {
    const dir = tmpDir();
    const a = await makeApp(dir);
    const bad = await login(a.app, { username: "admin", password: "no-es-esta-clave" });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toMatchObject({ code: "BAD_CREDENTIALS", message: "Usuario o contraseña incorrectos." });
    const unknown = await login(a.app, { username: "nadie", password: "x" });
    expect(unknown.json().message).toBe("Usuario o contraseña incorrectos.");
    expect((await login(a.app, { username: "admin", password: PW })).statusCode).toBe(429);
    await a.app.close();
    // tras reiniciar el retardo sigue (está en la base); pasado, entra
    const { app } = await buildApp({ profile: "test", dataDir: dir, masterKey: TEST_MASTER_KEY, logToStdout: false, chainMode: "mock" });
    track({ app });
    expect((await login(app, { username: "admin", password: PW })).statusCode).toBe(429);
    await sleep(2100);
    expect((await login(app, { username: "admin", password: PW })).statusCode).toBe(200);
  });

  it("cuenta desactivada: sus sesiones dejan de valer y no puede entrar", async () => {
    const a = track(await makeApp());
    const u = await a.asNewUser("ana");
    expect((await u.call("GET", "/api/auth/me")).json.user).toMatchObject({ username: "ana", role: "user" });
    a.ctx.db().prepare("UPDATE app_user SET disabled = 1 WHERE username = 'ana'").run();
    expect((await u.call("GET", "/api/wallets")).status).toBe(401);
    expect((await login(a.app, { username: "ana", password: PW })).statusCode).toBe(401);
  });

  it("contraseña temporal: solo se puede ver la sesión, cambiarla o salir; al cambiarla se rota la sesión", async () => {
    const a = track(await makeApp());
    await a.ctx.auth.createUser({ username: "beto", password: "temporal-1234567", role: "user", mustChangePassword: true }, null);
    const cookie = await loginCookie(a.app, "beto", "temporal-1234567");
    expect((await a.request(cookie, "GET", "/api/wallets")).json.code).toBe("MUST_CHANGE_PASSWORD");
    expect((await a.request(cookie, "GET", "/api/auth/me")).json.user.mustChangePassword).toBe(true);
    expect((await a.request(cookie, "POST", "/api/auth/password", { currentPassword: "temporal-1234567", newPassword: "corta" })).status).toBe(400);
    expect((await a.request(cookie, "POST", "/api/auth/password", { currentPassword: "mala", newPassword: "nueva contraseña larga" })).json.code).toBe("BAD_PASSWORD");
    await sleep(1100);
    const ok = await a.request(cookie, "POST", "/api/auth/password", { currentPassword: "temporal-1234567", newPassword: "nueva contraseña larga" });
    expect(ok.status).toBe(200);
    expect(ok.json.user.mustChangePassword).toBe(false);
    const rotated = String(ok.headers["set-cookie"]).split(";")[0];
    expect(rotated).not.toBe(cookie);
    expect((await a.request(cookie, "GET", "/api/auth/me")).status).toBe(401); // la sesión vieja ya no vale
    expect((await a.request(rotated, "GET", "/api/wallets")).status).toBe(200);
    expect((await login(a.app, { username: "beto", password: "temporal-1234567" })).statusCode).toBe(401);
  });

  it("el alta inicial del admin solo ocurre con la base sin cuentas", async () => {
    const a = track(await makeApp());
    expect(await a.ctx.auth.bootstrapAdmin("otro", "otra contraseña larga", true)).toBe(false);
    expect((a.ctx.db().prepare("SELECT COUNT(*) AS n FROM app_user").get() as { n: number }).n).toBe(1);
  });

  it("ver la private key no pide la contraseña otra vez (decisión de Nicol)", async () => {
    const { call } = track(await makeApp());
    const ids = (await call("POST", "/api/wallets", { count: 1 })).json.created;
    const r = await call("POST", "/api/wallets/export", { ids });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
  });
});

describe("REQ-AUTO-008 · reinicio y parada", () => {
  it("al reiniciar, lo que estaba RUNNING aparece PAUSED y se lista en la sesión; nunca se reanuda solo", async () => {
    const dir = tmpDir();
    const a = await makeApp(dir);
    a.ctx.db().prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES('t2','limit','Límite','RUNNING','{}',0,0,?)").run(a.ctx.uid);
    await a.app.close();
    const b = track(await makeApp(dir));
    expect((b.ctx.db().prepare("SELECT status FROM task WHERE id='t2'").get() as { status: string }).status).toBe("PAUSED");
    expect((await b.call("GET", "/api/auth/me")).json.paused).toEqual([{ id: "t2", kind: "automatización", label: "Límite" }]);
    expect((await b.call("POST", "/api/auth/paused/ack", {})).json.paused).toEqual([]);
  });

  it("una parada de emergencia cierra la bóveda (423) y pausa lo RUNNING; reabrir no reanuda nada", async () => {
    const { call, ctx } = track(await makeApp());
    ctx.db().prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at) VALUES('t1','dca','DCA venta KEPLER','RUNNING','{}',0,0)").run();
    ctx.vault.lock("manual");
    expect((await call("GET", "/api/wallets")).status).toBe(423);
    const status = () => (ctx.db().prepare("SELECT status FROM task WHERE id='t1'").get() as { status: string }).status;
    expect(status()).toBe("PAUSED");
    await ctx.vault.reopen();
    expect((await call("GET", "/api/wallets")).status).toBe(200);
    expect(status()).toBe("PAUSED");
  });
});
