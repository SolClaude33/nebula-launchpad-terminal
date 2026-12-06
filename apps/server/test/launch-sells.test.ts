// Ventas programadas del lanzamiento: cada wallet (dev, bundle o snipe) puede vender un % de su saldo a una hora
// fija contada desde que la creación entra en un bloque (el mismo T+0 que las compras). Reglas que se fijan aquí:
// la dev solo si se programa (2026-11-12); siempre después de su compra; pausar o bloquear nunca vende; se pueden cancelar.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app";
import type { PreparedTx, SendResult, TxSender } from "../src/chain/types";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const SOL = 1_000_000_000n;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Sell = { walletId: string; role?: "dev" | "bundle" | "snipe"; afterMs: number | null; mcUsd: number | null; pct: number; status: string; dueAt: number | null; reason: string | null; signature: string | null; lamportsOut: string | null };

describe("Ventas programadas del lanzamiento · mock", () => {
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let ctx: Awaited<ReturnType<typeof buildApp>>["ctx"];
  let dev: { id: string; address: string };
  let holders: { id: string; address: string }[] = [];
  let imageCid = "";
  const call = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, "x-nebula-session": ctx.token, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() };
  };
  const cfg = (over: Record<string, unknown> = {}) => ({
    draftId: `d-${randomUUID()}`,
    name: "Ventas",
    symbol: "SELL",
    description: "",
    imageCid,
    links: { x: "", telegram: "", web: "" },
    devWalletId: dev.id,
    devBuyLamports: (SOL / 5n).toString(),
    mode: "pro",
    holders: [
      { walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 0 },
      { walletId: holders[1].id, lamports: (SOL / 10n).toString(), delayMs: 100 },
    ],
    slippagePct: 15,
    mayhem: false,
    feeMode: "creator",
    feeAck: true,
    ...over,
  });
  const done = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const v = (await call("GET", `/api/launches/${id}`)).json;
      if (!["CREATING", "CREATED", "BUYING"].includes(v.status)) return v;
      await sleep(20);
    }
    throw new Error("El lanzamiento no terminó");
  };
  /** Espera a que ninguna venta siga pendiente o enviada. */
  const settled = async (id: string, ms = 6000) => {
    const t = Date.now();
    for (;;) {
      const v = (await call("GET", `/api/launches/${id}`)).json;
      if ((v.sells as Sell[]).every((s) => !["PENDING", "SENT"].includes(s.status)) || Date.now() - t > ms) return v;
      await sleep(40);
    }
  };
  const tokens = (mint: string, owner: string) => ctx.chain.get().reader.tokenBalance(mint, owner);

  beforeAll(async () => {
    ({ app, ctx } = await buildApp({ profile: "test", dataDir: tmpDir(), token: "t".repeat(64), logToStdout: false, chainMode: "mock" }));
    await call("POST", "/api/vault/setup", { password: PW, ack: true });
    dev = (await call("POST", "/api/wallets", { count: 1, role: "dev", labelPrefix: "Dev" })).json.wallets.find((w: { role: string }) => w.role === "dev");
    holders = (await call("POST", "/api/wallets", { count: 3, role: "holder" })).json.wallets.filter((w: { role: string }) => w.role === "holder");
    await call("POST", "/api/dev/airdrop", { walletIds: [dev.id, ...holders.map((h) => h.id)], sol: 5 });
    imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    expect((await call("POST", "/api/launches/alt", { payerWalletId: dev.id })).status).toBe(200);
  });
  afterAll(async () => {
    await app?.close();
  });

  it("cada wallet vende su porcentaje a su hora, contada desde la creación, y la dev no se toca", async () => {
    const c = cfg({
      sells: [
        { walletId: holders[0].id, afterMs: 1000, pct: 100 },
        { walletId: holders[1].id, afterMs: 1400, pct: 50 },
      ],
    });
    const r = await call("POST", "/api/launches/launch", c);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    let v = await done(c.draftId);
    expect(v.status, JSON.stringify(v)).toBe("DONE");
    // recién lanzado: las dos pendientes, con su hora ya fijada (T+0 = la creación en un bloque)
    expect((v.sells as Sell[]).map((s) => s.status)).toEqual(["PENDING", "PENDING"]);
    expect((v.sells as Sell[]).map((s) => s.dueAt! - v.landedAt)).toEqual([1000, 1400]);
    const before = [await tokens(v.mint, holders[0].address), await tokens(v.mint, holders[1].address), await tokens(v.mint, dev.address)];
    expect(before[0]).toBeGreaterThan(0n);
    expect(before[1]).toBeGreaterThan(0n);
    // antes de su hora no se ha vendido nada
    expect(Date.now()).toBeLessThan(v.landedAt + 1000);
    v = await settled(c.draftId);
    expect((v.sells as Sell[]).map((s) => s.status), JSON.stringify(v.sells)).toEqual(["OK", "OK"]);
    for (const s of v.sells as Sell[]) {
      expect(s.signature).toBeTruthy();
      expect(BigInt(s.lamportsOut ?? "0")).toBeGreaterThan(0n);
    }
    expect(await tokens(v.mint, holders[0].address)).toBe(0n);
    const half = await tokens(v.mint, holders[1].address);
    expect(half).toBeGreaterThan(0n);
    expect(half).toBeLessThan(before[1]);
    expect(Number(half) / Number(before[1])).toBeCloseTo(0.5, 2);
    // la dev conserva todo
    expect(await tokens(v.mint, dev.address)).toBe(before[2]);
    // quedan como órdenes normales, con su origen
    const act = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'trade.sell' ORDER BY at DESC LIMIT 1").get() as { detail: string };
    expect(act.detail).toMatch(/venta programada de \$SELL/);
  });

  it("no sale antes de su hora", async () => {
    const c = cfg({ sells: [{ walletId: holders[0].id, afterMs: 1200, pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    const v = await done(c.draftId);
    const had = await tokens(v.mint, holders[0].address);
    await sleep(Math.max(0, v.landedAt + 900 - Date.now()));
    expect(await tokens(v.mint, holders[0].address)).toBe(had);
    const end = await settled(c.draftId);
    expect(end.sells[0].status).toBe("OK");
    expect(await tokens(v.mint, holders[0].address)).toBe(0n);
  });

  it("la dev vende si se programa: por tiempo, en Pro y en Manual, y solo ella", async () => {
    // Pro: la dev vende el 40 % en T+1.000 ms (compra en T+0 con la creación); las demás no venden
    const c = cfg({ sells: [{ walletId: dev.id, afterMs: 1000, pct: 40 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    let v = await done(c.draftId);
    expect(v.status, JSON.stringify(v)).toBe("DONE");
    expect(v.sells).toHaveLength(1);
    expect(v.sells[0]).toMatchObject({ walletId: dev.id, role: "dev", status: "PENDING", pct: 40 });
    expect(v.sells[0].dueAt - v.landedAt).toBe(1000);
    const before = [await tokens(v.mint, dev.address), await tokens(v.mint, holders[0].address), await tokens(v.mint, holders[1].address)];
    expect(before[0]).toBeGreaterThan(0n);
    v = await settled(c.draftId);
    expect(v.sells[0].status, JSON.stringify(v.sells)).toBe("OK");
    expect(v.sells[0].signature).toBeTruthy();
    const left = await tokens(v.mint, dev.address);
    expect(Number(left) / Number(before[0])).toBeCloseTo(0.6, 2);
    // las demás conservan todo
    expect([await tokens(v.mint, holders[0].address), await tokens(v.mint, holders[1].address)]).toEqual(before.slice(1));

    // Manual: la única wallet es la dev y puede llevar su venta
    const m = cfg({ mode: "manual", holders: [], sells: [{ walletId: dev.id, afterMs: 1000, pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", m)).status).toBe(200);
    let mv = await done(m.draftId);
    expect(mv.status, JSON.stringify(mv)).toBe("DONE");
    expect(mv.buys).toHaveLength(0);
    expect(await tokens(mv.mint, dev.address)).toBeGreaterThan(0n);
    mv = await settled(m.draftId);
    expect(mv.sells[0]).toMatchObject({ role: "dev", status: "OK" });
    expect(await tokens(mv.mint, dev.address)).toBe(0n);
  });

  it("la venta de la dev sigue las mismas reglas: se cancela, y sin dev buy no hay nada que vender", async () => {
    const c = cfg({ sells: [{ walletId: dev.id, afterMs: 1200, pct: 100 }, { walletId: holders[0].id, afterMs: 1300, pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    const v = await done(c.draftId);
    const had = await tokens(v.mint, dev.address);
    const after = (await call("POST", `/api/launches/${c.draftId}/sells/cancel`, { walletId: dev.id })).json;
    expect((after.sells as Sell[]).find((s) => s.walletId === dev.id)).toMatchObject({ status: "CANCELLED" });
    const end = await settled(c.draftId);
    expect((end.sells as Sell[]).find((s) => s.walletId === holders[0].id)).toMatchObject({ status: "OK" });
    expect(await tokens(v.mint, dev.address)).toBe(had);
    // sin dev buy la dev no tiene tokens: se rechaza antes de preparar nada
    const r = await call("POST", "/api/launches/launch", cfg({ devBuyLamports: "0", sells: [{ walletId: dev.id, afterMs: 2000, pct: 100 }] }));
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toMatch(/no tiene nada que vender/);
  });

  it("rechaza una wallet fuera del plan, una venta antes de la compra, dos ventas de la misma wallet y, en Manual, la de otra wallet", async () => {
    const bad = async (over: Record<string, unknown>, re: RegExp) => {
      const r = await call("POST", "/api/launches/launch", cfg(over));
      expect(r.status, JSON.stringify(r.json)).toBe(400);
      expect(JSON.stringify(r.json)).toMatch(re);
    };
    await bad({ sells: [{ walletId: holders[2].id, afterMs: 5000, pct: 100 }] }, /ni está en el bundle ni en el snipe/);
    // la dev compra en T+0: su venta tampoco puede ir antes de T+1.000 ms (lo corta el propio esquema)
    await bad({ sells: [{ walletId: dev.id, afterMs: 900, pct: 100 }] }, /afterMs|1000/);
    await bad({ sells: [{ walletId: dev.id, afterMs: 2000, pct: 50 }, { walletId: dev.id, mcUsd: 50_000, pct: 50 }] }, /una sola venta programada/);
    // holders[1] compra en T+100 ms (espera acumulada): su venta no puede ir antes de T+1.100 ms
    await bad({ sells: [{ walletId: holders[1].id, afterMs: 1050, pct: 100 }] }, /al menos 1\.?000 ms después de la compra/);
    await bad({ sells: [{ walletId: holders[0].id, afterMs: 2000, pct: 50 }, { walletId: holders[0].id, afterMs: 3000, pct: 50 }] }, /una sola venta programada/);
    await bad({ mode: "manual", holders: [], sells: [{ walletId: holders[0].id, afterMs: 2000, pct: 50 }] }, /En Manual solo compra la wallet dev/);
    await bad({ sells: [{ walletId: holders[0].id, afterMs: 500, pct: 100 }] }, /afterMs|1000/);
    // como mucho 5 minutos por tiempo
    await bad({ sells: [{ walletId: holders[0].id, afterMs: 300_001, pct: 100 }] }, /afterMs|300000/);
    // un disparador, no los dos ni ninguno
    await bad({ sells: [{ walletId: holders[0].id, afterMs: 2000, mcUsd: 50_000, pct: 100 }] }, /un disparador/);
    await bad({ sells: [{ walletId: holders[0].id, pct: 100 }] }, /un disparador/);
  });

  it("se pueden cancelar mientras están pendientes: no se vende nada", async () => {
    const c = cfg({ sells: [{ walletId: holders[0].id, afterMs: 1200, pct: 100 }, { walletId: holders[1].id, afterMs: 1300, pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    const v = await done(c.draftId);
    const had = [await tokens(v.mint, holders[0].address), await tokens(v.mint, holders[1].address)];
    // solo la de una wallet
    let after = (await call("POST", `/api/launches/${c.draftId}/sells/cancel`, { walletId: holders[0].id })).json;
    expect((after.sells as Sell[]).map((s) => s.status)).toEqual(["CANCELLED", "PENDING"]);
    // y el resto
    after = (await call("POST", `/api/launches/${c.draftId}/sells/cancel`, {})).json;
    expect((after.sells as Sell[]).map((s) => s.status)).toEqual(["CANCELLED", "CANCELLED"]);
    await sleep(Math.max(0, v.landedAt + 1600 - Date.now()));
    expect([await tokens(v.mint, holders[0].address), await tokens(v.mint, holders[1].address)]).toEqual(had);
    expect((await call("GET", `/api/launches/${c.draftId}`)).json.sells.map((s: Sell) => s.status)).toEqual(["CANCELLED", "CANCELLED"]);
  });

  it("bloquear la bóveda omite las pendientes, y desbloquear no las recupera", async () => {
    const c = cfg({ sells: [{ walletId: holders[0].id, afterMs: 1200, pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    const v = await done(c.draftId);
    const had = await tokens(v.mint, holders[0].address);
    expect((await call("POST", "/api/vault/lock", {})).status).toBe(200);
    expect((await call("POST", "/api/vault/unlock", { password: PW })).status).toBe(200);
    await sleep(Math.max(0, v.landedAt + 1500 - Date.now()));
    const end = (await call("GET", `/api/launches/${c.draftId}`)).json;
    expect(end.sells[0]).toMatchObject({ status: "SKIPPED" });
    expect(end.sells[0].reason).toMatch(/bóveda se bloqueó/);
    expect(await tokens(v.mint, holders[0].address)).toBe(had);
  });

  it("si la compra de una wallet no entra, su venta se omite", async () => {
    const sender = ctx.chain.get().sender;
    const send = sender.send;
    const failing = ctx.db().prepare("SELECT address FROM wallet WHERE id = ?").get(holders[1].id) as { address: string };
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && tx.payer === failing.address && !opts.simulateOnly && opts.idempotencyKey.startsWith("launch:")) return { status: "failed", code: "SLIPPAGE", message: "Slippage excedido." };
      return send.call(sender, tx, opts);
    };
    try {
      const c = cfg({ sells: [{ walletId: holders[0].id, afterMs: 1000, pct: 100 }, { walletId: holders[1].id, afterMs: 1200, pct: 100 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await done(c.draftId);
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK", "FAILED"]);
      const end = await settled(c.draftId);
      expect((end.sells as Sell[]).map((s) => s.status)).toEqual(["OK", "SKIPPED"]);
      expect(end.sells[1].reason).toMatch(/no entró/);
    } finally {
      sender.send = send;
    }
  });

  it("por market cap: la venta espera armada y sale cuando el market cap llega al objetivo", async () => {
    // objetivo real: un 3 % por encima del market cap que deja el propio lanzamiento
    const probe = cfg();
    expect((await call("POST", "/api/launches/launch", probe)).status).toBe(200);
    const pv = await done(probe.draftId);
    const snap = (await call("GET", `/api/live/${pv.mint}`)).json;
    const mcNow = (Number(snap.info.marketCapLamports) / 1e9) * snap.solUsd.usd;
    const c = cfg({ sells: [{ walletId: holders[0].id, mcUsd: Math.round(mcNow * 1.03), pct: 100 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    let v = await done(c.draftId);
    expect(v.status, JSON.stringify(v)).toBe("DONE");
    expect(v.sells[0]).toMatchObject({ status: "PENDING", afterMs: null, dueAt: null, mcUsd: Math.round(mcNow * 1.03) });
    const had = await tokens(v.mint, holders[0].address);
    // pasa el tiempo y no vende: el market cap no ha llegado
    await sleep(600);
    expect(await tokens(v.mint, holders[0].address)).toBe(had);
    expect((await call("GET", `/api/launches/${c.draftId}`)).json.sells[0].status).toBe("PENDING");
    // una compra externa sube el market cap por encima del objetivo → la venta sale sola
    const buyId = randomUUID();
    expect((await call("POST", "/api/trade", { id: buyId, mint: v.mint, side: "buy", walletIds: [holders[2].id], lamportsEach: (SOL * 2n).toString(), slippagePct: 30, mode: "parallel" })).status).toBe(200);
    v = await settled(c.draftId, 8000);
    expect(v.sells[0].status, JSON.stringify(v.sells)).toBe("OK");
    expect(await tokens(v.mint, holders[0].address)).toBe(0n);
  });

  it("por market cap: se puede cancelar mientras espera, y bloquear la bóveda la omite", async () => {
    const c = cfg({ sells: [{ walletId: holders[0].id, mcUsd: 900_000_000, pct: 100 }, { walletId: holders[1].id, mcUsd: 900_000_000, pct: 50 }] });
    expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
    const v = await done(c.draftId);
    expect((v.sells as Sell[]).map((s) => s.status)).toEqual(["PENDING", "PENDING"]);
    const after = (await call("POST", `/api/launches/${c.draftId}/sells/cancel`, { walletId: holders[0].id })).json;
    expect((after.sells as Sell[]).map((s) => s.status)).toEqual(["CANCELLED", "PENDING"]);
    expect((await call("POST", "/api/vault/lock", {})).status).toBe(200);
    expect((await call("POST", "/api/vault/unlock", { password: PW })).status).toBe(200);
    const end = (await call("GET", `/api/launches/${c.draftId}`)).json;
    expect((end.sells as Sell[]).map((s) => s.status)).toEqual(["CANCELLED", "SKIPPED"]);
  });

  it("la wallet que vende necesita saldo también para la fee de esa venta", async () => {
    const poor = (await call("POST", "/api/wallets", { count: 1, labelPrefix: "Justa" })).json.wallets.find((w: { label: string }) => w.label.startsWith("Justa"));
    // justo para la compra (0,1 SOL + fee + cuenta de token), sin margen para otra transacción
    const base = cfg({ holders: [{ walletId: poor.id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
    const probe = await call("POST", "/api/launches/preflight", base);
    const reason = probe.json.preflight.checks.find((x: { ok: boolean }) => !x.ok).reason as string;
    const need = Number(/necesita ([\d.]+)/.exec(reason)![1]);
    await call("POST", "/api/dev/airdrop", { walletIds: [poor.id], sol: need + 0.00001 });
    expect((await call("POST", "/api/launches/preflight", { ...base, draftId: `d-${randomUUID()}` })).json.preflight.ok).toBe(true);
    const withSell = await call("POST", "/api/launches/preflight", { ...base, draftId: `d-${randomUUID()}`, sells: [{ walletId: poor.id, afterMs: 2000, pct: 100 }] });
    expect(withSell.json.preflight.ok).toBe(false);
    expect(withSell.json.preflight.checks.find((x: { ok: boolean }) => !x.ok).reason).toMatch(/Saldo insuficiente/);
  });
});
