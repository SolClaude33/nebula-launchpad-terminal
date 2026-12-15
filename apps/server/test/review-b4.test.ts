// Revisión de Codex del bloque 4 (panel de admin), ronda 1:
// - B1: el permiso de admin se vuelve a mirar tras leer el cuerpo y, en alta y restablecer, dentro de la transacción
//   tras el hash: si el admin pierde el rol o la sesión mientras tanto, no se hace nada.
// - I1: el registro del sistema va en la misma transacción que el cambio: si no se puede registrar, no cambia nada.
// - I2: la tabla de direcciones lleva una guarda de admin hasta el envío y los reenvíos.
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { Keypair } from "@solana/web3.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { generation } from "../src/active";
import { b58encode } from "../src/base58";
import { createChain } from "../src/chain";
import { SolanaSender } from "../src/chain/sender";
import { RpcPool } from "../src/chain/rpc";
import type { PreparedTx } from "../src/chain/types";
import { HOST, loginCookie, makeApp, ORIGIN, OWNER, ownerDb, PW, tmpDir } from "./helpers";
import { accounts, buy, flip, gate, market, portfolio, post, trade, type Call } from "./isolation-helpers";

const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.app.close();
});
const env = async () => {
  const e = await makeApp();
  apps.push(e);
  // un segundo admin que puede quitarle el rol al primero mientras su petición espera
  const other = await e.ctx.auth.createUser({ username: "admin2", password: "otra-clave-larga-123", role: "admin", mustChangePassword: false }, null);
  return { ...e, other: other.id };
};
const idOf = (e: Awaited<ReturnType<typeof makeApp>>, username: string) => (e.ctx.db().prepare("SELECT id FROM app_user WHERE username = ?").get(username) as { id: string }).id;
const audits = (e: Awaited<ReturnType<typeof makeApp>>, kind: string) => (e.ctx.db().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = ?").get(kind) as { n: number }).n;

describe("B1 · el admin pierde el permiso mientras se atiende su petición", () => {
  it("alta: si le quitan el rol durante el hash, no se crea la cuenta ni se da la temporal", async () => {
    const e = await env();
    const g = gate(e.ctx.auth, "hashPassword");
    const p = e.call("POST", "/api/admin/users", { username: "colada", role: "admin" });
    await g.entered;
    e.ctx.auth.setRole(e.ctx.uid, "user", e.other);
    g.release();
    const r = await p;
    expect(r.status).toBe(403);
    expect(r.json?.password).toBeUndefined();
    expect(e.ctx.db().prepare("SELECT COUNT(*) AS n FROM app_user WHERE username = 'colada'").get()).toEqual({ n: 0 });
    expect(audits(e, "user.create")).toBe(1); // solo el alta de admin2
  });

  it("restablecer: si le cierran la sesión durante el hash, la contraseña y las sesiones de la otra cuenta siguen igual", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    const g = gate(e.ctx.auth, "hashPassword");
    const p = e.call("POST", `/api/admin/users/${bId}/reset-password`, {});
    await g.entered;
    e.ctx.auth.revokeAll(e.ctx.uid);
    g.release();
    const r = await p;
    expect([401, 403]).toContain(r.status);
    expect(r.json?.password).toBeUndefined();
    expect((await b.call("GET", "/api/auth/me")).status).toBe(200);
    expect(e.ctx.auth.user(bId)).toMatchObject({ mustChangePassword: false, passwordResetByAdmin: false });
    await loginCookie(e.app, "bruno", PW);
    expect(audits(e, "user.reset")).toBe(0);
  });

  it("cambiar un rol: si le quitan el rol mientras llega el cuerpo, no cambia nada", async () => {
    const e = await env();
    await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    const body = new PassThrough();
    const p = e.app.inject({ method: "POST", url: `/api/admin/users/${bId}/role`, headers: { host: HOST, origin: ORIGIN, cookie: e.ctx.cookie, "content-type": "application/json" }, payload: body });
    body.write('{"role":');
    await new Promise((r) => setTimeout(r, 30));
    e.ctx.auth.setRole(e.ctx.uid, "user", e.other);
    body.end('"admin"}');
    const r = await p;
    expect(r.statusCode).toBe(403);
    expect(e.ctx.auth.user(bId)).toMatchObject({ role: "user" });
  });
});

