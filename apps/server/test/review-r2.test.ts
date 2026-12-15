// Revisión de Codex de los bloques 1 a 3 (ronda 2): un test por escenario. Las carreras se fuerzan con barreras
// sobre las llamadas a la cadena (`gate`), no con esperas: así el test falla siempre que falte el arreglo.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import { Keypair } from "@solana/web3.js";
import { bumpGeneration, generation } from "../src/active";
import { b58encode } from "../src/base58";
import { claimId } from "../src/client-ids";
import { JitoClient } from "../src/chain/jito";
import { SolanaSender } from "../src/chain/sender";
import type { RpcPool } from "../src/chain/rpc";
import type { PreparedTx } from "../src/chain/types";
import { migrate, MIGRATIONS } from "../src/db";
import { pausedList } from "../src/tasks";
import { buildTestApp, HOST, loginCookie, ORIGIN, OWNER, ownerDb, PW, tmpDir } from "./helpers";
import { accounts, buy, config, draft, finished, market, portfolio, post, secret, type Call } from "./isolation-helpers";

type Ctx = Awaited<ReturnType<typeof accounts>>["ctx"];

/** Detiene las llamadas a `obj[key]` que cumplan `when(n)` hasta `release()`. `calls()` cuenta todas. */
function gate<T extends object>(obj: T, key: keyof T, when: (n: number, args: any[]) => boolean = () => true) {
  const orig = obj[key] as unknown as (...a: unknown[]) => Promise<unknown>;
  let n = 0;
  let open!: () => void;
  let hit!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const entered = new Promise<void>((r) => (hit = r));
  (obj as Record<string, unknown>)[key as string] = async (...args: unknown[]) => {
    if (when(++n, args)) {
      hit();
      await opened;
    }
    return orig.apply(obj, args);
  };
  onTestFinished(() => void ((obj as Record<string, unknown>)[key as string] = orig));
  return { entered, release: () => open(), calls: () => n };
}

