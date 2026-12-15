// Multiusuario (bloque 3): desactivar una cuenta la deja quieta, y los datos de la versión de un solo operador
// pasan al admin al arrancar (una sola vez).
import { afterEach, describe, expect, it } from "vitest";
import { assignOrphans, kvGet } from "../src/db";
import { makeApp, tmpDir } from "./helpers";

const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.app.close();
});
const track = <T extends Awaited<ReturnType<typeof makeApp>>>(a: T) => (apps.push(a), a);

describe("Cuenta desactivada", () => {
  it("pausa lo suyo, cierra sus sesiones y no firma ni envía nada; lo de otra cuenta sigue", async () => {
    const env = track(await makeApp());
    const { ctx, call: a } = env;
    const b = await env.asNewUser("bruno");
    const bId = (await b.call("GET", "/api/auth/me")).json.user.id as string;
    const { created } = (await b.call("POST", "/api/wallets", { count: 1 })).json as { created: string[] };
    const addr = (ctx.db().prepare("SELECT address FROM wallet WHERE id = ?").get(created[0]) as { address: string }).address;
    const ins = ctx.db().prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES(?, 'dca', 'DCA', 'RUNNING', '{}', 0, 0, ?)");
    ins.run("tb", bId);
    ins.run("ta", ctx.uid);

    ctx.setUserDisabled(bId, true, ctx.uid);

    const status = (id: string) => (ctx.db().prepare("SELECT status FROM task WHERE id = ?").get(id) as { status: string }).status;
    expect(status("tb")).toBe("PAUSED");
    expect(status("ta")).toBe("RUNNING");
    expect((await b.call("GET", "/api/auth/me")).status).toBe(401);
    expect((await a("GET", "/api/auth/me")).status).toBe(200);
    expect(() => ctx.vault.signMessage(bId, addr, new Uint8Array([1, 2, 3]))).toThrow(expect.objectContaining({ code: "ACCOUNT_DISABLED" }));
    const tx = await ctx.chain.get().transfers.build(addr, [{ to: addr, lamports: 1n }]);
    await expect(ctx.chain.get().sender.send(tx[0], { gen: 0, idempotencyKey: "off-1", owner: bId })).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE idempotency_key = 'off-1'").get()).toEqual({ n: 0 });

    // Reactivarla no reanuda nada
    ctx.setUserDisabled(bId, false, ctx.uid);
    expect(status("tb")).toBe("PAUSED");
  });

  it("nadie se desactiva a sí mismo y siempre queda un admin activo", async () => {
    const env = track(await makeApp());
    const { ctx } = env;
    expect(() => ctx.setUserDisabled(ctx.uid, true, ctx.uid)).toThrow(expect.objectContaining({ code: "NOT_ALLOWED" }));
    const other = await ctx.auth.createUser({ username: "admin2", password: "otra-clave-larga-123", role: "admin", mustChangePassword: false }, ctx.uid);
    // el otro admin puede desactivar al primero, pero no al último que queda
    ctx.setUserDisabled(ctx.uid, true, other.id);
    expect(() => ctx.setUserDisabled(other.id, true, null)).toThrow(expect.objectContaining({ code: "NOT_ALLOWED" }));
  });
});