describe("I1 · el registro del sistema va con el cambio", () => {
  it("si no se puede registrar, ni se restablece la contraseña ni se crea la cuenta", async () => {
    const e = await env();
    const b = await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    e.ctx.db().exec("ALTER TABLE audit_log RENAME TO audit_log_off");
    try {
      expect((await e.call("POST", `/api/admin/users/${bId}/reset-password`, {})).status).toBe(500);
      expect((await b.call("GET", "/api/auth/me")).status).toBe(200);
      expect(e.ctx.auth.user(bId)).toMatchObject({ mustChangePassword: false });
      expect((await e.call("POST", "/api/admin/users", { username: "carla" })).status).toBe(500);
      expect(e.ctx.db().prepare("SELECT COUNT(*) AS n FROM app_user WHERE username = 'carla'").get()).toEqual({ n: 0 });
      expect((await e.call("POST", `/api/admin/users/${bId}/role`, { role: "admin" })).status).toBe(500);
      expect(e.ctx.auth.user(bId)).toMatchObject({ role: "user" });
      expect((await e.call("POST", `/api/admin/users/${bId}/disable`, {})).status).toBe(500);
      expect((await b.call("GET", "/api/auth/me")).status).toBe(200);
    } finally {
      e.ctx.db().exec("ALTER TABLE audit_log_off RENAME TO audit_log");
    }
  });
});