/** Desactivar y reactivar la cuenta en el mismo instante: solo la generación lo delata. */
const flip = (ctx: Ctx, id: string) => {
  ctx.setUserDisabled(id, true, ctx.uid);
  ctx.setUserDisabled(id, false, ctx.uid);
};
const uidOf = async (call: Call) => (await call("GET", "/api/auth/me")).json.user.id as string;
const until = async (cond: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

/** Dos cuentas (admin y bruno) sobre una app con reloj inyectable (lanzamientos programados). */
async function clocked() {
  const clock = { now: Date.parse("2026-11-06T12:00:00Z") };
  const { app, ctx } = await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock", clock: () => clock.now });
  onTestFinished(async () => {
    ctx.vanity.cancelAll();
    await app.close();
  });
  const as = (cookie: string): Call => async (method, url, body, extra = {}) => {
    const res = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra }, payload: body === undefined ? undefined : JSON.stringify(body) });
    let json: any = undefined;
    try {
      json = res.json();
    } catch {}
    return { status: res.statusCode, json, raw: res.rawPayload, headers: res.headers };
  };
  await ctx.auth.createUser({ username: "bruno", password: PW, role: "user", mustChangePassword: false }, null);
  return { app, ctx, clock, a: as(ctx.cookie), b: as(await loginCookie(app, "bruno", PW)) };
}
const launchRow = (ctx: Ctx, id: string) => ctx.db().prepare("SELECT status, schedule_state FROM launch WHERE id = ?").get(id) as { status: string; schedule_state: string | null } | undefined;
const createTxs = (ctx: Ctx, user: string) => (ctx.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE kind = 'create' AND user_id = ?").get(user) as { n: number }).n;

describe("B1 · prevuelos intercalados", () => {
  it("con el primero detenido en la cadena, el segundo con el mismo id recibe 404 al momento", async () => {
    const { ctx, a, b } = await accounts();
    // un id que aún no es de nadie (sin borrador guardado): lo reserva el primer prevuelo, antes de esperar a la cadena
    const id = randomUUID();
    const cfgA = { ...(await config(a, await portfolio(a, "A"), "Uno")), draftId: id };
    const cfgB = { ...(await config(b, await portfolio(b, "B"), "Dos")), draftId: id };
    const g = gate(ctx.chain.get().adapter, "buildCreateTx", (n) => n === 1);
    const pa = a("POST", "/api/launches/preflight", cfgA);
    await g.entered;
    const rb = await b("POST", "/api/launches/preflight", cfgB);
    g.release();
    expect(rb.status).toBe(404);
    expect((await pa).status).toBe(200);
  });
});

describe("B2 · migración: ids de tareas borradas con órdenes hijas", () => {
  it("reserva el taskId de las órdenes de automatización aunque la tarea ya no exista", () => {
    const db = ownerDb(tmpDir());
    db.exec("DROP INDEX client_id_by_id; DELETE FROM client_id;");
    db.prepare("INSERT INTO trade_order(id, mint, side, status, config, created_at, updated_at, user_id) VALUES('auto-tborrada-1-1', 'm', 'buy', 'COMPLETED', ?, 0, 0, ?)").run(JSON.stringify({ taskId: "tborrada" }), OWNER);
    db.pragma(`user_version = ${MIGRATIONS.findIndex((sql) => sql.includes("CREATE INDEX client_id_by_id"))}`);
    migrate(db);
    expect(db.prepare("SELECT user_id FROM client_id WHERE kind = 'task' AND id = 'tborrada'").get()).toEqual({ user_id: OWNER });
    expect(() => claimId(db, "task", "tborrada", "otra-cuenta")).toThrow();
    db.close();
  });
});

describe("B3 · generación del trabajo autorizado, no la del envío", () => {
  it("orden: desactivar y reactivar mientras arma la compra no deja salir nada", async () => {
    const { ctx, a, b } = await accounts();
    const m = await market(a);
    const bId = await uidOf(b);
    const holderB = (await post(b, "/wallets", { count: 1, role: "holder" })).created[0] as string;
    await post(b, "/dev/airdrop", { walletIds: [holderB], sol: 1 });
    const g = gate(ctx.chain.get().adapter, "buildBuyTx");
    const order = buy(m.mint, holderB);
    expect((await b("POST", "/api/trade", order)).status).toBe(200);
    await g.entered;
    flip(ctx, bId);
    g.release();
    await ctx.trading.waitIdle(order.id, 3000);
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE idempotency_key LIKE ?").get(`trade:${order.id}:%`)).toEqual({ n: 0 });
  });
});

describe("B3 · el alta de una orden tras mirar la cadena", () => {
  it("orden manual: desactivar y reactivar mientras se mira el token da 403 y no crea la orden", async () => {
    const { ctx, a, b } = await accounts();
    const m = await market(a);
    const bId = await uidOf(b);
    const holderB = (await post(b, "/wallets", { count: 1, role: "holder" })).created[0] as string;
    await post(b, "/dev/airdrop", { walletIds: [holderB], sol: 1 });
    const g = gate(ctx.chain.get().adapter, "tokenInfo");
    const order = { ...buy(m.mint, holderB), source: "ticket" };
    const p = b("POST", "/api/trade", order);
    await g.entered;
    flip(ctx, bId);
    g.release();
    const r = await p;
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("ACCOUNT_DISABLED");
    expect(ctx.db().prepare("SELECT 1 FROM trade_order WHERE id = ?").get(order.id)).toBeUndefined();
  });

  it("automatización: si la paran mientras su orden hija mira el token, la hija no se crea", async () => {
    const { ctx, a } = await accounts();
    const m = await market(a);
    // solo la llamada que hace el alta de la orden (no las del mercado ni las del indexer)
    const g = gate(ctx.chain.get().adapter, "tokenInfo", () => /Trading\.create/.test(new Error().stack ?? ""));
    const id = randomUUID();
    const config = { type: "dca", side: "buy", mint: m.mint, walletIds: [m.holder.id], amount: { kind: "fixed", each: "10000000" }, intervalSec: 60, startDelaySec: 0, end: { kind: "amount", totalAmount: "30000000" } };
    expect((await a("POST", "/api/automations", { id, label: "DCA", config, start: true })).status).toBe(200);
    ctx.automations.tick();
    await g.entered;
    const stop = a("POST", `/api/automations/${id}/stop`);
    await new Promise((r) => setTimeout(r, 20));
    g.release();
    await stop;
    await new Promise((r) => setTimeout(r, 100));
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM trade_order WHERE json_extract(config, '$.taskId') = ?").get(id)).toEqual({ n: 0 });
  });
});

describe("B4 · lanzamientos", () => {
  it("«Lanzar»: desactivar y reactivar mientras arma la creación (tras la comprobación) no lanza", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const cfg = await config(b, await portfolio(b, "B"), "Armado");
    // la 1.ª llamada es la de la comprobación; la 2.ª, la del envío real
    const g = gate(ctx.chain.get().adapter, "buildCreateTx", (n) => n === 2);
    const p = b("POST", "/api/launches/launch", cfg);
    await g.entered;
    flip(ctx, bId);
    g.release();
    await p;
    await until(() => launchRow(ctx, cfg.draftId)?.status !== "CREATING", 2000);
    expect(createTxs(ctx, bId)).toBe(0);
  });

  it("programados: si desactivan y reactivan a B mientras se comprueba el de A, el de B no sale", async () => {
    const { ctx, clock, a, b } = await clocked();
    const bId = await uidOf(b);
    const T = clock.now + 60_000;
    const ownerA = await portfolio(a, "A");
    const cfgA = await config(a, ownerA, "ProgA");
    const cfgB = await config(b, await portfolio(b, "B"), "ProgB");
    // A vence antes que B: se dispara primero (por hora) y B espera su turno mientras se comprueba el de A
    expect((await a("POST", "/api/launches/schedule-now", { config: cfgA, at: T })).status).toBe(200);
    expect((await b("POST", "/api/launches/schedule-now", { config: cfgB, at: T + 1000 })).status).toBe(200);
    clock.now = T + 1000;
    // se detiene la comprobación del de A (su creador es la dev de A): B ya está en la lista de vencidos
    const g = gate(ctx.chain.get().adapter, "buildCreateTx", (_n, [args]) => args.creator === ownerA.dev.address);
    const tick = ctx.launches.tickSchedule();
    await g.entered;
    flip(ctx, bId);
    g.release();
    await tick;
    expect(createTxs(ctx, bId)).toBe(0);
    expect(launchRow(ctx, cfgB.draftId)?.status).toBe("PREPARED");
  });

  it("schedule-now: desactivar y reactivar durante la comprobación no deja nada programado", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const cfg = await config(b, await portfolio(b, "B"), "Prog");
    const g = gate(ctx.chain.get().adapter, "buildCreateTx");
    const p = b("POST", "/api/launches/schedule-now", { config: cfg, at: Date.now() + 120_000 });
    await g.entered;
    flip(ctx, bId);
    g.release();
    const r = await p;
    expect(r.status).toBe(403);
    expect(launchRow(ctx, cfg.draftId)?.schedule_state ?? null).toBeNull();
  });

  it("reanudar un programado vencido con otro lanzamiento en curso: 429 y sigue en pausa", async () => {
    const { ctx, clock, a } = await clocked();
    const cfg = await config(a, await portfolio(a, "A"), "Tarde");
    const T = clock.now + 60_000;
    expect((await a("POST", "/api/launches/schedule-now", { config: cfg, at: T })).status).toBe(200);
    clock.now = T + 10 * 60_000; // pasada la gracia: se pausa
    await ctx.launches.tickSchedule();
    expect(launchRow(ctx, cfg.draftId)?.schedule_state).toBe("PAUSED");
    ctx.db().prepare("INSERT INTO launch(id, status, config, mint, created_at, updated_at, user_id) VALUES('otro', 'BUYING', '{}', 'm', 0, 0, ?)").run(ctx.uid);
    const r = await a("POST", `/api/launches/${cfg.draftId}/resume`);
    expect(r.status).toBe(429);
    expect(r.json.code).toBe("LIMIT");
    expect(launchRow(ctx, cfg.draftId)).toMatchObject({ status: "PREPARED", schedule_state: "PAUSED" });
    expect(pausedList(ctx.db(), ctx.uid).some((p) => p.id === cfg.draftId)).toBe(true);
  });
});

