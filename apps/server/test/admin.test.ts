// Panel de administrador (bloque 4): solo el admin, sin datos de las wallets de nadie, contraseñas temporales que
// salen una vez y nunca se registran, y desactivar por la ruta pausa los motores igual que `ctx.setUserDisabled`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loginCookie, makeApp, PW } from "./helpers";

const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.app.close();
});
const env = async () => {
  const e = await makeApp();
  apps.push(e);
  return e;
};
const idOf = (e: Awaited<ReturnType<typeof makeApp>>, username: string) => (e.ctx.db().prepare("SELECT id FROM app_user WHERE username = ?").get(username) as { id: string }).id;

describe("Panel de administrador", () => {
  it("una cuenta normal recibe 403 en todas las rutas del panel", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const aId = e.ctx.uid;
    const routes: [Parameters<typeof b.call>[0], string, unknown?][] = [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", { username: "colado", role: "admin" }],
      ["POST", `/api/admin/users/${aId}/reset-password`, {}],
      ["POST", `/api/admin/users/${aId}/disable`, {}],
      ["POST", `/api/admin/users/${aId}/enable`, {}],
      ["POST", `/api/admin/users/${aId}/role`, { role: "user" }],
      ["GET", "/api/admin/system"],
      ["GET", "/api/admin/audit"],
    ];
    for (const [m, url, body] of routes) expect((await b.call(m, url, body)).status, `${m} ${url}`).toBe(403);
    // y nada cambió
    expect(e.ctx.db().prepare("SELECT COUNT(*) AS n FROM app_user WHERE username = 'colado'").get()).toEqual({ n: 0 });
    expect(e.ctx.auth.user(aId)).toMatchObject({ role: "admin", mustChangePassword: false });
    expect((await e.call("GET", "/api/auth/me")).status).toBe(200);
  });

  it("la lista lleva recuentos por cuenta y ninguna dirección", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const { wallets } = (await b.call("POST", "/api/wallets", { count: 3 })).json as { wallets: { id: string; address: string }[] };
    // una archivada no cuenta
    e.ctx.db().prepare("UPDATE wallet SET archived = 1 WHERE id = ?").run(wallets[2].id);
    await e.call("POST", "/api/wallets", { count: 1 });
    const r = await e.call("GET", "/api/admin/users");
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.json);
    for (const w of wallets) expect(text).not.toContain(w.address);
    expect(text).not.toMatch(/pw_hash|argon2/);
    const bruno = r.json.find((u: { username: string }) => u.username === "bruno");
    expect(bruno).toMatchObject({ role: "user", disabled: false, wallets: 2, sessions: 1, launches: 0, orders: 0 });
    expect(r.json.find((u: { username: string }) => u.username === "admin")).toMatchObject({ role: "admin", wallets: 1 });
  });

  it("crear una cuenta da una temporal una vez; con ella solo se puede cambiar la contraseña", async () => {
    const e = await env();
    const r = await e.call("POST", "/api/admin/users", { username: "Carla", role: "user" });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json.user).toMatchObject({ username: "carla", role: "user", mustChangePassword: true });
    const temp = r.json.password as string;
    expect(temp.length).toBeGreaterThanOrEqual(20);
    // la lista no la vuelve a dar
    expect(JSON.stringify((await e.call("GET", "/api/admin/users")).json)).not.toContain(temp);
    const cookie = await loginCookie(e.app, "carla", temp);
    expect((await e.request(cookie, "GET", "/api/wallets")).json.code).toBe("MUST_CHANGE_PASSWORD");
    // repetido: 409
    expect((await e.call("POST", "/api/admin/users", { username: "carla" })).status).toBe(409);
    // ni en el registro del sistema ni en el log del servidor
    expect(JSON.stringify((await e.call("GET", "/api/admin/audit")).json)).not.toContain(temp);
    const log = join(e.dataDir, "logs", "nebula.log");
    if (existsSync(log)) expect(readFileSync(log, "utf8")).not.toContain(temp);
  });

  it("restablecer: la contraseña anterior deja de valer, se cierran sus sesiones y ve el aviso", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    const r = await e.call("POST", `/api/admin/users/${bId}/reset-password`, {});
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const temp = r.json.password as string;
    expect((await b.call("GET", "/api/auth/me")).status).toBe(401);
    const cookie = await loginCookie(e.app, "bruno", temp);
    await expect(loginCookie(e.app, "bruno", PW)).rejects.toThrow(/401/);
    const me = await e.request(cookie, "GET", "/api/auth/me");
    expect(me.json.user).toMatchObject({ mustChangePassword: true, passwordResetByAdmin: true });
    expect((await e.request(cookie, "GET", "/api/wallets")).status).toBe(403);
    // al cambiarla desaparecen el cambio obligatorio y el aviso
    const ch = await e.request(cookie, "POST", "/api/auth/password", { currentPassword: temp, newPassword: "otra-clave-larga-456" });
    expect(ch.json.user).toMatchObject({ mustChangePassword: false, passwordResetByAdmin: false });
    const audit = JSON.stringify((await e.call("GET", "/api/admin/audit")).json);
    expect(audit).toContain("user.reset");
    expect(audit).not.toContain(temp);
  });

  it("el admin no restablece su propia contraseña ni cambia su propio rol; un id que no existe es 404", async () => {
    const e = await env();
    // con otro admin activo: la guarda del último admin no lo taparía
    await e.ctx.auth.createUser({ username: "admin2", password: "otra-clave-larga-123", role: "admin", mustChangePassword: false }, null);
    expect((await e.call("POST", `/api/admin/users/${e.ctx.uid}/reset-password`, {})).status).toBe(409);
    expect((await e.call("POST", `/api/admin/users/${e.ctx.uid}/role`, { role: "user" })).status).toBe(409);
    expect(e.ctx.auth.user(e.ctx.uid)).toMatchObject({ role: "admin" });
    expect((await e.call("GET", "/api/auth/me")).status).toBe(200);
    for (const path of ["reset-password", "disable", "enable"]) expect((await e.call("POST", `/api/admin/users/nadie/${path}`, {})).status, path).toBe(404);
    expect((await e.call("POST", "/api/admin/users/nadie/role", { role: "admin" })).status).toBe(404);
  });

  it("cambiar el rol vale desde la siguiente petición y nunca deja el sistema sin un admin activo", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    expect((await b.call("GET", "/api/admin/users")).status).toBe(403);
    expect((await e.call("POST", `/api/admin/users/${bId}/role`, { role: "admin" })).json).toMatchObject({ role: "admin" });
    expect((await b.call("GET", "/api/admin/users")).status).toBe(200);
    // con dos admins, bruno puede quitar el rol al primero; entonces bruno es el último y nadie se lo quita
    expect((await b.call("POST", `/api/admin/users/${e.ctx.uid}/role`, { role: "user" })).status).toBe(200);
    expect((await e.call("GET", "/api/admin/users")).status).toBe(403);
    expect(() => e.ctx.auth.setRole(bId, "user", null)).toThrow(expect.objectContaining({ code: "NOT_ALLOWED" }));
    // un admin desactivado no cuenta como activo
    const c = await e.ctx.auth.createUser({ username: "carla", password: "otra-clave-larga-123", role: "admin", mustChangePassword: false }, null);
    e.ctx.setUserDisabled(c.id, true, bId);
    expect(() => e.ctx.auth.setRole(bId, "user", null)).toThrow(expect.objectContaining({ code: "NOT_ALLOWED" }));
    expect(e.ctx.auth.user(bId)).toMatchObject({ role: "admin" });
  });

  it("desactivar por la ruta pausa sus motores y cierra sus sesiones; reactivar no reanuda nada", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    e.ctx.db().prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES('tb', 'dca', 'DCA', 'RUNNING', '{}', 0, 0, ?)").run(bId);
    const st = () => (e.ctx.db().prepare("SELECT status FROM task WHERE id = 'tb'").get() as { status: string }).status;
    const off = await e.call("POST", `/api/admin/users/${bId}/disable`, {});
    expect(off.json).toMatchObject({ disabled: true, sessions: 0, running: 0 });
    expect(st()).toBe("PAUSED");
    expect((await b.call("GET", "/api/auth/me")).status).toBe(401);
    await expect(loginCookie(e.app, "bruno", PW)).rejects.toThrow(/401/);
    // el admin no se desactiva a sí mismo
    expect((await e.call("POST", `/api/admin/users/${e.ctx.uid}/disable`, {})).status).toBe(409);
    const on = await e.call("POST", `/api/admin/users/${bId}/enable`, {});
    expect(on.json).toMatchObject({ disabled: false });
    expect(st()).toBe("PAUSED");
    await loginCookie(e.app, "bruno", PW);
  });

  it("sistema: carga, límites y registro con el nombre de quien lo hizo", async () => {
    const e = await env();
    await e.asNewUser("bruno");
    const s = await e.call("GET", "/api/admin/system");
    expect(s.json).toMatchObject({ load: { launchesRunning: 0, ordersRunning: 0, vanityRunning: 0, liveIndexers: 0, sessions: 2 }, limits: { launchesPerUser: 1, manualOrdersPerUser: 3, vanityPerUser: 1, vanityTotal: 2 } });
    await e.call("POST", "/api/admin/users", { username: "carla" });
    const audit = (await e.call("GET", "/api/admin/audit?limit=5")).json as { kind: string; actor: string | null }[];
    expect(audit.length).toBeLessThanOrEqual(5);
    expect(audit[0]).toMatchObject({ kind: "user.create", actor: "admin" });
    expect((await e.call("GET", "/api/admin/audit?limit=0")).status).toBe(400);
  });
});
