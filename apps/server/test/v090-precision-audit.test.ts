// Pruebas deterministas de precisión, conciliación por firma, estrés multiwallet,
// aislamiento multiusuario, informe persistente y fidelidad de velas Live (Nox v0.9).
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import {
  extractJitoTipLamports,
  extractTokenDeltas,
  reconcileTradeFromTx,
  computePriceComparison,
  classifyErrorCategory,
} from "../src/chain/tx-meta";
import { JITO_TIP_ACCOUNTS } from "../src/chain/jito";
import { MockLedger, MOCK_ATA_RENT } from "../src/chain/mock";
import type { RawTx } from "../src/chain/types";
import { mergeSeconds, candlesOf, mcToValue, type Point } from "../../web/src/lib/live-candles";
import { formatLiveAxisValue } from "../../web/src/lib/live-chart-math";
import { makeApp } from "./helpers";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

describe("v0.9 · Conciliación pura por metadatos de firma (tx-meta)", () => {
  it("extractTokenDeltas soporta v0+ALT, ATA nueva, ATA cerrada, decimales y varias cuentas", () => {
    const altKeys = ["FeePayer", "OwnerA", "OwnerB", "AtaNew", "AtaClosed", "AtaExtra"];
    const deltas = extractTokenDeltas(
      [
        // AtaClosed existía antes y se cierra en esta tx (ausente en post)
        { accountIndex: 4, mint: "Mint9", owner: "OwnerA", uiTokenAmount: { amount: "5000000000", decimals: 9 } },
        // AtaExtra tenía 1000 y recibe 2500 más (usando fallback accountKeyAt)
        { accountIndex: 5, mint: "Mint9", uiTokenAmount: { amount: "1000", decimals: 9 } },
      ],
      [
        // AtaNew recién creada en esta tx (ausente en pre)
        { accountIndex: 3, mint: "Mint9", owner: "OwnerA", uiTokenAmount: { amount: "7500000000", decimals: 9 } },
        { accountIndex: 5, mint: "Mint9", uiTokenAmount: { amount: "3500", decimals: 9 } },
      ],
      (idx) => altKeys[idx],
    );
    // OwnerA: -5_000_000_000 (ATA cerrada) + 7_500_000_000 (ATA nueva) = +2_500_000_000
    expect(deltas["OwnerA"]["Mint9"]).toBe(2_500_000_000n);
    // AtaExtra (sin owner explícito, resuelto por accountKeyAt) = +2500
    expect(deltas["AtaExtra"]["Mint9"]).toBe(2500n);
  });

  it("extractJitoTipLamports devuelve 0n si la transacción falló en cadena y suma propina real si confirmó", () => {
    const tipAcct = JITO_TIP_ACCOUNTS[0];
    expect(extractJitoTipLamports({ Wallet1: -105_000n, [tipAcct]: 100_000n }, null)).toBe(100_000n);
    expect(extractJitoTipLamports({ Wallet1: -5_000n, [tipAcct]: 100_000n }, { InstructionError: [0, { Custom: 6002 }] })).toBe(0n);
  });

  it("reconcileTradeFromTx separa bruto, neto, fee de red, propina Jito verificada y rent en compra/venta y tx fallida", () => {
    const tipAcct = JITO_TIP_ACCOUNTS[1];
    const buyTx: RawTx = {
      signature: "sigBuy1",
      slot: 100,
      blockTime: 1_700_000_000,
      err: null,
      logs: [],
      fee: 25_000n,
      deltas: {
        Wallet1: -(100_000_000n + 25_000n + 50_000n + MOCK_ATA_RENT),
        [tipAcct]: 50_000n,
      },
      tokenDeltas: { Wallet1: { Mint1: 3_500_000_000n } },
      jitoTipLamports: 50_000n,
    };
    const recBuy = reconcileTradeFromTx(buyTx, {
      mint: "Mint1",
      wallet: "Wallet1",
      side: "buy",
      events: [
        {
          kind: "trade",
          index: 0,
          venue: "pumpswap",
          mint: "Mint1",
          side: "buy",
          lamports: 100_000_000n,
          feeLamports: 1_000_000n,
          tokens: 3_500_000_000n,
          user: "Wallet1",
          ts: 1_700_000_000_000,
          marketCapLamports: 35_000_000_000n,
        },
      ],
    });
    expect(recBuy.reconciled).toBe(true);
    expect(recBuy.venue).toBe("pumpswap");
    expect(recBuy.grossIn).toBe(100_000_000n);
    expect(recBuy.grossOut).toBe(3_500_000_000n);
    expect(recBuy.networkFeeLamports).toBe(25_000n);
    expect(recBuy.jitoTipLamports).toBe(50_000n);
    expect(recBuy.jitoTipEstimated).toBe(false);
    expect(recBuy.rentLamports).toBe(MOCK_ATA_RENT);
    expect(recBuy.padFeeLamports).toBe(1_000_000n);

    // Transacción fallida en cadena: solo fee de red, propina Jito = 0n, sin fill inventado
    const failTx: RawTx = {
      signature: "sigFail1",
      slot: 101,
      blockTime: 1_700_000_001,
      err: { InstructionError: [0, { Custom: 6002 }] },
      logs: [],
      fee: 25_000n,
      deltas: { Wallet1: -25_000n },
    };
    const recFail = reconcileTradeFromTx(failTx, {
      mint: "Mint1",
      wallet: "Wallet1",
      side: "buy",
      events: [],
      expectedTipLamports: 100_000n,
    });
    expect(recFail.reconciled).toBe(true);
    expect(recFail.failedOnChain).toBe(true);
    expect(recFail.networkFeeLamports).toBe(25_000n);
    expect(recFail.jitoTipLamports).toBe(0n);
    expect(recFail.grossOut).toBeNull();

    // Evidencia incompleta (ni eventos ni tokenDeltas): marca por conciliar sin inventar nada
    const missingTx: RawTx = { signature: "sigMissing", slot: 102, blockTime: null, err: null, logs: [] };
    const recMissing = reconcileTradeFromTx(missingTx, { mint: "Mint1", wallet: "Wallet1", side: "buy", events: [] });
    expect(recMissing.reconciled).toBe(false);
    expect(recMissing.resultValue).toBeNull();
  });

  it("computePriceComparison y classifyErrorCategory calculan dirección económica y códigos sin inventar causas", () => {
    // Compra: esperaba 1000 tokens por 1 SOL (1_000_000 lam/tok), recibió 1050 tokens -> precio efectivo menor = favorable
    const cmpBuyFav = computePriceComparison({
      side: "buy",
      quote: { amountIn: "1000000000", expectedOut: "1000000000" },
      grossIn: 1_000_000_000n,
      grossOut: 1_050_000_000n,
      tokenDecimals: 6,
    });
    expect(cmpBuyFav.direction).toBe("favorable");
    expect(cmpBuyFav.deviationPct!).toBeLessThan(0);

    // Venta: esperaba 1 SOL por 1000 tokens, cobró 0.9 SOL -> adversa
    const cmpSellAdv = computePriceComparison({
      side: "sell",
      quote: { amountIn: "1000000000", expectedOut: "1000000000" },
      grossIn: 1_000_000_000n,
      grossOut: 900_000_000n,
      tokenDecimals: 6,
    });
    expect(cmpSellAdv.direction).toBe("adverse");
    expect(cmpSellAdv.deviationPct!).toBeCloseTo(-10, 1);

    expect(classifyErrorCategory("SLIPPAGE", 6002, "TooMuchSolRequired")).toBe("slippage_6002");
    expect(classifyErrorCategory("SLIPPAGE", 6003, "TooLittleSolReceived")).toBe("slippage_6003");
    expect(classifyErrorCategory("MIGRATING", null, "")).toBe("migrating");
    expect(classifyErrorCategory("BLOCKHASH_EXPIRED", null, "")).toBe("blockhash_expired");
    expect(classifyErrorCategory("RPC_DOWN", null, "")).toBe("rpc_error");
    expect(classifyErrorCategory("PENDING", null, "")).toBe("pending");
    expect(classifyErrorCategory("UNKNOWN", null, "error genérico")).toBe("other");
  });
});

