// Bundle de lanzamiento contra el programa real de Pump.fun (solo Surfpool, NEBULA_CHAIN_TESTS=1).
// Surfpool no tiene Block Engine: aquí se comprueba que las compras que `buildLaunchBundleBuys` arma sin curva
// (antes de que exista) son válidas en cadena justo después de la creación, en el mismo orden que irían en el bundle.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, type TestCtx } from "./helpers";
import { Connection, VersionedTransaction } from "@solana/web3.js";
import { RpcPool } from "../src/chain/rpc";
import { SolanaSender } from "../src/chain/sender";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const SOL = 1_000_000_000n;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const run = process.env.NEBULA_CHAIN_TESTS === "1" ? describe : describe.skip;

run("Bundle de lanzamiento · compras armadas sin curva · surfpool", () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>["app"];
  let ctx: TestCtx;
  let dev: { id: string; address: string };
  let buyers: { id: string; address: string }[] = [];

  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() };
  };

  beforeAll(async () => {
    ({ app, ctx } = await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "rpc" }));
    dev = (await call("POST", "/api/wallets", { count: 1, role: "dev", labelPrefix: "Dev" })).json.wallets.find((w: { role: string }) => w.role === "dev");
    buyers = (await call("POST", "/api/wallets", { count: 3, role: "holder" })).json.wallets.filter((w: { role: string }) => w.role === "holder");
    await call("POST", "/api/dev/airdrop", { walletIds: [dev.id], sol: 3 });
    await call("POST", "/api/dev/airdrop", { walletIds: buyers.map((h) => h.id), sol: 1 });
    const alt = await call("POST", "/api/launches/alt", { payerWalletId: dev.id });
    expect(alt.status, JSON.stringify(alt.json)).toBe(200);
  }, 180_000);
  afterAll(async () => {
    await app?.close();
  });

  it("el máximo de SOL de la dev y del bundle en los bytes del SDK coincide con la cotización", async () => {
    const { adapter } = ctx.chain.get();
    const mint = await ctx.vault.createMintKey(ctx.uid);
    for (const slippagePct of [0.1, 15, 100]) {
      const p = { mint, creator: dev.address, devBuyLamports: SOL / 10n, slippagePct, mayhem: false, holderReward: false };
      const create = await adapter.buildCreateTx({ ...p, name: "Slippage", symbol: "SLIP", uri: "https://example.com/test" });
      const [buy] = await adapter.buildLaunchBundleBuys({ ...p, buys: [{ user: buyers[0].address, lamports: SOL / 20n }] });
      for (const tx of [create, buy]) {
        const { instructions } = tx.payload as { instructions: { data: Buffer }[] };
        const data = instructions[instructions.length - 1].data;
        expect(data.readBigUInt64LE(8)).toBe(tx.quote!.amountOut);
        expect(data.readBigUInt64LE(16)).toBe(tx.quote!.limit);
      }
    }
  });

  for (const n of [1, 3]) {
    it(`creación y luego ${n} compra(s) del bundle, en orden: todas confirman y reciben tokens`, async () => {
      const chain = ctx.chain.get();
      const mint = await ctx.vault.createMintKey(ctx.uid);
      const p = { mint, creator: dev.address, devBuyLamports: SOL / 10n, slippagePct: 15, mayhem: false, holderReward: false };
      // Las compras se arman ANTES de crear, igual que en submitBundle (la curva aún no existe)
      const buys = await chain.adapter.buildLaunchBundleBuys({ ...p, buys: buyers.slice(0, n).map((b) => ({ user: b.address, lamports: SOL / 20n })) });
      expect(buys).toHaveLength(n);
      const create = await chain.adapter.buildCreateTx({ ...p, name: "Bundle Test", symbol: "BNDL", uri: "https://example.com/meta.json" });
      const c = await chain.sender.send(create, { gen: 0, idempotencyKey: `t:bundle:${mint}:create`, owner: ctx.uid });
      expect(c.status, show(c)).toBe("confirmed");
      for (let i = 0; i < n; i++) {
        const r = await chain.sender.send(buys[i], { gen: 0, idempotencyKey: `t:bundle:${mint}:buy:${i}`, owner: ctx.uid });
        expect(r.status, `compra ${i}: ${show(r)}`).toBe("confirmed");
        expect(await chain.reader.tokenBalance(mint, buyers[i].address)).toBeGreaterThan(0n);
      }
    }, 180_000);
  }

  // Snipe preparado: las compras del snipe se arman con la curva prevista y se firman mientras viaja la creación;
  // al confirmarse, salen sin construir ni simular. Aquí contra el programa real (Surfpool), en modo Pro.
  it("lanzamiento Pro: el snipe sale preparado de antemano y todas las compras confirman", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    const draftId = `d-pre-${Date.now()}`;
    const cfg = { draftId, name: "Pre Snipe", symbol: "PRES", description: "", imageCid, links: { x: "", telegram: "", web: "" }, devWalletId: dev.id, devBuyLamports: (SOL / 10n).toString(), mode: "pro", holders: buyers.map((b) => ({ walletId: b.id, lamports: (SOL / 25n).toString(), delayMs: 150 })), bundle: [], slippagePct: 15, mayhem: false, feeMode: "creator" };
    const r = await call("POST", "/api/launches/launch", cfg);
    expect(r.status, show(r.json)).toBe(200);
    let v = r.json;
    for (let i = 0; i < 600 && ["CREATING", "CREATED", "BUYING"].includes(v.status); i++) {
      await new Promise((ok) => setTimeout(ok, 200));
      v = (await call("GET", `/api/launches/${draftId}`)).json;
    }
    expect(v.status, show(v)).toBe("DONE");
    expect(v.buys.map((b: { status: string }) => b.status)).toEqual(buyers.map(() => "OK"));
    const log = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'launch.snipe' ORDER BY at DESC LIMIT 1").get() as { detail: string } | undefined;
    expect(log?.detail).toMatch(new RegExp(`${buyers.length} de ${buyers.length} compras salieron preparadas`));
    // La primera sale a su hora (150 ms) contada desde que la creación entró en un bloque; nunca antes
    const landed = Number((ctx.db().prepare("SELECT value FROM kv WHERE key = ?").get(`launch-landed:${draftId}`) as { value: string } | undefined)?.value ?? 0);
    expect(landed).toBeGreaterThan(0);
    expect(v.buys[0].sentAfterMs, show(v.buys)).toBeGreaterThanOrEqual(140);
  }, 180_000);

  // Snipe anticipado contra el programa real. En Surfpool la confirmación es inmediata, así que aquí se simula el
  // retraso de mainnet: el sender avisa de que la creación está en un bloque y tarda 500 ms más en darla por
  // confirmada. Las compras preparadas (firmas reales, curva prevista) salen en ese hueco y confirman.
  it("snipe anticipado: las compras preparadas salen antes de la confirmación y confirman en cadena", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    const sender = ctx.chain.get().sender;
    const send = sender.send;
    let confirmedAt = 0;
    const buysSentAt: number[] = [];
    sender.send = async (tx, opts) => {
      if (tx.kind === "buy" && !opts.simulateOnly) buysSentAt.push(Date.now());
      if (tx.kind !== "create" || opts.simulateOnly) return send.call(sender, tx, opts);
      const res = await send.call(sender, tx, { ...opts, onLanded: undefined });
      if (res.status !== "confirmed") return res;
      const landedAt = Date.now();
      opts.onLanded?.(landedAt);
      await new Promise((ok) => setTimeout(ok, 500));
      confirmedAt = Date.now();
      return { ...res, landedAt };
    };
    try {
      const draftId = `d-early-${Date.now()}`;
      const cfg = { draftId, name: "Early Snipe", symbol: "ERLY", description: "", imageCid, links: { x: "", telegram: "", web: "" }, devWalletId: dev.id, devBuyLamports: (SOL / 10n).toString(), mode: "pro", holders: buyers.map((b) => ({ walletId: b.id, lamports: (SOL / 25n).toString(), delayMs: 100 })), bundle: [], slippagePct: 15, mayhem: false, feeMode: "creator" };
      const r = await call("POST", "/api/launches/launch", cfg);
      expect(r.status, show(r.json)).toBe(200);
      let v = r.json;
      for (let i = 0; i < 600 && ["CREATING", "CREATED", "BUYING"].includes(v.status); i++) {
        await new Promise((ok) => setTimeout(ok, 200));
        v = (await call("GET", `/api/launches/${draftId}`)).json;
      }
      expect(v.status, show(v)).toBe("DONE");
      expect(v.buys.map((b: { status: string }) => b.status)).toEqual(buyers.map(() => "OK"));
      // una emisión por wallet (nadie reenvía) y las tres antes de que la creación se diera por confirmada
      expect(buysSentAt).toHaveLength(buyers.length);
      expect(Math.max(...buysSentAt)).toBeLessThan(confirmedAt);
      for (const b of buyers) expect(await ctx.chain.get().reader.tokenBalance(v.mint, b.address)).toBeGreaterThan(0n);
      const log = ctx.db().prepare("SELECT detail FROM activity_log WHERE kind = 'launch.snipe' ORDER BY at DESC LIMIT 1").get() as { detail: string };
      expect(log.detail).toMatch(new RegExp(`${buyers.length} salieron antes de la confirmación`));
    } finally {
      sender.send = send;
    }
  }, 180_000);

  // Venta programada contra el programa real: una wallet del snipe vende todo 1,5 s después de la creación.
  it("venta programada: la wallet vende sola a su hora y la dev conserva sus tokens", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    const draftId = `d-sell-${Date.now()}`;
    const cfg = { draftId, name: "Timed Sell", symbol: "TSEL", description: "", imageCid, links: { x: "", telegram: "", web: "" }, devWalletId: dev.id, devBuyLamports: (SOL / 10n).toString(), mode: "pro", holders: [{ walletId: buyers[0].id, lamports: (SOL / 25n).toString(), delayMs: 0 }, { walletId: buyers[1].id, lamports: (SOL / 25n).toString(), delayMs: 100 }], bundle: [], slippagePct: 15, mayhem: false, feeMode: "creator", sells: [{ walletId: buyers[0].id, afterMs: 1500, pct: 100 }] };
    const r = await call("POST", "/api/launches/launch", cfg);
    expect(r.status, show(r.json)).toBe(200);
    let v = r.json;
    for (let i = 0; i < 600 && (["CREATING", "CREATED", "BUYING"].includes(v.status) || (v.sells ?? []).some((x: { status: string }) => ["PENDING", "SENT"].includes(x.status))); i++) {
      await new Promise((ok) => setTimeout(ok, 200));
      v = (await call("GET", `/api/launches/${draftId}`)).json;
    }
    expect(v.status, show(v)).toBe("DONE");
    expect(v.sells.map((x: { status: string }) => x.status), show(v.sells)).toEqual(["OK"]);
    expect(BigInt(v.sells[0].lamportsOut)).toBeGreaterThan(0n);
    const reader = ctx.chain.get().reader;
    expect(await reader.tokenBalance(v.mint, buyers[0].address)).toBe(0n);
    expect(await reader.tokenBalance(v.mint, buyers[1].address)).toBeGreaterThan(0n);
    expect(await reader.tokenBalance(v.mint, dev.address)).toBeGreaterThan(0n);
  }, 180_000);

  // Los MISMOS bytes que firma sender.sendBundle (blockhash común, tabla de direcciones en la creación, propina solo
  // en la última) se ejecutan en orden en Surfpool. Un Block Engine falso los recibe: así se prueba la ruta exacta.
  it("ruta exacta de sendBundle: los bytes del bundle, en orden, confirman en cadena", async () => {
    const chain = ctx.chain.get();
    const conn = new Connection("http://127.0.0.1:8899", "confirmed");
    const landed: string[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json" } });
      if (body.method === "sendBundle") {
        for (const b64 of (body.params[0] as string[])) {
          const raw = Buffer.from(b64, "base64");
          const sim = await conn.simulateTransaction(VersionedTransaction.deserialize(raw), { sigVerify: true });
          if (sim.value.err) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: `tx ${landed.length}: ${JSON.stringify(sim.value.err)} ${(sim.value.logs ?? []).slice(-4).join(" | ")}` } }), { headers: { "content-type": "application/json" } });
          const sig = await conn.sendRawTransaction(raw, { skipPreflight: true });
          await conn.confirmTransaction(sig, "confirmed");
          landed.push(sig);
        }
        return ok("fake-bundle-id");
      }
      return ok({ value: [{ bundle_id: "fake-bundle-id", status: landed.length ? "Landed" : "Invalid", landed_slot: null }] });
    }) as unknown as typeof fetch;
    const pool = new RpcPool([{ http: "http://127.0.0.1:8899" }]);
    const sender = new SolanaSender(pool, ctx.db, (o, a, m) => ctx.vault.signMessage(o, a, m), {
      computeUnitLimit: 400_000,
      priorityMicroLamports: () => 250_000,
      jitoRps: 0,
      bundlePollMs: 300,
      bundleWaitMs: 60_000,
      // aquí se ejecutan los bytes de verdad, en orden; el simulateBundle de Surfpool usa su rent antiguo y no aporta
      simulateBundle: false,
      // 0,001 SOL SOLO por Surfpool: usa el mínimo de rent antiguo (946.560 lamports para 8 B; mainnet hoy 690.880) y
      // las cuentas de propina del fork (~700.000) quedarían por debajo con 0,0001 → InsufficientFundsForRent.
      // No significa que un bundle necesite 0,001 SOL de propina en mainnet.
      jito: () => ({ enabled: true, tipLamports: 1_000_000n, endpoint: "https://fake.block-engine.local", simulated: false }),
      fetch: fake,
    });
    await chain.launchAlt.status();
    const mint = await ctx.vault.createMintKey(ctx.uid);
    const p = { mint, creator: dev.address, devBuyLamports: SOL / 20n, slippagePct: 15, mayhem: false, holderReward: false };
    const create = await chain.adapter.buildCreateTx({ ...p, name: "Bundle Exact", symbol: "BEXA", uri: "https://example.com/meta.json" });
    const buys = await chain.adapter.buildLaunchBundleBuys({ ...p, buys: [{ user: buyers[0].address, lamports: SOL / 50n }] });
    const r = await sender.sendBundle([{ tx: create, idempotencyKey: `t:exact:${mint}:create` }, { tx: buys[0], idempotencyKey: `t:exact:${mint}:buy` }], { gen: 0, owner: ctx.uid, bundleKey: `t:exact:${mint}:bundle` });
    expect(r.status, show(r)).toBe("confirmed");
    expect(landed).toHaveLength(2);
    expect(await chain.reader.tokenBalance(mint, buyers[0].address)).toBeGreaterThan(0n);
    pool.stop?.();
  }, 180_000);
});
