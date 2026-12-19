// Arreglos de la revisión de Codex del bloque 1 (ronda 1): bóveda, base antigua, límites de login, cookie
// deslizante, cambio de cuenta entre pestañas y contraseña temporal.
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { join } from "node:path";
import { buildApp } from "../src/app";
import { Auth } from "../src/auth";
import { MIGRATIONS, MULTIUSER_MIGRATION, openDb } from "../src/db";
import { parseMasterKey } from "../src/signer";
import { HOST, PW, TEST_MASTER_KEY, loginCookie, makeApp, tmpDir } from "./helpers";

const open: { app: { close: () => Promise<unknown> } }[] = [];
const track = <T extends { app: { close: () => Promise<unknown> } }>(x: T) => (open.push(x), x);
afterEach(async () => {
  for (const x of open.splice(0)) await x.app.close().catch(() => {});
});

const boot = (dir: string, extra: Record<string, unknown> = {}) => buildApp({ profile: "test", dataDir: dir, masterKey: TEST_MASTER_KEY, logToStdout: false, chainMode: "mock", ...extra });

describe("bóveda: nunca una DEK nueva sobre claves existentes", () => {
  for (const kind of ["wallet", "setting_secret"] as const) {
    it(`con filas en ${kind} y sin vault_meta no arranca ni escribe nada`, async () => {
      const dir = tmpDir();
      const a = await makeApp(dir);
      if (kind === "wallet") expect((await a.call("POST", "/api/wallets", { count: 1, labelPrefix: "X" })).status).toBe(200);
      else expect((await a.call("PUT", "/api/settings", { ipfsKey: "clave-de-prueba-ipfs" })).status).toBe(200);
      a.ctx.db().prepare("DELETE FROM vault_meta").run();
      await a.app.close();
      await expect(boot(dir)).rejects.toMatchObject({ code: "INCONSISTENT" });
      const db = new Database(join(dir, "nebula.sqlite"));
      expect(db.prepare("SELECT COUNT(*) AS n FROM vault_meta").get()).toEqual({ n: 0 });
      db.close();
    });
  }

  it("reopen tras una parada sigue abriendo con la misma clave", async () => {
    const a = track(await makeApp());
    const ids = (await a.call("POST", "/api/wallets", { count: 1, labelPrefix: "R" })).json.wallets.map((w: { id: string }) => w.id);
    const before = (await a.call("POST", "/api/wallets/export", { ids })).json.keys[0].secretKey;
    a.ctx.vault.lock("manual");
    await a.ctx.vault.reopen();
    await a.ctx.vault.reopen();
    expect((await a.call("POST", "/api/wallets/export", { ids })).json.keys[0].secretKey).toBe(before);
  });

  it("parseMasterKey rechaza base64 con basura al final o sin relleno canónico", () => {
    const b = TEST_MASTER_KEY.toString("base64");
    expect(parseMasterKey(b)?.equals(TEST_MASTER_KEY)).toBe(true);
    expect(parseMasterKey(`${b}AAAA`)).toBeNull();
    expect(parseMasterKey(`${b}!!`)).toBeNull();
    expect(parseMasterKey(b.replace(/=$/, ""))).toBeNull();
  });
});

describe("base de la versión local", () => {
  it("se rechaza antes de migrar: ni el esquema ni user_version cambian", async () => {
    const dir = tmpDir();
    const db = new Database(join(dir, "nebula.sqlite"));
    for (let i = 0; i < MULTIUSER_MIGRATION; i++) db.exec(MIGRATIONS[i]);
    db.pragma(`user_version = ${MULTIUSER_MIGRATION}`);
    db.prepare("INSERT INTO vault_meta(id, version, kdf, salt, wrapped_dek, created_at, updated_at) VALUES(1, 1, '{}', x'00', x'00', 0, 0)").run();
    db.close();
    expect(() => openDb(dir)).toThrow(expect.objectContaining({ code: "LEGACY_VAULT" }));
    await expect(boot(dir)).rejects.toMatchObject({ code: "LEGACY_VAULT" });
    const after = new Database(join(dir, "nebula.sqlite"));
    expect(after.pragma("user_version", { simple: true })).toBe(MULTIUSER_MIGRATION);
    expect(after.prepare("SELECT 1 FROM sqlite_master WHERE name = 'app_user'").get()).toBeUndefined();
    after.close();
  });
});