describe("I2 · tabla de direcciones: guarda de admin hasta el envío", () => {
  it.each(["ensure", "deactivate", "close"])("ALT %s: si le quitan el rol en la cola, no sale nada", async (action) => {
    const { ctx, a } = await accounts();
    const admin2 = await ctx.auth.createUser({ username: "admin2", password: PW, role: "admin", mustChangePassword: false }, ctx.uid);
    const { funder } = await portfolio(a, "A");
    const table = { address: Keypair.generate().publicKey.toBase58(), authority: funder.address, lamports: 1000000n };
    const rpc = {
      getSlot: async () => 1000,
      getLatestBlockhash: async () => ({ blockhash: table.address, lastValidBlockHeight: 1100 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn(async () => "firma"),
      confirmTransaction: async () => ({ value: { err: "fallo simulado" } }),
    };
    vi.spyOn(RpcPool.prototype, "start").mockImplementation(() => {});
    vi.spyOn(RpcPool.prototype, "run").mockImplementation(async (fn) => fn(rpc as never));
    onTestFinished(() => void vi.restoreAllMocks());
    const chain = createChain({ profile: "test", mode: "rpc", endpoints: [{ http: "http://127.0.0.1:8899" }], db: ctx.db, sign: () => new Uint8Array(64), priorityMicroLamports: () => 0 });
    const alt = chain.launchAlt;
    ctx.chain.get().launchAlt = alt;
    alt.closing = async () => action === "close"
      ? { current: null, closing: { ...table, deactivationSlot: 1, slotsLeft: 0 } }
      : { current: table, closing: null };
    alt.status = async () => ({ ready: false, address: null, keys: 0, rentLamports: 0n });
    chain.adapter.buildCreateTx = async () => ({ kind: "create", payer: funder.address, signers: [funder.address], payload: { instructions: [] } });

    const g = gate(alt, action === "ensure" ? "ensure" : "closing");
    const p = a("POST", "/api/launches/alt" + (action === "ensure" ? "" : "/" + action), { payerWalletId: funder.id, recipientId: funder.id });
    await g.entered;
    // quitarle el rol no cambia su generación: solo la guarda de admin lo para
    ctx.auth.setRole(ctx.uid, "user", admin2.id);
    g.release();
    const res = await p;
    expect(rpc.sendRawTransaction.mock.calls).toHaveLength(0);
    expect(res.status).toBe(403);
  });

  it("sender real: con la guarda en falso no sale nada, y al pasar a falso se paran los reenvíos", async () => {
    const db = ownerDb(tmpDir());
    const payer = b58encode(randomBytes(32));
    const tx: PreparedTx = { kind: "transfer", payer, signers: [payer], payload: { instructions: [] } };
    const calls = { sent: 0 };
    const conn = {
      getLatestBlockhash: async () => ({ blockhash: b58encode(randomBytes(32)), lastValidBlockHeight: 1000 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [], unitsConsumed: 1000 } }),
      sendRawTransaction: async () => (calls.sent++, "sig"),
      confirmTransaction: async () => new Promise(() => {}),
      getSignatureStatuses: async () => ({ value: [null] }),
      getBlockHeight: async () => 500,
    };
    const pool = { run: async <T>(fn: (c: never) => Promise<T>) => fn(conn as never), tryRun: async <T>(fn: (c: never) => Promise<T>) => fn(conn as never) } as unknown as RpcPool;
    const s = new SolanaSender(pool, () => db, () => new Uint8Array(64), { computeUnitLimit: 200_000, priorityMicroLamports: () => 1, rebroadcastMs: 20 });
    await expect(s.send(tx, { gen: generation(OWNER), owner: OWNER, idempotencyKey: "alt-guarda", guard: () => false })).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
    expect(calls.sent).toBe(0);
    // ni siquiera queda registrado como enviado
    expect(db.prepare("SELECT COUNT(*) AS n FROM tx WHERE idempotency_key = 'alt-guarda'").get()).toEqual({ n: 0 });

    let ok = true;
    void s.send(tx, { gen: generation(OWNER), owner: OWNER, idempotencyKey: "alt-guarda-2", guard: () => ok }).catch(() => {});
    for (let i = 0; i < 100 && calls.sent < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls.sent).toBeGreaterThanOrEqual(2);
    ok = false;
    const at = calls.sent;
    await new Promise((r) => setTimeout(r, 120));
    expect(calls.sent).toBe(at);
    db.close();
  });

  it("mock: con la guarda en falso no se registra el envío", async () => {
    const e = await env();
    const c = e.ctx.chain.get();
    const payer = b58encode(randomBytes(32));
    const tx: PreparedTx = { kind: "transfer", payer, signers: [payer], payload: { instructions: [] } };
    await expect(c.sender.send(tx, { gen: generation(e.ctx.uid), owner: e.ctx.uid, idempotencyKey: "alt-mock", guard: () => false })).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
    expect(c.ledger!.sent.has("alt-mock")).toBe(false);
  });
});

// Restos de los bloques 2 y 3: dos caminos que capturan la generación al autorizar y tenían test solo indirecto.
describe("Desactivar a mitad: reanudar una orden y enviar o quemar tokens", () => {
  const uidOf = async (call: Call) => (await call("GET", "/api/auth/me")).json.user.id as string;

  it("reanudar una orden en pausa: si desactivan y reactivan la cuenta mientras se arma la compra, no sale nada", async () => {
    const { ctx, a, b } = await accounts();
    const m = await market(a);
    const bId = await uidOf(b);
    const holderB = (await post(b, "/wallets", { count: 1, role: "holder" })).created[0] as string;
    await post(b, "/dev/airdrop", { walletIds: [holderB], sol: 1 });
    const ledger = ctx.chain.get().ledger!;
    // el primer intento queda pendiente (RPC caído, nada enviado) y la orden en pausa
    ledger.failures.push("RPC_DOWN");
    const order = buy(m.mint, holderB);
    expect((await b("POST", "/api/trade", order)).status).toBe(200);
    expect((await ctx.trading.waitIdle(order.id, 5000)).status).toBe("PAUSED");

    const g = gate(ctx.chain.get().adapter, "buildBuyTx");
    expect((await b("POST", `/api/trade/${order.id}/resume`, {})).status).toBe(200);
    await g.entered;
    flip(ctx, bId);
    g.release();
    await ctx.trading.waitIdle(order.id, 5000);
    expect(ledger.sent.has(`trade:${order.id}:${holderB}`)).toBe(false);
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE idempotency_key LIKE ? AND status <> 'EXPIRED'").get(`trade:${order.id}:%`)).toEqual({ n: 0 });
  });

  it.each(["send", "burn"] as const)("tokens %s: si desactivan y reactivan la cuenta tras el plan, no sale nada", async (kind) => {
    const { ctx, a, b } = await accounts();
    const m = await market(a);
    const bId = await uidOf(b);
    const [holderB, otherB] = (await post(b, "/wallets", { count: 2, role: "holder" })).created as string[];
    await post(b, "/dev/airdrop", { walletIds: [holderB], sol: 1 });
    await trade(b, buy(m.mint, holderB));
    const to = (await b("GET", "/api/wallets")).json.wallets.find((w: { id: string }) => w.id === otherB).address as string;
    const symbol = (await b("GET", `/api/live/${m.mint}`)).json?.token?.symbol ?? "";
    const body = { id: randomUUID(), mint: m.mint, walletIds: [holderB], pct: 50, ...(kind === "send" ? { to } : { confirmSymbol: symbol || "QUEMAR" }) };
    const adapter = ctx.chain.get().adapter;
    // la segunda construcción es la del envío (la primera es la del plan)
    const g = gate(adapter, kind === "send" ? "buildTokenTransferTx" : "buildBurnTx", (n) => n === 2);
    const p = b("POST", `/api/tokens/${kind}`, body);
    await g.entered;
    flip(ctx, bId);
    g.release();
    const r = await p;
    expect(r.json?.items?.[0]?.status ?? r.json?.code, JSON.stringify(r.json)).not.toBe("OK");
    expect(ctx.chain.get().ledger!.sent.has(`${kind === "send" ? "tsend" : "burn"}:${body.id}:${holderB}`)).toBe(false);
  });
});

// Ronda 2: el preHandler asíncrono deja una microtarea entre su comprobación y el handler; y el PUT de preferencias
// devolvía la vista de admin con la foto del rol de cuando llegó la petición.
describe("B1 (ronda 2) · comprobación pegada al cambio y vista de ajustes con el rol de ahora", () => {
  it.each(["role", "disable", "enable"])("%s: si otro admin le quita el rol justo tras la comprobación del preHandler, no se hace", async (action) => {
    const e = await env();
    await e.asNewUser("bruno");
    const bId = idOf(e, "bruno");
    if (action === "enable") e.ctx.setUserDisabled(bId, true, e.other);
    // lo que corre en la microtarea entre la comprobación del preHandler y el handler: otra petición que le quita el rol
    const auth = e.ctx.auth;
    const orig = auth.assertAdminSession.bind(auth);
    let first = true;
    auth.assertAdminSession = (idHash) => {
      orig(idHash);
      if (first) (first = false), auth.setRole(e.ctx.uid, "user", e.other);
    };
    const r = await e.call("POST", `/api/admin/users/${bId}/${action}`, action === "role" ? { role: "admin" } : {});
    expect(r.status).toBe(403);
    expect(e.ctx.db().prepare("SELECT role, disabled FROM app_user WHERE id = ?").get(bId)).toEqual({ role: "user", disabled: action === "enable" ? 1 : 0 });
  });

  it("PUT de solo preferencias: si le quitan el rol mientras llega el cuerpo, la respuesta no lleva lo global", async () => {
    const e = await env();
    await e.call("PUT", "/api/settings", { rpcPrimaryHttp: "http://127.0.0.1:8899" });
    const body = new PassThrough();
    const p = e.app.inject({ method: "PUT", url: "/api/settings", headers: { host: HOST, origin: ORIGIN, cookie: e.ctx.cookie, "content-type": "application/json" }, payload: body });
    body.write('{"slippageBuyPct":');
    await new Promise((r) => setTimeout(r, 30));
    e.ctx.auth.setRole(e.ctx.uid, "user", e.other);
    body.end("12}");
    const r = await p;
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.slippageBuyPct).toBe(12);
    expect(j).not.toHaveProperty("rpcPrimaryHttp");
    expect(j).not.toHaveProperty("rpcKeySet");
    // y el GET tampoco
    expect((await e.call("GET", "/api/settings")).json).not.toHaveProperty("rpcPrimaryHttp");
  });
});
