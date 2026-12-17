// Velocidad del snipe (2026-11-10). Medido en mainnet con $DACITY: el snipe con 500 ms configurados entró 12 slots
// (~2,6 s) después de la creación. Aquí se fija lo que lo arregla en el flujo del lanzamiento:
// - la espera cuenta desde que la creación ENTRA en un bloque, no desde que Nébula ve la confirmación;
// - leer los saldos del bundle no frena el snipe;
// - una compra preparada que falla por precio se rehace una vez con la curva real;
// - snipe anticipado (decisión de Nicol, Ajustes): sale sin esperar a que la creación esté confirmada.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, type TestCtx } from "./helpers";
import { randomUUID } from "node:crypto";
import type { Presigned, PreparedTx, SendResult, TxSender } from "../src/chain/types";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const SOL = 1_000_000_000n;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Snipe rápido · mock", () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>["app"];
  let ctx: TestCtx;
  let dev: { id: string; address: string };
  let holders: { id: string; address: string }[] = [];
  let imageCid = "";
  let sender: TxSender;
  let original: { send: TxSender["send"]; sendBundle: TxSender["sendBundle"]; presign: TxSender["presign"] };
  const call = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() };
  };
  const cfg = (over: Record<string, unknown> = {}) => ({
    draftId: `d-${randomUUID()}`,
    name: "Snipe Rapido",
    symbol: "FAST",
    description: "",
    imageCid,
    links: { x: "", telegram: "", web: "" },
    devWalletId: dev.id,
    devBuyLamports: (SOL / 5n).toString(),
    mode: "pro",
    holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 400 }],
    slippagePct: 15,
    mayhem: false,
    feeMode: "creator",
    ...over,
  });
  const until = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const v = (await call("GET", `/api/launches/${id}`)).json;
      if (!["CREATING", "CREATED", "BUYING"].includes(v.status)) return v;
      await sleep(20);
    }
    throw new Error("El lanzamiento no terminó");
  };
  const restore = () => Object.assign(sender, original);

  beforeAll(async () => {
    ({ app, ctx } = await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock" }));
    dev = (await call("POST", "/api/wallets", { count: 1, role: "dev", labelPrefix: "Dev" })).json.wallets.find((w: { role: string }) => w.role === "dev");
    holders = (await call("POST", "/api/wallets", { count: 2, role: "holder" })).json.wallets.filter((w: { role: string }) => w.role === "holder");
    await call("POST", "/api/dev/airdrop", { walletIds: [dev.id, ...holders.map((h) => h.id)], sol: 2 });
    imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    expect((await call("POST", "/api/launches/alt", { payerWalletId: dev.id })).status).toBe(200);
    sender = ctx.chain.get().sender;
    original = { send: sender.send, sendBundle: sender.sendBundle, presign: sender.presign };
  });
  afterAll(async () => {
    await app?.close();
  });

  it("la espera del snipe cuenta desde que la creación entra en un bloque, no desde que se ve confirmada", async () => {
    // La creación entra en un bloque y Nébula tarda 300 ms más en verla confirmada (lo que pasa en mainnet)
    const LAG = 300;
    let landedAt = 0;
    let buySentAt = 0;
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && !opts.simulateOnly) buySentAt ||= Date.now();
      const res = await original.send.call(sender, tx, opts);
      if (tx.kind !== "create" || opts.simulateOnly || res.status !== "confirmed") return res;
      landedAt = Date.now();
      await sleep(LAG);
      return { ...res, landedAt };
    };
    try {
      const c = cfg();
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      // 400 ms configurados: sale ~400 ms después de entrar en un bloque (antes: 300 + 400)
      const after = buySentAt - landedAt;
      expect(after).toBeGreaterThanOrEqual(395);
      expect(after).toBeLessThan(400 + LAG - 50);
    } finally {
      restore();
    }
  });

  it("con el snipe anticipado apagado, nunca sale antes de la confirmación: con una espera menor que el retraso, sale al confirmarse", async () => {
    const LAG = 300;
    let confirmedAt = 0;
    let buySentAt = 0;
    expect((await call("PUT", "/api/settings", { snipeEarly: false })).status).toBe(200);
    sender = ctx.chain.get().sender;
    original = { send: sender.send, sendBundle: sender.sendBundle, presign: sender.presign };
    // hay compras preparadas y el sender avisa de que entró en un bloque: aun así, espera
    sender.presign = async (_owner, items) => items.map((): Presigned => ({ at: Date.now(), signature: "pre", raw: null }));
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && !opts.simulateOnly) buySentAt ||= Date.now();
      const res = await original.send.call(sender, tx, opts);
      if (tx.kind !== "create" || opts.simulateOnly || res.status !== "confirmed") return res;
      const landedAt = Date.now();
      opts.onLanded?.(landedAt);
      await sleep(LAG);
      confirmedAt = Date.now();
      return { ...res, landedAt };
    };
    try {
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 100 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(buySentAt).toBeGreaterThanOrEqual(confirmedAt);
      expect(buySentAt - confirmedAt).toBeLessThan(150);
    } finally {
      restore();
      await call("PUT", "/api/settings", { snipeEarly: true });
      sender = ctx.chain.get().sender;
      original = { send: sender.send, sendBundle: sender.sendBundle, presign: sender.presign };
    }
  });

  // ── Snipe anticipado (por defecto, a petición de Nicol el 2026-11-10)
  /** La creación entra en un bloque, el sender avisa, y tarda `lag` ms más en estar confirmada. */
  const laggyCreate = (lag: number, t: { landedAt: number; confirmedAt: number; buys: { at: number; presigned: boolean }[] }, buy?: (opts: Parameters<TxSender["send"]>[1]) => SendResult | null) => {
    sender.presign = async (_owner, items) => items.map((): Presigned => ({ at: Date.now(), signature: "pre", raw: null }));
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && !opts.simulateOnly) {
        t.buys.push({ at: Date.now(), presigned: !!opts.presigned });
        const forced = buy?.(opts);
        if (forced) return forced;
      }
      const res = await original.send.call(sender, tx, opts);
      if (tx.kind !== "create" || opts.simulateOnly || res.status !== "confirmed") return res;
      t.landedAt = Date.now();
      opts.onLanded?.(t.landedAt);
      await sleep(lag);
      t.confirmedAt = Date.now();
      return { ...res, landedAt: t.landedAt };
    };
  };

  it("snipe anticipado: las compras salen a su hora desde que la creación entra en un bloque, antes de confirmarse, y no se reenvían", async () => {
    const t = { landedAt: 0, confirmedAt: 0, buys: [] as { at: number; presigned: boolean }[] };
    laggyCreate(400, t);
    try {
      // 100 ms la primera; la segunda, 150 ms después de que salga la primera; la confirmación llega a los 400 ms
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 100 }, { walletId: holders[1].id, lamports: (SOL / 10n).toString(), delayMs: 150 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK", "OK"]);
      // una sola emisión por wallet, las dos preparadas, las dos antes de la confirmación
      expect(t.buys.map((b) => b.presigned)).toEqual([true, true]);
      const [a, b] = t.buys.map((x) => x.at - t.landedAt);
      expect(a).toBeGreaterThanOrEqual(95);
      expect(a).toBeLessThan(200);
      expect(b - a).toBeGreaterThanOrEqual(145);
      expect(t.buys[1].at).toBeLessThan(t.confirmedAt);
      // la vista mide desde que entró en un bloque
      expect(v.buys[0].sentAfterMs).toBeLessThan(200);
      const log = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'launch.snipe' ORDER BY at DESC LIMIT 1").get() as { detail: string };
      expect(log.detail).toMatch(/2 salieron antes de la confirmación/);
    } finally {
      restore();
    }
  });

  it("snipe anticipado: la que aún no había salido al confirmarse la creación sale por el bucle normal, a su hora", async () => {
    const t = { landedAt: 0, confirmedAt: 0, buys: [] as { at: number; presigned: boolean }[] };
    laggyCreate(200, t);
    try {
      // la primera sale anticipada (50 ms); la segunda toca a los 50 + 400 ms, ya con la creación confirmada (200 ms)
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 50 }, { walletId: holders[1].id, lamports: (SOL / 10n).toString(), delayMs: 400 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK", "OK"]);
      expect(t.buys).toHaveLength(2);
      expect(t.buys[0].at).toBeLessThan(t.confirmedAt);
      expect(t.buys[1].at).toBeGreaterThan(t.confirmedAt);
      // la espera de la segunda cuenta desde que SALIÓ la primera, no desde la confirmación
      const gap = t.buys[1].at - t.buys[0].at;
      expect(gap).toBeGreaterThanOrEqual(395);
      expect(gap).toBeLessThan(520);
    } finally {
      restore();
    }
  });

  it("snipe anticipado: si la anticipada falla y la creación se confirma, se rehace una vez con la curva real", async () => {
    const t = { landedAt: 0, confirmedAt: 0, buys: [] as { at: number; presigned: boolean }[] };
    // la anticipada entró en un bloque que se descartó: falla en la cadena
    laggyCreate(250, t, (opts) => (opts.presigned ? { status: "failed", code: "SIMULATION_FAILED", message: "La transacción falló en la cadena.", signature: "sig-early" } : null));
    try {
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK"]);
      expect(t.buys.map((b) => b.presigned)).toEqual([true, false]);
      expect(t.buys[0].at).toBeLessThan(t.confirmedAt);
      expect(t.buys[1].at).toBeGreaterThanOrEqual(t.confirmedAt);
    } finally {
      restore();
    }
  });

  it("snipe anticipado: si la creación no llega a confirmarse, la compra queda como fallida con el motivo real", async () => {
    let buys = 0;
    sender.presign = async (_owner, items) => items.map((): Presigned => ({ at: Date.now(), signature: "pre", raw: null }));
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (opts.simulateOnly) return original.send.call(sender, tx, opts);
      if (tx.kind === "buy") {
        buys++;
        await sleep(30);
        return { status: "failed", code: "SIMULATION_FAILED", message: "La transacción falló en la cadena.", signature: "sig-orphan" };
      }
      // la creación se ve en un bloque que luego se descarta: nunca se confirma y su blockhash caduca
      opts.onLanded?.(Date.now());
      await sleep(200);
      return { status: "failed", code: "BLOCKHASH_EXPIRED", message: "La red no incluyó la transacción y su blockhash caducó dos veces. No se cobró nada." };
    };
    try {
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      let v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("FAILED");
      for (let i = 0; i < 100 && v.buys[0].status === "PENDING"; i++) {
        await sleep(20);
        v = (await call("GET", `/api/launches/${c.draftId}`)).json;
      }
      expect(buys).toBe(1);
      expect(v.buys[0]).toMatchObject({ status: "FAILED", signature: "sig-orphan" });
      expect(v.buys[0].reason).toMatch(/Salió antes de que la creación se confirmara.*falló en la cadena/);
      const log = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'launch.snipe' ORDER BY at DESC LIMIT 1").get() as { detail: string };
      expect(log.detail).toMatch(/1 de 1 compras salieron antes de la confirmación y la creación no se confirmó/);
    } finally {
      restore();
    }
  });

  it("snipe anticipado: con Launch Guard no sale nada antes de la confirmación", async () => {
    const t = { landedAt: 0, confirmedAt: 0, buys: [] as { at: number; presigned: boolean }[] };
    laggyCreate(250, t);
    try {
      const c = cfg({ holders: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString(), delayMs: 0 }], guard: { thresholdLamports: (SOL * 50n).toString(), windowSec: 60, whitelist: [] } });
      const r = await call("POST", "/api/launches/launch", c);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK"]);
      expect(t.buys).toHaveLength(1);
      expect(t.buys[0].at).toBeGreaterThanOrEqual(t.confirmedAt);
    } finally {
      restore();
    }
  });

  it("Pro actualiza dos cotizaciones desfasadas durante la espera, con el mismo tope y un envío por wallet", async () => {
    const adapter = ctx.chain.get().adapter;
    const prepare = adapter.buildLaunchBundleBuys;
    // El pronóstico pedía un 58 % más de tokens de los que ahora compra el mismo monto.
    adapter.buildLaunchBundleBuys = async (params) => (await prepare.call(adapter, params)).map((tx) => {
      const tokens = tx.quote!.amountOut * 158n / 100n;
      return { ...tx, quote: { ...tx.quote!, amountOut: tokens }, payload: { ...(tx.payload as object), tokens } };
    });
    const sends: [string | undefined, bigint | undefined][] = [];
    let batch = 0;
    sender.presign = async (_owner, items) => {
      batch++;
      return items.map(() => ({ at: Date.now(), signature: String(batch), raw: null }));
    };
    sender.send = async (tx, opts) => {
      if (tx.kind === "buy" && !opts.simulateOnly) sends.push([opts.presigned?.signature, tx.quote?.limit]);
      return original.send.call(sender, tx, opts);
    };
    try {
      const c = cfg({ devBuyLamports: "10000000", holders: holders.map((h, i) => ({ walletId: h.id, lamports: String((i + 1) * 20_000_000), delayMs: 350 })) });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK", "OK"]);
      expect(sends).toEqual([["2", 23_000_000n], ["3", 46_000_000n]]);
    } finally {
      adapter.buildLaunchBundleBuys = prepare;
      restore();
    }
  });

  it("un RPC sin respuesta durante la espera no bloquea ni duplica la compra original", async () => {
    const adapter = ctx.chain.get().adapter;
    const build = adapter.buildBuyTx;
    let reads = 0;
    let sent = 0;
    adapter.buildBuyTx = () => { reads++; return new Promise<PreparedTx>(() => {}); };
    sender.presign = async (_owner, items) => items.map(() => ({ at: Date.now(), signature: "pre", raw: null }));
    sender.send = async (tx, opts) => {
      if (tx.kind === "buy" && opts.presigned?.signature === "pre") sent++;
      return original.send.call(sender, tx, opts);
    };
    try {
      const c = cfg({ devBuyLamports: "10000000" });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      expect((await until(c.draftId)).status).toBe("DONE");
      expect([reads, sent]).toEqual([1, 1]);
    } finally {
      adapter.buildBuyTx = build;
      restore();
    }
  });

  it("una compra preparada que falla por precio se rehace una vez con la curva real", async () => {
    const sends: { presigned: boolean }[] = [];
    sender.presign = async (_owner, items) => items.map((): Presigned => ({ at: Date.now(), signature: "pre", raw: null }));
    sender.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && !opts.simulateOnly) {
        sends.push({ presigned: !!opts.presigned });
        // otros compraron antes: el precio previsto se salió de la tolerancia
        if (opts.presigned) return { status: "failed", code: "SLIPPAGE", message: "Slippage excedido: el precio se movió más que la tolerancia configurada." };
      }
      return original.send.call(sender, tx, opts);
    };
    try {
      const c = cfg({ holders: [{ walletId: holders[1].id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
      expect((await call("POST", "/api/launches/launch", c)).status).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(["OK"]);
      // primero la preparada, después una sola más, armada con la curva real
      expect(sends).toEqual([{ presigned: true }, { presigned: false }]);
      const log = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'launch.snipe' ORDER BY at DESC LIMIT 1").get() as { detail: string };
      expect(log.detail).toMatch(/1 se rehicieron con la curva real/);
    } finally {
      restore();
    }
  });

  it("leer los saldos del bundle no frena el snipe", async () => {
    await call("PUT", "/api/settings", { jitoEnabled: true, jitoTipSol: 0.001 });
    const chain = ctx.chain.get();
    const reader = chain.reader;
    const tokenBalance = reader.tokenBalance;
    let buySentAt = 0;
    let bundleAt = 0;
    // la lectura de saldos tarda (en mainnet, ~0,2–0,4 s)
    reader.tokenBalance = async (mint: string, owner: string) => (await sleep(400), tokenBalance.call(reader, mint, owner));
    const s = chain.sender;
    const orig = { send: s.send, sendBundle: s.sendBundle };
    s.sendBundle = async (items, opts) => {
      const r = await orig.sendBundle.call(s, items, opts);
      bundleAt = Date.now();
      return r;
    };
    s.send = async (tx: PreparedTx, opts: Parameters<TxSender["send"]>[1]): Promise<SendResult> => {
      if (tx.kind === "buy" && !opts.simulateOnly) buySentAt ||= Date.now();
      return orig.send.call(s, tx, opts);
    };
    try {
      const c = cfg({ bundle: [{ walletId: holders[0].id, lamports: (SOL / 10n).toString() }], holders: [{ walletId: holders[1].id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
      const r = await call("POST", "/api/launches/launch", c);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const v = await until(c.draftId);
      expect(v.status, JSON.stringify(v)).toBe("DONE");
      // el snipe salió sin esperar los 400 ms de la lectura de saldos…
      expect(buySentAt - bundleAt).toBeLessThan(200);
      // …y la compra del bundle queda igualmente con su saldo antes de cerrar
      const bundleBuy = v.buys.find((b: { role: string }) => b.role === "bundle");
      expect(bundleBuy).toMatchObject({ status: "OK" });
      expect(BigInt(bundleBuy.tokens)).toBeGreaterThan(0n);
    } finally {
      reader.tokenBalance = tokenBalance;
      Object.assign(s, orig);
    }
  });
});