describe("I2 · vanity: cancelar o desactivar mientras se mira la cadena", () => {
  it("importar: desactivar y reactivar durante la consulta no liga el mint", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const id = await draft(b, "Mint");
    const g = gate(ctx.chain.get().reader, "accountExists");
    const p = b("POST", `/api/launches/${id}/vanity/import`, { secret: secret() });
    await g.entered;
    flip(ctx, bId);
    g.release();
    expect((await p).status).toBe(409);
    expect(ctx.db().prepare("SELECT 1 FROM kv WHERE key = ?").get(`vanityMint:${bId}:${id}`)).toBeUndefined();
  });

  it("búsqueda: cancelarla mientras se comprueba el mint encontrado no lo liga", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const id = await draft(b, "Vanity");
    const g = gate(ctx.chain.get().reader, "accountExists");
    expect((await b("POST", `/api/launches/${id}/vanity/generate`, { suffix: "2" })).status).toBe(200);
    await g.entered;
    expect((await b("POST", `/api/launches/${id}/vanity/cancel`)).status).toBe(200);
    g.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(ctx.db().prepare("SELECT 1 FROM kv WHERE key = ?").get(`vanityMint:${bId}:${id}`)).toBeUndefined();
    expect((await b("GET", `/api/launches/${id}/vanity`)).json).toMatchObject({ bound: null, job: { status: "CANCELLED" } });
  });
});