describe("Claves de envío", () => {
  it("una clave de otra cuenta es «No encontrado»: ni se reutiliza su firma ni se pisa su fila", async () => {
    const env = track(await makeApp());
    const { ctx } = env;
    const b = await env.asNewUser("bruno");
    const bId = (await b.call("GET", "/api/auth/me")).json.user.id as string;
    const { created } = (await b.call("POST", "/api/wallets", { count: 1 })).json as { created: string[] };
    const addr = (ctx.db().prepare("SELECT address FROM wallet WHERE id = ?").get(created[0]) as { address: string }).address;
    ctx.db().prepare("INSERT INTO tx(idempotency_key, kind, signature, status, payer, created_at, updated_at, user_id) VALUES('k-admin', 'transfer', 'SigAdmin', 'CONFIRMED', 'PayerA', 0, 0, ?)").run(ctx.uid);
    const { sender, transfers } = ctx.chain.get();
    const tx = (await transfers.build(addr, [{ to: addr, lamports: 1n }]))[0];
    await expect(sender.send(tx, { gen: 0, idempotencyKey: "k-admin", owner: bId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(sender.sendBundle([{ tx, idempotencyKey: "k-admin" }], { gen: 0, owner: bId, bundleKey: "bk" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(ctx.db().prepare("SELECT signature, user_id AS u FROM tx WHERE idempotency_key = 'k-admin'").get()).toEqual({ signature: "SigAdmin", u: ctx.uid });
  });
});

describe("Datos de antes del multiusuario", () => {
  it("al arrancar pasan al admin (filas y claves kv) y un segundo arranque no cambia nada", async () => {
    const dir = tmpDir();
    const first = await makeApp(dir);
    const db = first.ctx.db();
    db.prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES('t-old', 'dca', 'DCA viejo', 'RUNNING', '{}', 0, 0, '')").run();
    db.prepare("INSERT INTO launch_draft(id, data, created_at, updated_at, user_id) VALUES('d-old', '{}', 0, 0, '')").run();
    db.prepare("INSERT INTO kv(key, value) VALUES('paused', ?)").run(JSON.stringify([{ id: "o-old", kind: "orden", label: "Orden vieja" }]));
    db.prepare("INSERT INTO kv(key, value) VALUES('launchMint:d-old', 'MintViejo'), ('vanityMint:d-old', 'VanityViejo')").run();
    const admin = first.ctx.uid;
    // datos ya con dueño (otra cuenta) y un segundo admin, más nuevo: nada de eso cambia de manos
    const bruno = await first.ctx.auth.createUser({ username: "bruno", password: "otra-clave-larga-123", role: "user", mustChangePassword: false }, admin);
    await first.ctx.auth.createUser({ username: "admin2", password: "otra-clave-larga-456", role: "admin", mustChangePassword: false }, admin);
    db.prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES('t-bruno', 'dca', 'DCA de Bruno', 'IDLE', '{}', 0, 0, ?)").run(bruno.id);
    db.prepare("INSERT INTO kv(key, value) VALUES(?, 'MintDeBruno')").run(`launchMint:${bruno.id}:d-bruno`);
    await first.app.close();

    const again = track(await makeApp(dir));
    const db2 = again.ctx.db();
    expect(db2.prepare("SELECT user_id AS u FROM task WHERE id = 't-old'").get()).toEqual({ u: admin });
    expect(db2.prepare("SELECT user_id AS u FROM launch_draft WHERE id = 'd-old'").get()).toEqual({ u: admin });
    expect(kvGet(db2, "paused")).toBeUndefined();
    expect(kvGet(db2, "launchMint:d-old")).toBeUndefined();
    expect(kvGet(db2, `launchMint:${admin}:d-old`)).toBe("MintViejo");
    expect(kvGet(db2, `vanityMint:${admin}:d-old`)).toBe("VanityViejo");
    // la pausa vieja y la del reinicio, juntas en la lista del admin
    const paused = (await again.call("GET", "/api/auth/me")).json.paused as { id: string }[];
    expect(paused.map((p) => p.id).sort()).toEqual(["o-old", "t-old"]);
    const drafts = (await again.call("GET", "/api/drafts")).json.items as { id: string }[];
    expect(drafts.map((d) => d.id)).toContain("d-old");
    expect(db2.prepare("SELECT user_id AS u FROM task WHERE id = 't-bruno'").get()).toEqual({ u: bruno.id });
    expect(kvGet(db2, `launchMint:${bruno.id}:d-bruno`)).toBe("MintDeBruno");
    // segundo paso: nada que mover
    expect(assignOrphans(db2)).toBe(0);
  });
});
