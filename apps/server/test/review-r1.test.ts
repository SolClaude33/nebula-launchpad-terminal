// Revisión de Codex de los bloques 1 a 3 (ronda 1): un test por escenario de los hallazgos.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { bumpGeneration } from "../src/active";
import { b58encode } from "../src/base58";
import { SolanaSender } from "../src/chain/sender";
import type { RpcPool } from "../src/chain/rpc";
import type { PreparedTx } from "../src/chain/types";
import { addPaused, pausedList } from "../src/tasks";
import { OWNER, ownerDb, tmpDir } from "./helpers";
import { accounts, buy, config, draft, market, ok, portfolio, post, secret, task } from "./isolation-helpers";

const uidOf = async (call: Awaited<ReturnType<typeof accounts>>["a"]) => (await call("GET", "/api/auth/me")).json.user.id as string;

describe("B1 · ids de borrador y lanzamiento", () => {
  it("el id que usó A no lo puede usar B, ni a la vez ni después de borrarlo", async () => {
    const { a, b } = await accounts();
    const id = await draft(a, "De A");
    expect((await b("PUT", `/api/drafts/${id}`, { name: "De B" })).status).toBe(404);
    expect((await a("DELETE", `/api/drafts/${id}`)).status).toBe(200);
    expect((await b("PUT", `/api/drafts/${id}`, { name: "De B" })).status).toBe(404);
    expect((await b("POST", `/api/launches/${id}/reserve`)).status).toBe(404);
    // A sí puede volver a usar su propio id
    expect((await a("PUT", `/api/drafts/${id}`, { name: "De A otra vez" })).status).toBe(200);
  });

  it("dos prevuelos a la vez con el mismo id libre: solo uno es dueño; el otro recibe 404 sin nada del primero", async () => {
    const { a, b } = await accounts();
    const ownerA = await portfolio(a, "A");
    const ownerB = await portfolio(b, "B");
    const cfgA = await config(a, ownerA, "Uno");
    const cfgB = { ...(await config(b, ownerB, "Dos")), draftId: randomUUID() };
    const shared = { ...cfgA, draftId: cfgB.draftId };
    const [ra, rb] = await Promise.all([a("POST", "/api/launches/preflight", shared), b("POST", "/api/launches/preflight", cfgB)]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual([200, 404]);
    const winner = ra.status === 200 ? ra.json : rb.json;
    const loser = ra.status === 200 ? rb.json : ra.json;
    expect(JSON.stringify(loser)).not.toContain(winner.mint);
  });
});

describe("B2 · ids de tarea de un solo uso", () => {
  it("una tarea borrada no se recrea con su id, ni por A ni por B (sus ejecuciones y órdenes siguen ahí)", async () => {
    const { a, b } = await accounts();
    const m = await market(a);
    const ownerB = await portfolio(b, "B");
    const id = await task(a, m.mint, m.holder.id, "DCA de A");
    expect((await a("DELETE", `/api/automations/${id}`)).status).toBe(200);
    const body = (walletId: string) => ({ id, label: "Otra", config: { type: "dca", side: "buy", mint: m.mint, walletIds: [walletId], amount: { kind: "fixed", each: "10000000" }, intervalSec: 60, startDelaySec: 600, end: { kind: "amount", totalAmount: "30000000" } } });
    expect((await b("POST", "/api/automations", body(ownerB.holder.id))).status).toBe(404);
    expect((await a("POST", "/api/automations", body(m.holder.id))).status).toBe(404);
  });
});

describe("B3 · cuenta desactivada con un envío esperando cupo (sender real)", () => {
  it("no sale nada aunque la reactiven antes de que llegue el turno", async () => {
    const db = ownerDb(tmpDir());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = { sent: 0 };
    const conn = {
      getLatestBlockhash: async () => ({ blockhash: b58encode(randomBytes(32)), lastValidBlockHeight: 1000 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [], unitsConsumed: 1000 } }),
      sendRawTransaction: async () => (calls.sent++, "sig"),
      confirmTransaction: async () => ({ value: { err: null } }),
      getSignatureStatuses: async () => ({ value: [null] }),
      getBlockHeight: async () => 500,
    };
    // el envío espera su turno del limitador; las lecturas, no
    const pool = { run: async <T>(fn: (c: never) => Promise<T>, o?: { send?: boolean }) => (o?.send ? (await gate, fn(conn as never)) : fn(conn as never)) } as unknown as RpcPool;
    const s = new SolanaSender(pool, () => db, () => new Uint8Array(64), { computeUnitLimit: 200_000, priorityMicroLamports: () => 1, rebroadcastMs: 0 });
    const payer = b58encode(randomBytes(32));
    const tx: PreparedTx = { kind: "buy", payer, signers: [payer], payload: { instructions: [] } };
    const p = s.send(tx, { gen: 0, owner: OWNER, idempotencyKey: "espera-cupo" });
    await new Promise((r) => setTimeout(r, 20));
    db.prepare("UPDATE app_user SET disabled = 1 WHERE id = ?").run(OWNER);
    bumpGeneration(OWNER);
    db.prepare("UPDATE app_user SET disabled = 0 WHERE id = ?").run(OWNER);
    release();
    // no salió nada: el motivo real llega a quien llama y la fila no queda como enviada (R2: antes quedaba SENT y «pendiente»)
    await expect(p).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
    expect(calls.sent).toBe(0);
    expect(db.prepare("SELECT status, error_code FROM tx WHERE idempotency_key = ?").get("espera-cupo")).toEqual({ status: "EXPIRED", error_code: "ACCOUNT_DISABLED" });
    db.close();
  });

  it("con el mock: una orden esperando al enviar no sale si desactivan (y reactivan) la cuenta", async () => {
    const env = await accounts();
    const { ctx, a, b } = env;
    const m = await market(a);
    const ownerB = await portfolio(b, "B");
    void ownerB;
    const bId = await uidOf(b);
    const holderB = (await post(b, "/wallets", { count: 1, role: "holder" })).created[0] as string;
    await post(b, "/dev/airdrop", { walletIds: [holderB], sol: 1 });
    const ledger = ctx.chain.get().ledger!;
    ledger.sendDelayMs = 150;
    const order = buy(m.mint, holderB);
    expect((await b("POST", "/api/trade", order)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    ctx.setUserDisabled(bId, true, ctx.uid);
    ctx.setUserDisabled(bId, false, ctx.uid);
    await ctx.trading.waitIdle(order.id, 3000);
    ledger.sendDelayMs = 0;
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE idempotency_key LIKE ?").get(`trade:${order.id}:%`)).toEqual({ n: 0 });
  });
});

describe("B4 · desactivar durante la comprobación de «Lanzar»", () => {
  it("si la cuenta se desactiva y reactiva mientras se comprueba, no se lanza", async () => {
    const { ctx, a, b } = await accounts();
    const bId = await uidOf(b);
    const cfg = await config(b, await portfolio(b, "B"), "Lento");
    const ledger = ctx.chain.get().ledger!;
    ledger.sendDelayMs = 150;
    const p = b("POST", "/api/launches/launch", cfg);
    await new Promise((r) => setTimeout(r, 40));
    ctx.setUserDisabled(bId, true, ctx.uid);
    ctx.setUserDisabled(bId, false, ctx.uid);
    const r = await p;
    ledger.sendDelayMs = 0;
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("ACCOUNT_DISABLED");
    expect((ctx.db().prepare("SELECT status FROM launch WHERE id = ?").get(cfg.draftId) as { status: string } | undefined)?.status ?? "PREPARED").toBe("PREPARED");
    void a;
  });
});

describe("I2 · desactivar con un vanity de un borrador ya borrado", () => {
  it("para el vanity y hace igualmente las demás pausas", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const id = await draft(b, "Vanity");
    expect((await b("POST", `/api/launches/${id}/vanity/generate`, { suffix: "zzzzz" })).status).toBe(200);
    expect((await b("DELETE", `/api/drafts/${id}`)).status).toBe(200);
    ctx.db().prepare("INSERT INTO task(id, type, label, status, config, created_at, updated_at, user_id) VALUES('tb2', 'dca', 'DCA', 'RUNNING', '{}', 0, 0, ?)").run(bId);
    expect(() => ctx.setUserDisabled(bId, true, ctx.uid)).not.toThrow();
    expect((ctx.db().prepare("SELECT status FROM task WHERE id = 'tb2'").get() as { status: string }).status).toBe("PAUSED");
    expect(ctx.vanity.status(bId, id).job?.status).toBe("CANCELLED");
  });
});

describe("I3 · desactivar durante el cambio de contraseña", () => {
  it("no cambia la contraseña ni deja una sesión nueva", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const before = (ctx.db().prepare("SELECT pw_hash FROM app_user WHERE id = ?").get(bId) as { pw_hash: string }).pw_hash;
    const p = ctx.auth.changeOwnPassword(bId, "correct horse battery staple", "otra contraseña muy larga 123", { ip: "127.0.0.1", userAgent: "test" });
    ctx.setUserDisabled(bId, true, ctx.uid);
    await expect(p).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect((ctx.db().prepare("SELECT pw_hash FROM app_user WHERE id = ?").get(bId) as { pw_hash: string }).pw_hash).toBe(before);
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM app_session WHERE user_id = ?").get(bId)).toEqual({ n: 0 });
  });
});