describe("I3 · contraseña", () => {
  it("desactivar y reactivar durante el hash: no se cambia ni se abre sesión", async () => {
    const { ctx, b } = await accounts();
    const bId = await uidOf(b);
    const before = (ctx.db().prepare("SELECT pw_hash FROM app_user WHERE id = ?").get(bId) as { pw_hash: string }).pw_hash;
    const p = ctx.auth.changeOwnPassword(bId, PW, "otra contraseña muy larga 123", { ip: "127.0.0.1", userAgent: "test" });
    flip(ctx, bId);
    await expect(p).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect((ctx.db().prepare("SELECT pw_hash FROM app_user WHERE id = ?").get(bId) as { pw_hash: string }).pw_hash).toBe(before);
    expect(ctx.db().prepare("SELECT COUNT(*) AS n FROM app_session WHERE user_id = ?").get(bId)).toEqual({ n: 0 });
  });
});

describe("I4 · cupo de órdenes manuales con las cuatro dentro a la vez", () => {
  it("las cuatro pasan la comprobación previa y esperan en la cadena: solo entran tres", async () => {
    const { ctx, a } = await accounts();
    const m = await market(a);
    const g = gate(ctx.chain.get().adapter, "tokenInfo");
    const orders = [0, 1, 2, 3].map(() => ({ ...buy(m.mint, m.holder.id), source: "ticket" }));
    const ps = orders.map((o) => a("POST", "/api/trade", o));
    await until(() => g.calls() >= 4);
    expect(g.calls()).toBe(4);
    g.release();
    const res = await Promise.all(ps);
    for (const [i, o] of orders.entries()) if (res[i].status === 200) await ctx.trading.waitIdle(o.id, 3000);
    expect(res.filter((r) => r.status === 200).length).toBe(3);
    expect(res.filter((r) => r.status === 429 && r.json.code === "LIMIT").length).toBe(1);
  });
});