describe("límites de login", () => {
  const meta = (ip: string) => ({ ip, userAgent: "test" });

  it("el éxito de una cuenta no limpia los fallos de la IP, y los contadores caducan", async () => {
    let now = 1_000_000;
    const db = openDb(tmpDir());
    const auth = new Auth(() => db, { cost: "fast", clock: () => now });
    for (const u of ["ana", "bea"]) await auth.createUser({ username: u, password: PW, role: "user", mustChangePassword: false }, null);
    // 10 fallos gratis por IP, repartidos entre nombres
    for (let i = 0; i < 10; i++) await expect(auth.login(`nadie${i}`, "mal-mal-mal-mal", meta("9.9.9.9"))).rejects.toMatchObject({ code: "BAD_CREDENTIALS" });
    await auth.login("ana", PW, meta("9.9.9.9"));
    // el undécimo ya cuenta: la IP espera aunque ana entrase bien
    await expect(auth.login("nadie-mas", "mal-mal-mal-mal", meta("9.9.9.9"))).rejects.toMatchObject({ code: "BAD_CREDENTIALS", retryInSec: 1 });
    await expect(auth.login("bea", PW, meta("9.9.9.9"))).rejects.toMatchObject({ code: "RETRY_LATER" });
    // pasados 15 min sin fallos, el contador de la IP vuelve a cero
    now += 16 * 60_000;
    await expect(auth.login("nadie-otra-vez", "mal-mal-mal-mal", meta("9.9.9.9"))).rejects.toMatchObject({ code: "BAD_CREDENTIALS" }); // espera 1 s solo ese nombre
    await auth.login("bea", PW, meta("9.9.9.9"));
    db.close();
  });

  it("una cuenta desactivada mientras se calcula el hash no recibe sesión", async () => {
    const db = openDb(tmpDir());
    const auth = new Auth(() => db, { cost: "fast" });
    const u = await auth.createUser({ username: "carla", password: PW, role: "user", mustChangePassword: false }, null);
    const p = auth.login("carla", PW, meta("1.1.1.1"));
    db.prepare("UPDATE app_user SET disabled = 1 WHERE id = ?").run(u.id);
    await expect(p).rejects.toMatchObject({ code: "BAD_CREDENTIALS" });
    db.close();
  });

  it("el admin inicial valida la longitud antes de escribir y se crea al corregirla", async () => {
    const db = openDb(tmpDir());
    const auth = new Auth(() => db, { cost: "fast" });
    await expect(auth.bootstrapAdmin("jefa", "x".repeat(300), true)).rejects.toMatchObject({ code: "WEAK_PASSWORD" });
    expect(auth.hasUsers()).toBe(false);
    expect(await auth.bootstrapAdmin("jefa", "y".repeat(256), true)).toBe(true);
    await expect(auth.login("jefa", "y".repeat(256), meta("2.2.2.2"))).resolves.toBeTruthy();
    db.close();
  });
});

describe("sesión en la web", () => {
  it("al deslizar la caducidad se renueva también la cookie", async () => {
    let now = Date.now();
    const dir = tmpDir();
    const { app } = track(await boot(dir, { clock: () => now, bootstrapAdmin: { username: "admin", password: PW, mustChangePassword: false } }));
    const cookie = await loginCookie(app, "admin", PW);
    const me = () => app.inject({ method: "GET", url: "/api/auth/me", headers: { host: HOST, cookie } });
    expect((await me()).headers["set-cookie"]).toBeUndefined();
    now += 2 * 60_000;
    // la web, al preparar la página, solo comprueba la sesión: la renovación queda para el navegador, que recibe la cookie
    const primed = await app.inject({ method: "GET", url: "/api/auth/me", headers: { host: HOST, cookie, "x-nox-prime": "1" } });
    expect(primed.statusCode).toBe(200);
    expect(primed.headers["set-cookie"]).toBeUndefined();
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: { host: HOST, "x-nox-prime": "1" } })).statusCode).toBe(401);
    const r = await me();
    expect(r.statusCode).toBe(200);
    expect(String(r.headers["set-cookie"])).toMatch(/^nox_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  });

  it("una pestaña que cree estar en otra cuenta recibe SESSION_CHANGED y no hace nada", async () => {
    const a = track(await makeApp());
    const me = (await a.call("GET", "/api/auth/me")).json.user.id as string;
    expect((await a.call("GET", "/api/wallets", undefined, { "x-nox-user": me })).status).toBe(200);
    const r = await a.call("POST", "/api/wallets", { count: 1, labelPrefix: "Ajena" }, { "x-nox-user": "otra-cuenta" });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("SESSION_CHANGED");
    expect((await a.call("GET", "/api/wallets")).json.wallets).toHaveLength(0);
  });

  it("con la contraseña temporal no se enseña lo pausado", async () => {
    const a = track(await makeApp());
    a.ctx.db().prepare("INSERT INTO kv(key, value) VALUES(?, ?)").run(`paused:${a.ctx.uid}`, JSON.stringify([{ id: "x", kind: "orden", label: "Orden pausada" }]));
    await a.ctx.auth.createUser({ username: "temporal", password: PW, role: "user", mustChangePassword: true }, null);
    const cookie = await loginCookie(a.app, "temporal", PW);
    const me = await a.request(cookie, "GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.json.paused).toEqual([]);
    expect((await a.call("GET", "/api/auth/me")).json.paused).not.toEqual([]);
  });
});