describe("v0.9 · Estrés multiwallet (15 wallets lanzamiento + 12 wallets simultáneas), conciliación diferida, P&L y aislamiento", () => {
  it("ejecuta lanzamiento Pro con 15 wallets (1 dev + 4 bundle + 10 snipes), estrés de 12 wallets en paralelo, por conciliar, recuperación y aislamiento", async () => {
    const { app, ctx, call, asNewUser, dataDir } = await makeApp();
    try {
      const userA = ctx.uid;
      const bob = await asNewUser("bob");

      // Activar Jito simulado en perfil test para probar bundle + propinas reales
      const putSettings = await call("PUT", "/api/settings", {
        jitoEnabled: true,
        jitoTipLamports: 100_000,
        jitoBundleTipLamports: 250_000,
      });
      expect(putSettings.status).toBe(200);

      // Crear 15 wallets para el lanzamiento: 1 dev + 4 bundle + 10 snipes
      const mkWallets = async (prefix: string, count: number, role: string) => {
        const res = await call("POST", "/api/wallets", { count, labelPrefix: prefix, role });
        expect(res.status).toBe(200);
        return (res.json as { wallets: { id: string; address: string; label: string }[] }).wallets.filter((w) => w.label.startsWith(prefix));
      };
      const [dev] = await mkWallets("Dev", 1, "dev");
      const bundleW = await mkWallets("Bdl", 4, "trading");
      const snipeW = await mkWallets("Snp", 10, "trading");
      const all15 = [dev, ...bundleW, ...snipeW];

      // Fondear las 15 wallets en el mock ledger
      const chain = ctx.chain.get();
      for (const w of all15) await chain.reader.airdrop!(w.address, 3_000_000_000n);

      // Subir imagen de prueba y lanzar en modo Pro con 15 wallets
      const up = await call("POST", "/api/launches/media", {
        fileB64: PNG_1X1.toString("base64"),
        contentType: "image/png",
      });
      expect(up.status).toBe(200);
      const { cid } = up.json as { cid: string };
      const draftId = `stress_${randomUUID().slice(0, 12)}`;

      const launchRes = await call("POST", "/api/launches/launch", {
        draftId,
        name: "Stress Audit",
        symbol: "STRESS",
        description: "Prueba multiwallet de auditoria v0.9",
        imageCid: cid,
        links: { x: "", telegram: "", web: "" },
        devWalletId: dev.id,
        devBuyLamports: "200000000",
        mode: "pro",
        bundle: bundleW.map((w) => ({ walletId: w.id, lamports: "100000000" })),
        holders: snipeW.map((w, i) => ({ walletId: w.id, lamports: "50000000", delayMs: i === 0 ? 0 : 10 })),
        slippagePct: 25,
        mayhem: false,
        feeMode: "creator",
      });
      expect(launchRes.status).toBe(200);
      const launched = await ctx.launches.waitIdle(draftId);
      expect(launched.status).toBe("DONE");
      expect(launched.buys).toHaveLength(14);
      expect(launched.buys.every((b) => b.status === "OK" && b.tokens && BigInt(b.tokens) > 0n)).toBe(true);

      // 1) Comprobar informe del lanzamiento (15 filas: 1 dev + 4 bundle + 10 snipes)
      const repLaunchRes = await call("GET", `/api/launches/${draftId}/report`);
      expect(repLaunchRes.status).toBe(200);
      const repLaunch = repLaunchRes.json as {
        historyIncomplete: boolean;
        totals: { ok: number; failed: number; unreconciled: number; networkFeeLamports: string; jitoTipLamports: string };
        entries: {
          role: string;
          status: string;
          signature: string | null;
          quote: { amountIn: string; expectedOut: string; limit: string; slippagePct: number } | null;
          timings: { prepareMs?: number | null; confirmMs?: number | null } | null;
          fill: { reconciliation: string; grossOut: string | null; netSolDelta: string | null; networkFeeLamports: string | null; expectedLamportsPerToken: number | null; effectiveLamportsPerToken: number | null };
        }[];
      };
      expect(repLaunch.historyIncomplete).toBe(false);
      expect(repLaunch.entries).toHaveLength(15);
      expect(repLaunch.totals.ok).toBe(15);
      expect(repLaunch.totals.failed).toBe(0);
      expect(repLaunch.totals.unreconciled).toBe(0);
      expect(BigInt(repLaunch.totals.networkFeeLamports)).toBeGreaterThan(0n);
      expect(BigInt(repLaunch.totals.jitoTipLamports)).toBeGreaterThan(0n);
      for (const e of repLaunch.entries) {
        expect(e.signature).toBeTruthy();
        expect(e.quote).not.toBeNull();
        expect(e.timings?.confirmMs).toBeGreaterThanOrEqual(0);
        expect(e.fill.reconciliation).toBe("reconciled");
        expect(BigInt(e.fill.grossOut ?? "0")).toBeGreaterThan(0n);
        expect(BigInt(e.fill.netSolDelta ?? "0")).toBeLessThan(0n);
        expect(e.fill.expectedLamportsPerToken).toBeGreaterThan(0);
        expect(e.fill.effectiveLamportsPerToken).toBeGreaterThan(0);
      }

      // 2) Estrés concurrente de 12 wallets comprando en paralelo + transferencia simultánea en la misma wallet
      //    Verifica que el resultado por firma NO se contamina con movimientos simultáneos en la wallet.
      const twelve = [...bundleW, ...snipeW.slice(0, 8)];
      const extraAirdrop = 777_000_000n;
      const buyOrderId = randomUUID();
      const buyOrder = await ctx.trading.create(userA, {
        id: buyOrderId,
        mint: launched.mint,
        side: "buy",
        walletIds: twelve.map((w) => w.id),
        lamportsEach: "40000000",
        slippagePct: 20,
        mode: "parallel",
        source: "ticket",
      });
      await chain.reader.airdrop!(twelve[0].address, extraAirdrop);
      const buyDone = await ctx.trading.waitIdle(buyOrder.id, 30_000, userA);
      expect(buyDone.status).toBe("COMPLETED");
      expect(buyDone.items).toHaveLength(12);
      expect(buyDone.items.every((it) => it.status === "OK" && it.result && BigInt(it.result) > 0n)).toBe(true);

      // Venta concurrente de las 12 wallets con airdrop simultáneo: el resultado de la venta NO suma el airdrop
      const sellOrderId = randomUUID();
      const sellOrder = await ctx.trading.create(userA, {
        id: sellOrderId,
        mint: launched.mint,
        side: "sell",
        walletIds: twelve.map((w) => w.id),
        pct: 50,
        slippagePct: 20,
        mode: "parallel",
        source: "instant",
      });
      await chain.reader.airdrop!(twelve[0].address, extraAirdrop);
      const sellDone = await ctx.trading.waitIdle(sellOrder.id, 30_000, userA);
      expect(sellDone.status).toBe("COMPLETED");
      const sellItem0Result = BigInt(sellDone.items[0].result ?? "0");
      expect(sellItem0Result).toBeLessThan(500_000_000n);

      // 3) Evidencia ausente ("por conciliar") y recuperación sin reenvío
      const origTxReader = chain.reader.transactions;
      chain.reader.transactions = async () => [];
      const pendRecOrderId = randomUUID();
      await ctx.trading.create(userA, {
        id: pendRecOrderId,
        mint: launched.mint,
        side: "buy",
        walletIds: [snipeW[9].id],
        lamportsEach: "30000000",
        slippagePct: 20,
        mode: "parallel",
        source: "ticket",
      });
      const unrecView = await ctx.trading.waitIdle(pendRecOrderId, 30_000, userA);
      expect(unrecView.items[0].status).toBe("OK");
      expect(unrecView.items[0].result).toBeNull();
      const repPendingRes = await call("GET", `/api/trade/${pendRecOrderId}/report`);
      expect(repPendingRes.json.entries[0].fill.reconciliation).toBe("pending");

      // Restaurar RPC y pedir informe: se concilia por firma sin reenviar nada
      chain.reader.transactions = origTxReader;
      const repRecoveredRes = await call("GET", `/api/trade/${pendRecOrderId}/report`);
      const repRecovered = repRecoveredRes.json;
      expect(repRecovered.entries[0].fill.reconciliation).toBe("reconciled");
      expect(BigInt(repRecovered.entries[0].fill.grossOut)).toBeGreaterThan(0n);
      const afterView = ctx.trading.view(userA, pendRecOrderId);
      expect(afterView.items[0].result).toBe(repRecovered.entries[0].fill.grossOut);

      // 4) Pausa ante RPC_DOWN y reanudación sin doble envío
      const mockLedger = (chain as unknown as { ledger: MockLedger }).ledger;
      mockLedger.failures.push("RPC_DOWN");
      const pauseOrderId = randomUUID();
      await ctx.trading.create(userA, {
        id: pauseOrderId,
        mint: launched.mint,
        side: "buy",
        walletIds: [snipeW[8].id, snipeW[9].id],
        lamportsEach: "25000000",
        slippagePct: 20,
        mode: "staggered",
        source: "ticket",
      });
      const pausedOrder = await ctx.trading.waitIdle(pauseOrderId, 30_000, userA);
      expect(pausedOrder.status).toBe("PAUSED");
      const txCountBeforeResume = mockLedger.txs.length;
      const resumed = await ctx.trading.resume(userA, pauseOrderId);
      const resumedDone = await ctx.trading.waitIdle(resumed.id, 30_000, userA);
      expect(resumedDone.status).toBe("COMPLETED");
      expect(mockLedger.txs.length - txCountBeforeResume).toBe(2);

      // 5) P&L contabiliza fee de transacción fallida en cadena y 0 de propina Jito fallida
      const failSig = "mockFailedOnChain1";
      mockLedger.record(failSig, dev.address, {
        fee: 35_000n,
        pre: new Map([[dev.address, mockLedger.balance(dev.address) + 35_000n]]),
        err: { InstructionError: [0, { Custom: 6002 }] },
      });
      const now = Date.now();
      ctx.db()
        .prepare("INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 35000, 100000, ?, ?, ?, ?, ?)")
        .run(`test-failed-onchain:${failSig}`, failSig, dev.address, launched.mint, now, now, userA);
      await ctx.pnl.indexOwn();
      const failedRow = ctx.db()
        .prepare("SELECT chain_fee, tip_lamports, indexed_at FROM tx WHERE idempotency_key = ? AND user_id = ?")
        .get(`test-failed-onchain:${failSig}`, userA) as { chain_fee: number; tip_lamports: number; indexed_at: number | null };
      expect(failedRow.indexed_at).not.toBeNull();
      expect(failedRow.chain_fee).toBe(35_000);
      expect(failedRow.tip_lamports).toBe(0);

      // 6) Control de acceso exclusivo de admin + propiedad estricta + ausencia en rutas ordinarias
      // 6a) Sin sesión -> 401
      for (const url of [`/api/launches/${draftId}/report`, `/api/trade/${buyOrderId}/report`, `/api/live/${launched.mint}/report`]) {
        const unauth = await app.inject({ method: "GET", url, headers: { host: "127.0.0.1:4318" } });
        expect(unauth.statusCode).toBe(401);
      }

      // 6b) Usuario normal (bob) recibe 403 incluso para sus PROPIAS órdenes y el mint donde operó,
      //     mientras su operativa ordinaria y conciliación interna funcionan intactas y sin filtrar métricas de auditoría
      const bobWalletsRes = await bob.call("POST", "/api/wallets", { count: 1, labelPrefix: "BobW", role: "trading" });
      expect(bobWalletsRes.status).toBe(200);
      const bobW = (bobWalletsRes.json as { wallets: { id: string; address: string }[] }).wallets[0];
      await chain.reader.airdrop!(bobW.address, 2_000_000_000n);
      const bobOrderId = randomUUID();
      const bobOrderCreate = await bob.call("POST", "/api/trade", {
        id: bobOrderId,
        mint: launched.mint,
        side: "buy",
        walletIds: [bobW.id],
        lamportsEach: "30000000",
        slippagePct: 20,
        mode: "parallel",
        source: "ticket",
      });
      expect(bobOrderCreate.status).toBe(200);
      await ctx.trading.waitIdle(bobOrderId, 30_000);
      const bobOrdView = await bob.call("GET", `/api/trade/${bobOrderId}`);
      expect(bobOrdView.status).toBe(200);
      expect(bobOrdView.json.items[0].status).toBe("OK");
      expect(BigInt(bobOrdView.json.items[0].result)).toBeGreaterThan(0n); // conciliación interna exacta
      // Ruta ordinaria no filtra diagnósticos ni métricas de latencia/auditoría
      expect(bobOrdView.json.items[0].diagnostic).toBeNull();
      expect(JSON.stringify(bobOrdView.json)).not.toContain("prepareMs");
      expect(JSON.stringify(bobOrdView.json)).not.toContain("confirmMs");
      expect(JSON.stringify(bobOrdView.json)).not.toContain("reconciliation");

      // Acceso directo de bob a API de informes (propios y ajenos) -> 403
      expect((await bob.call("GET", `/api/launches/${draftId}/report`)).status).toBe(403);
      expect((await bob.call("GET", `/api/trade/${buyOrderId}/report`)).status).toBe(403);
      expect((await bob.call("GET", `/api/trade/${bobOrderId}/report`)).status).toBe(403);
      expect((await bob.call("GET", `/api/live/${launched.mint}/report`)).status).toBe(403);

      // 6c) Segundo admin: propiedad estricta (404 para IDs de A, vacío en mint de A) y revalidación tras degradar rol en medio de la petición
      const admin2User = await ctx.auth.createUser({ username: "admin2", password: "correct horse battery staple", role: "admin", mustChangePassword: false }, userA);
      const admin2Login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "127.0.0.1:4318", origin: "http://127.0.0.1:4317", "content-type": "application/json" },
        payload: JSON.stringify({ username: "admin2", password: "correct horse battery staple" }),
      });
      const admin2Cookie = String(admin2Login.headers["set-cookie"] ?? "").split(";")[0];
      const callAdmin2 = async (url: string) => {
        const r = await app.inject({ method: "GET", url, headers: { host: "127.0.0.1:4318", origin: "http://127.0.0.1:4317", cookie: admin2Cookie } });
        return { status: r.statusCode, json: r.json() };
      };
      expect((await callAdmin2(`/api/launches/${draftId}/report`)).status).toBe(404);
      expect((await callAdmin2(`/api/trade/${buyOrderId}/report`)).status).toBe(404);
      const admin2MintRep = await callAdmin2(`/api/live/${launched.mint}/report`);
      expect(admin2MintRep.status).toBe(200);
      expect(admin2MintRep.json.launches).toEqual([]);
      expect(admin2MintRep.json.orders).toEqual([]);

      // Revocación de rol en mitad de una lectura asíncrona de informe -> 403 sin devolver datos
      const origGetMint = ctx.reports.getMintReport.bind(ctx.reports);
      ctx.reports.getMintReport = async (u, m) => {
        ctx.auth.setRole(admin2User.id, "user", userA);
        return origGetMint(u, m);
      };
      const midRevoked = await callAdmin2(`/api/live/${launched.mint}/report`);
      expect(midRevoked.status).toBe(403);
      ctx.reports.getMintReport = origGetMint;
      // Y una nueva petición tras perder rol también es 403
      expect((await callAdmin2(`/api/live/${launched.mint}/report`)).status).toBe(403);

      // 7) Historial anterior incompleto: sin registro en kv, reporta historyIncomplete: true sin inventar cotización
      ctx.db().prepare("DELETE FROM kv WHERE key = ?").run(`exec-report:${userA}:order:${buyOrderId}`);
      const legacyRepRes = await call("GET", `/api/trade/${buyOrderId}/report`);
      const legacyRep = legacyRepRes.json;
      expect(legacyRep.historyIncomplete).toBe(true);
      expect(legacyRep.entries[0].quote).toBeNull();
      expect(legacyRep.entries[0].fill.reconciliation).toBe("reconciled");
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 45_000);
});