describe("I6 · I8 · I9 · M2 y otros", () => {
  it("I6: con el envío de A ya confirmado, la actividad de la wallet de B no lo cuenta y la de A sí", async () => {
    const { a, b } = await accounts();
    const ownerA = await portfolio(a, "A");
    const walletB = (await post(b, "/wallets", { count: 1 })).wallets[0] as { id: string; address: string };
    const plan = await post(a, "/operations/preview", { kind: "transfer", fromId: ownerA.funder.id, to: walletB.address, lamports: "1000000" });
    await post(a, `/operations/${plan.id}/execute`);
    await finished(a, `/operations/${plan.id}`);
    const actB = (await b("GET", `/api/wallets/${walletB.id}/activity`)).json;
    expect(actB).toMatchObject({ transfersInLamports: 0, transfersOutLamports: 0 });
    const actA = (await a("GET", `/api/wallets/${ownerA.funder.id}/activity`)).json;
    expect(actA.transfersOutLamports).toBeGreaterThan(0);
  });

  it("I8: una clave de otra cuenta da 409 sin consultar la cadena", async () => {
    const { ctx, a, b } = await accounts();
    const k = secret();
    expect((await post(a, "/wallets/import", { text: k })).rows[0].status).toBe("imported");
    const id = await draft(b, "Mint");
    const g = gate(ctx.chain.get().reader, "accountExists", () => false);
    const r = await b("POST", `/api/launches/${id}/vanity/import`, { secret: k });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("KEY_IN_USE");
    expect(g.calls()).toBe(0);
  });

  it("I9: A y B piden a la vez una operación de tokens con el mismo id: solo una es dueña", async () => {
    const { a, b } = await accounts();
    const m = await market(a);
    const ownerB = await portfolio(b, "B");
    const id = randomUUID();
    const [ra, rb] = await Promise.all([a("POST", "/api/tokens/burn/preview", { id, mint: m.mint, walletIds: [m.holder.id], pct: 100 }), b("POST", "/api/tokens/burn/preview", { id, mint: m.mint, walletIds: [ownerB.holder.id], pct: 100 })]);
    expect([ra.status, rb.status].sort()).toEqual([200, 404]);
  });

  it("M2: una orden y una tarea no pueden compartir id (ni de la misma cuenta)", async () => {
    const { a } = await accounts();
    const m = await market(a);
    const order = buy(m.mint, m.holder.id);
    expect((await a("POST", "/api/trade", order)).status).toBe(200);
    const body = { id: order.id, label: "Choca", config: { type: "dca", side: "buy", mint: m.mint, walletIds: [m.holder.id], amount: { kind: "fixed", each: "10000000" }, intervalSec: 60, startDelaySec: 600, end: { kind: "amount", totalAmount: "30000000" } } };
    expect((await a("POST", "/api/automations", body)).status).toBe(404);
    const taskId = randomUUID();
    expect((await a("POST", "/api/automations", { ...body, id: taskId })).status).toBe(200);
    expect((await a("POST", "/api/trade", { ...buy(m.mint, m.holder.id), id: taskId })).status).toBe(404);
  });

  it("consultar el vanity de un id libre no lo reserva", async () => {
    const { a, b } = await accounts();
    const id = randomUUID();
    expect((await b("GET", `/api/launches/${id}/vanity`)).status).toBe(200);
    expect((await a("PUT", `/api/drafts/${id}`, { name: "De A" })).status).toBe(200);
  });

  it("automatización rechazada (400) no gasta su id: corregida, se crea con el mismo", async () => {
    const { a } = await accounts();
    const m = await market(a);
    const id = randomUUID();
    const body = (includeDev: boolean) => ({ id, label: "Con dev", config: { type: "dca", side: "buy", mint: m.mint, walletIds: [m.dev.id], includeDev, amount: { kind: "fixed", each: "10000000" }, intervalSec: 60, startDelaySec: 600, end: { kind: "amount", totalAmount: "30000000" } } });
    expect((await a("POST", "/api/automations", body(false))).status).toBe(400);
    expect((await a("POST", "/api/automations", body(true))).status).toBe(200);
  });
});

describe("I7 · diagnóstico del admin", () => {
  it("no lleva nada del prevuelo de otra cuenta (ni su borrador ni su símbolo)", async () => {
    const { a, b } = await accounts();
    const cfg = { ...(await config(b, await portfolio(b, "B"), "Ajeno")), symbol: "ZQXB" };
    expect((await b("POST", "/api/launches/preflight", cfg)).status).toBe(200);
    // el log técnico se escribe a disco de forma asíncrona: se le da tiempo a que lleve la línea del prevuelo
    await new Promise((r) => setTimeout(r, 300));
    const r = await a("GET", "/api/diagnostics");
    expect(r.status).toBe(200);
    const text = r.raw.toString();
    expect(text).not.toContain(cfg.draftId);
    expect(text).not.toContain("ZQXB");
  });
});

