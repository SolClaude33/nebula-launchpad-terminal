// §7.3: copia automática diaria de la base conservando las últimas 7. Multiusuario: la API ya no lista,
// descarga ni restaura copias (la base lleva las wallets de todas las cuentas); se abren con la clave maestra.
import { describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app";
import { restoreBackup } from "../src/backups";
import { buildTestApp, HOST, loginCookie, makeApp, ORIGIN, PW, TEST_ADMIN, TEST_MASTER_KEY, tmpDir } from "./helpers";

const H = 3600_000;

describe("§7.3 · copias automáticas diarias", () => {
  it("una al día como mucho, se conservan las 7 últimas y la API no las expone", async () => {
    const clock = { now: Date.parse("2026-11-01T08:00:00Z") };
    const dir = tmpDir();
    const { app, ctx } = await buildTestApp({ profile: "test", dataDir: dir, logToStdout: false, chainMode: "mock", clock: () => clock.now });
    const get = (url: string) => app.inject({ method: "GET", url, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie } });
    expect(await ctx.backups.run()).toMatchObject({ name: "auto-20261101-080000.nebula-vault" });
    clock.now += 5 * H;
    expect(await ctx.backups.run()).toBeNull(); // menos de 24 h desde la última
    for (let d = 1; d <= 9; d++) {
      clock.now = Date.parse("2026-11-01T08:00:00Z") + d * 24 * H + 60_000;
      expect(await ctx.backups.run()).not.toBeNull();
    }
    const list = ctx.backups.list();
    expect(list).toHaveLength(7);
    expect(list[0].name).toBe("auto-20261110-080100.nebula-vault");
    expect(list[6].name).toBe("auto-20261104-080100.nebula-vault");
    expect(readFileSync(join(dir, "backups", list[0].name)).includes(Buffer.from(PW))).toBe(false);
    for (const url of ["/api/backups", `/api/backups/${list[0].name}`, "/api/vault/backup"]) expect((await get(url)).statusCode, url).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/vault/restore", headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, "content-type": "application/json" }, payload: "{}" })).statusCode).toBe(404);
    await app.close();
  });

  it.each(["automática", "antigua"])("restaurar una copia %s invalida todas las sesiones, incluida la del administrador", async (kind) => {
    const { app, ctx, dataDir, asNewUser, request } = await makeApp();
    const dest = join(tmpDir(), "restaurada");
    const cookies = [ctx.cookie, await loginCookie(app, TEST_ADMIN.username, PW), (await asNewUser("bruno")).cookie];
    try {
      if (kind === "automática") {
        const made = (await ctx.backups.run(true))!;
        mkdirSync(dest);
        copyFileSync(join(dataDir, "backups", made.name), join(dest, "nebula.sqlite"));
      } else {
        const snapshot = join(dataDir, "antigua.sqlite");
        await ctx.db().backup(snapshot);
        await restoreBackup(snapshot, dest);
        await expect(restoreBackup(snapshot, dest)).rejects.toMatchObject({ code: "EEXIST" });
      }
      // Hacer la copia no interrumpe a quienes están usando la base original.
      for (const cookie of cookies) expect((await request(cookie, "GET", "/api/auth/me")).status).toBe(200);
    } finally {
      await app.close();
    }
    const restored = await buildApp({ profile: "test", dataDir: dest, masterKey: TEST_MASTER_KEY, logToStdout: false, chainMode: "mock" });
    try {
      // owner: ninguna cuenta debe conservar sesiones de la copia
      expect.soft(restored.ctx.db().prepare("SELECT COUNT(*) AS n FROM app_session").get()).toEqual({ n: 0 });
      for (const cookie of cookies) {
        const res = await restored.app.inject({ method: "GET", url: "/api/auth/me", headers: { host: HOST, origin: ORIGIN, cookie } });
        expect.soft(res.statusCode).toBe(401);
      }
      await loginCookie(restored.app, TEST_ADMIN.username, PW);
    } finally {
      await restored.app.close();
    }
  });

  it("una copia se abre como base con la misma clave maestra (mismas wallets) y no con otra", async () => {
    const dir = tmpDir();
    const a = await buildTestApp({ profile: "test", dataDir: dir, logToStdout: false, chainMode: "mock" });
    const w = (await a.app.inject({ method: "POST", url: "/api/wallets", headers: { host: HOST, origin: ORIGIN, cookie: a.ctx.cookie, "content-type": "application/json" }, payload: JSON.stringify({ count: 2 }) })).json().wallets as { address: string }[];
    const exportKeys = async (x: typeof a, ids: string[]) => (await x.app.inject({ method: "POST", url: "/api/wallets/export", headers: { host: HOST, origin: ORIGIN, cookie: x.ctx.cookie, "content-type": "application/json" }, payload: JSON.stringify({ ids }) })).json().keys.map((k: { secretKey: string }) => k.secretKey).sort();
    const ids = (w as unknown as { id: string }[]).map((x) => x.id);
    const keysBefore = await exportKeys(a, ids);
    const made = (await a.ctx.backups.run(true))!;
    await a.app.close();
    const restoreDir = tmpDir();
    mkdirSync(restoreDir, { recursive: true });
    copyFileSync(join(dir, "backups", made.name), join(restoreDir, "nebula.sqlite"));
    await expect(buildApp({ profile: "test", dataDir: restoreDir, masterKey: randomBytes(32), logToStdout: false, chainMode: "mock" })).rejects.toMatchObject({ code: "BAD_MASTER_KEY" });
    const b = await buildTestApp({ profile: "test", dataDir: restoreDir, masterKey: TEST_MASTER_KEY, logToStdout: false, chainMode: "mock" });
    const restored = (await b.app.inject({ method: "GET", url: "/api/wallets", headers: { host: HOST, origin: ORIGIN, cookie: b.ctx.cookie } })).json().wallets.map((x: { address: string }) => x.address);
    expect(restored).toEqual(expect.arrayContaining(w.map((x) => x.address)));
    // no solo las direcciones: se descifran exactamente las mismas claves privadas
    expect(await exportKeys(b, ids)).toEqual(keysBefore);
    await b.app.close();
  });
});