describe("v0.9 · Fidelidad de velas Live (deduplicación seq, tardíos, marcos, MCap/Precio y eje Y sin $0 bajo cero)", () => {
  it("deduplica por seq en mergeSeconds, preserva orden (ts,slot,seq) con tardíos y varias operaciones por segundo", () => {
    const t0 = 1_700_000_000_000;
    const batch1: Point[] = [
      [t0 + 100, 10, 1, 30_000_000_000, 100_000_000],
      [t0 + 500, 10, 2, 32_000_000_000, 200_000_000],
      [t0 + 5_000, 15, 3, 35_000_000_000, 150_000_000],
    ];
    const s1 = mergeSeconds([], batch1);
    expect(s1).toHaveLength(2);
    expect(s1[0].volume).toBe(300_000_000);

    // Reenviar los mismos puntos (duplicados) + un trade tardío en t0 con slot anterior (slot 9, seq 4)
    const batch2: Point[] = [
      [t0 + 100, 10, 1, 30_000_000_000, 100_000_000], // duplicado seq 1 -> ignorado
      [t0 + 500, 10, 2, 32_000_000_000, 200_000_000], // duplicado seq 2 -> ignorado
      [t0 + 100, 9, 4, 28_000_000_000, 50_000_000],   // tardío con slot menor -> abre más bajo
    ];
    const s2 = mergeSeconds(s1, batch2);
    expect(s2).toHaveLength(2);
    // Volumen exacto: 300M + 50M = 350M (nunca 650M)
    expect(s2[0].volume).toBe(350_000_000);
    // El tardío (slot 9) pasa a ser `first` y `low`, mientras `last` sigue siendo seq 2 (slot 10)
    expect(s2[0].first[2]).toBe(4);
    expect(s2[0].last[2]).toBe(2);
    expect(s2[0].low).toBe(28_000_000_000);
    expect(s2[0].high).toBe(32_000_000_000);

    // Reenviar otra vez exactamente los mismos seq: devuelve la MISMA referencia (sin repintar)
    const s3 = mergeSeconds(s2, batch2);
    expect(s3).toBe(s2);

    // Agregación en marcos 1s, 5s, 15s, 1m y cambio MCap/Precio
    const c1s = candlesOf(s2, 1, (mc) => mcToValue(mc, { metric: "mc", solUsd: 150, supplyTokens: 1e9 }));
    const c15s = candlesOf(s2, 15, (mc) => mcToValue(mc, { metric: "price", solUsd: 150, supplyTokens: 1e9 }));
    expect(c1s).toHaveLength(2);
    expect(c1s[0].vol).toBeCloseTo(0.35, 9);
    expect(c15s).toHaveLength(1);
    expect(c15s[0].vol).toBeCloseTo(0.5, 9);
    expect(c15s[0].open).toBeCloseTo((28 * 150) / 1e9, 12);
    expect(c15s[0].close).toBeCloseTo((35 * 150) / 1e9, 12);
    // Sin supply válido nunca muestra MCap como Precio
    expect(Number.isNaN(mcToValue(30_000_000_000, { metric: "price", solUsd: 150, supplyTokens: 0 }))).toBe(true);
  });

  it("formatLiveAxisValue suprime etiquetas negativas y $0 repetidos debajo de cero sin alterar precios positivos", () => {
    expect(formatLiveAxisValue(0, { metric: "mc", usd: true, span: 2000 })).toBe("");
    expect(formatLiveAxisValue(-500, { metric: "mc", usd: true, span: 2000 })).toBe("");
    expect(formatLiveAxisValue(-1e-6, { metric: "price", usd: true, span: 3e-7 })).toBe("");
    expect(formatLiveAxisValue(1e-12, { metric: "mc", usd: true, span: 4000 })).toBe("");
    expect(formatLiveAxisValue(0, { metric: "mc", usd: false, span: 20 })).toBe("");
    // Valores positivos reales siguen formateándose con la precisión normalizada
    expect(formatLiveAxisValue(4500, { metric: "mc", usd: true, span: 1200 })).toBe("$4,5K");
    expect(formatLiveAxisValue(0.00000176, { metric: "price", usd: true, span: 3.2e-7 })).toBe("$0,0₅176");
  });
});