describe("Envíos con la cuenta desactivada (sender real)", () => {
  const payer = b58encode(randomBytes(32));
  const tx: PreparedTx = { kind: "buy", payer, signers: [payer], payload: { instructions: [] } };

  it("429 y reintento: si desactivan y reactivan entre intentos, el reintento no sale", async () => {
    const db = ownerDb(tmpDir());
    const calls = { sent: 0 };
    const conn = {
      getLatestBlockhash: async () => ({ blockhash: b58encode(randomBytes(32)), lastValidBlockHeight: 1000 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [], unitsConsumed: 1000 } }),
      sendRawTransaction: async () => {
        calls.sent++;
        throw new Error("429 Too Many Requests");
      },
      confirmTransaction: async () => ({ value: { err: null } }),
      getSignatureStatuses: async () => ({ value: [null] }),
      getBlockHeight: async () => 500,
    };
    const pool = { run: async <T>(fn: (c: never) => Promise<T>) => fn(conn as never) } as unknown as RpcPool;
    const s = new SolanaSender(pool, () => db, () => new Uint8Array(64), { computeUnitLimit: 200_000, priorityMicroLamports: () => 1, rebroadcastMs: 0 });
    const p = s.send(tx, { gen: generation(OWNER), owner: OWNER, idempotencyKey: "reintento-429" });
    await until(() => calls.sent === 1);
    bumpGeneration(OWNER);
    await p.catch(() => {});
    expect(calls.sent).toBe(1);
    db.close();
  });

  it("reenvío periódico: se para al desactivar la cuenta aunque la confirmación siga esperando", async () => {
    const db = ownerDb(tmpDir());
    const calls = { sent: 0 };
    let confirm!: () => void;
    const confirmed = new Promise<void>((r) => (confirm = r));
    const conn = {
      getLatestBlockhash: async () => ({ blockhash: b58encode(randomBytes(32)), lastValidBlockHeight: 1000 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [], unitsConsumed: 1000 } }),
      sendRawTransaction: async () => (calls.sent++, "sig"),
      confirmTransaction: async () => (await confirmed, { value: { err: null } }),
      getSignatureStatuses: async () => ({ value: [null] }),
      getBlockHeight: async () => 500,
    };
    const pool = { run: async <T>(fn: (c: never) => Promise<T>) => fn(conn as never), tryRun: async <T>(fn: (c: never) => Promise<T>) => fn(conn as never) } as unknown as RpcPool;
    const s = new SolanaSender(pool, () => db, () => new Uint8Array(64), { computeUnitLimit: 200_000, priorityMicroLamports: () => 1, rebroadcastMs: 20 });
    const p = s.send(tx, { gen: generation(OWNER), owner: OWNER, idempotencyKey: "reenvio" });
    await until(() => calls.sent >= 2);
    bumpGeneration(OWNER);
    const at = calls.sent;
    await new Promise((r) => setTimeout(r, 120));
    expect(calls.sent).toBe(at);
    confirm();
    await p;
    db.close();
  });

  it("Jito: un envío que no tuvo que esperar turno también mira si la cuenta sigue activa", async () => {
    let fetched = 0;
    const j = new JitoClient("https://mainnet.block-engine.jito.wtf", (async () => (fetched++, new Response("{}"))) as unknown as typeof fetch);
    expect(await j.send(new Uint8Array(10), { wait: true, alive: () => false })).toBe("skipped");
    expect(fetched).toBe(0);
  });

  it("Jito: el bundle no sale si la cuenta ya no está activa", async () => {
    let fetched = 0;
    const j = new JitoClient("https://mainnet.block-engine.jito.wtf", (async () => (fetched++, new Response("{}"))) as unknown as typeof fetch);
    expect(await j.sendBundle([new Uint8Array(10)], () => false)).toMatchObject({ ok: false });
    expect(fetched).toBe(0);
  });
});

void Keypair;