describe("I4 · cupo de órdenes manuales", () => {
  it("cuatro órdenes a la vez: como mucho tres en marcha", async () => {
    const { ctx, a } = await accounts();
    const m = await market(a);
    ctx.chain.get().ledger!.sendDelayMs = 200;
    const orders = [0, 1, 2, 3].map(() => buy(m.mint, m.holder.id));
    const res = await Promise.all(orders.map((o) => a("POST", "/api/trade", o)));
    ctx.chain.get().ledger!.sendDelayMs = 0;
    for (const [i, o] of orders.entries()) if (res[i].status === 200) await ctx.trading.waitIdle(o.id, 3000);
    expect(res.filter((r) => r.status === 200).length).toBe(3);
    expect(res.filter((r) => r.status === 429 && r.json.code === "LIMIT").length).toBe(1);
  });
});

describe("I5 · I6 · I8 · M3", () => {
  it("una cuenta normal no puede probar la clave de Pinata", async () => {
    const { b } = await accounts();
    expect((await b("POST", "/api/settings/ipfs/test", {})).status).toBe(403);
  });

  it("la actividad de la wallet de B no incluye el envío que le hizo A", async () => {
    const { a, b } = await accounts();
    const ownerA = await portfolio(a, "A");
    const walletB = (await post(b, "/wallets", { count: 1 })).wallets[0] as { id: string; address: string };
    const plan = await post(a, "/operations/preview", { kind: "transfer", fromId: ownerA.funder.id, to: walletB.address, lamports: "1000000" });
    await post(a, `/operations/${plan.id}/execute`);
    await new Promise((r) => setTimeout(r, 300));
    const act = await ok(b, "GET", `/wallets/${walletB.id}/activity`);
    expect(JSON.stringify(act)).not.toMatch(/"(in|out)Lamports":[1-9]/);
  });

  it("importar como mint una clave que ya es de otra cuenta da 409 KEY_IN_USE, sea wallet o mint", async () => {
    const { a, b } = await accounts();
    const k = secret();
    expect((await post(a, "/wallets/import", { text: k })).rows[0].status).toBe("imported");
    const id = await draft(b, "Mint");
    const r = await b("POST", `/api/launches/${id}/vanity/import`, { secret: k });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("KEY_IN_USE");
    const mintKey = b58encode(Keypair.generate().secretKey);
    const idA = await draft(a, "Mint A");
    expect((await a("POST", `/api/launches/${idA}/vanity/import`, { secret: mintKey })).status).toBe(200);
    const r2 = await b("POST", `/api/launches/${id}/vanity/import`, { secret: mintKey });
    expect(r2.status).toBe(409);
    expect(r2.json.code).toBe("KEY_IN_USE");
  });

  it("cambiar solo preferencias deja en la actividad propia qué se cambió", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    expect((await b("PUT", "/api/settings", { theme: "light" })).status).toBe(200);
    const row = ctx.db().prepare("SELECT detail FROM activity_log WHERE user_id = ? AND kind = 'settings.update' ORDER BY id DESC").get(bId) as { detail: string };
    expect(row.detail).toContain("theme");
  });
});

describe("M2 · lista de pausas por tipo e id", () => {
  it("una orden y una tarea con el mismo id no se pisan", async () => {
    const { ctx } = await accounts();
    addPaused(ctx.db(), ctx.uid, { id: "mismo", kind: "orden", label: "Orden" });
    addPaused(ctx.db(), ctx.uid, { id: "mismo", kind: "automatización", label: "Tarea" });
    expect(pausedList(ctx.db(), ctx.uid).filter((p) => p.id === "mismo")).toHaveLength(2);
  });
});
