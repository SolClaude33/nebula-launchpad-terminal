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
import { createAdminReportGuard } from "../../web/src/lib/admin-report-guard";
import { makeApp, buildTestApp, loginCookie, HOST, ORIGIN, tmpDir } from "./helpers";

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

describe("v0.9 · Regresiones Ronda 1 Codex (recuperación, evidencia parcial, costes de reintento, tiempos y guarda UI)", () => {
  it("Hallazgo 2 · tx-meta no marca conciliada una venta parcial ni devuelve bruto como neto ni atribuye residuos ajenos al rent", () => {
    // 2a) Venta solo con tokenDeltas negativos (sin deltas de SOL ni evento): pending, resultValue null, grossIn conservado
    const onlyTokensTx: RawTx = {
      signature: "sigSellOnlyTok",
      slot: 200,
      blockTime: 1_700_000_200,
      err: null,
      logs: [],
      tokenDeltas: { Wallet1: { Mint1: -5_000_000n } },
    };
    const rOnlyTok = reconcileTradeFromTx(onlyTokensTx, { mint: "Mint1", wallet: "Wallet1", side: "sell", events: [] });
    expect(rOnlyTok.reconciled).toBe(false);
    expect(rOnlyTok.resultValue).toBeNull();
    expect(rOnlyTok.grossIn).toBe(5_000_000n);
    expect(rOnlyTok.grossOut).toBeNull();
    expect(rOnlyTok.netSolDelta).toBeNull();

    // 2b) Venta solo con evento de 100_000 lamports pero SIN tx.deltas: NUNCA devolver 100_000 como neto
    const onlyEventTx: RawTx = {
      signature: "sigSellOnlyEvt",
      slot: 201,
      blockTime: 1_700_000_201,
      err: null,
      logs: [],
    };
    const rOnlyEvt = reconcileTradeFromTx(onlyEventTx, {
      mint: "Mint1",
      wallet: "Wallet1",
      side: "sell",
      events: [
        {
          kind: "trade",
          index: 0,
          venue: "curve",
          mint: "Mint1",
          side: "sell",
          lamports: 100_000n,
          feeLamports: 1_000n,
          tokens: 5_000_000n,
          user: "Wallet1",
          ts: 1_700_000_201_000,
          marketCapLamports: 30_000_000_000n,
        },
      ],
    });
    expect(rOnlyEvt.reconciled).toBe(false);
    expect(rOnlyEvt.grossIn).toBe(5_000_000n);
    expect(rOnlyEvt.grossOut).toBe(100_000n);
    expect(rOnlyEvt.netSolDelta).toBeNull();
    expect(rOnlyEvt.resultValue).toBeNull();

    // 2c) Compra con SOL gastado pero sin tokens recibidos: NO conciliada, resultValue null
    const buyMissingTokTx: RawTx = {
      signature: "sigBuyNoTok",
      slot: 202,
      blockTime: 1_700_000_202,
      err: null,
      logs: [],
      fee: 5_000n,
      deltas: { Wallet1: -100_005_000n },
    };
    const rBuyNoTok = reconcileTradeFromTx(buyMissingTokTx, { mint: "Mint1", wallet: "Wallet1", side: "buy", events: [] });
    expect(rBuyNoTok.reconciled).toBe(false);
    expect(rBuyNoTok.resultValue).toBeNull();
    expect(rBuyNoTok.netSolDelta).toBe(-100_005_000n);

    // 2d) Residuo plausible de ATA rent se etiqueta como estimado (`rentEstimated: true`);
    //     residuo atípico (+0,5 SOL transferencia simultánea) va a `otherSolLamports`, NO a `rentLamports`.
    const plausibleRentTx: RawTx = {
      signature: "sigBuyRent",
      slot: 203,
      blockTime: 1_700_000_203,
      err: null,
      logs: [],
      fee: 5_000n,
      deltas: { Wallet1: -(100_000_000n + 5_000n + MOCK_ATA_RENT) },
      tokenDeltas: { Wallet1: { Mint1: 2_000_000n } },
    };
    const rRent = reconcileTradeFromTx(plausibleRentTx, {
      mint: "Mint1",
      wallet: "Wallet1",
      side: "buy",
      events: [
        {
          kind: "trade",
          index: 0,
          venue: "curve",
          mint: "Mint1",
          side: "buy",
          lamports: 100_000_000n,
          feeLamports: 1_000_000n,
          tokens: 2_000_000n,
          user: "Wallet1",
          ts: 1_700_000_203_000,
          marketCapLamports: 30_000_000_000n,
        },
      ],
    });
    expect(rRent.reconciled).toBe(true);
    expect(rRent.rentLamports).toBe(MOCK_ATA_RENT);
    expect(rRent.rentEstimated).toBe(true);
    expect(rRent.otherSolLamports).toBe(0n);

    const largeResidualTx: RawTx = {
      signature: "sigBuyOther",
      slot: 204,
      blockTime: 1_700_000_204,
      err: null,
      logs: [],
      fee: 5_000n,
      // Wallet paga 0,1 SOL de compra + 5000 fee pero recibe 0,5 SOL en otra instrucción de la misma tx
      deltas: { Wallet1: 500_000_000n - 100_000_000n - 5_000n },
      tokenDeltas: { Wallet1: { Mint1: 2_000_000n } },
    };
    const rOther = reconcileTradeFromTx(largeResidualTx, {
      mint: "Mint1",
      wallet: "Wallet1",
      side: "buy",
      events: [
        {
          kind: "trade",
          index: 0,
          venue: "curve",
          mint: "Mint1",
          side: "buy",
          lamports: 100_000_000n,
          feeLamports: 1_000_000n,
          tokens: 2_000_000n,
          user: "Wallet1",
          ts: 1_700_000_204_000,
          marketCapLamports: 30_000_000_000n,
        },
      ],
    });
    expect(rOther.reconciled).toBe(true);
    expect(rOther.rentLamports).toBeNull();
    expect(rOther.rentEstimated).toBe(false);
    expect(rOther.otherSolLamports).toBe(-500_000_000n);
  });

  it("Hallazgo 1 · getLaunchReport concilia ventas programadas aunque estén fuera de las últimas 20 órdenes, sin inanición en >20 firmas y con recuperación para usuario normal", async () => {
    const { app, ctx, call, asNewUser, dataDir } = await makeApp();
    try {
      const userA = ctx.uid;
      const bob = await asNewUser("bob_r1");
      const chain = ctx.chain.get();
      const db = ctx.db();

      const wRes = await call("POST", "/api/wallets", { count: 2, labelPrefix: "Rec", role: "trading" });
      expect(wRes.status).toBe(200);
      const [devW, buyW] = (wRes.json as { wallets: { id: string; address: string }[] }).wallets;
      const mint = "MintRecoveryTest111111111111111111111111111";
      const launchId = "launch_rec_sell";
      const sellOrderId = "ord_sched_sell_T";
      const sellSig = "sigSchedSellT";
      const now = Date.now();

      // Insertar lanzamiento con venta programada OK cuya firma `sellSig` no está en caché kv
      db.prepare(
        "INSERT INTO launch(id, user_id, mint, status, config, create_sig, created_at, updated_at) VALUES(?, ?, ?, 'DONE', ?, 'sigCreate1', ?, ?)",
      ).run(
        launchId,
        userA,
        mint,
        JSON.stringify({ name: "Rec", symbol: "REC", mode: "pro", devWalletId: devW.id, devBuyLamports: "100000000", slippagePct: 20 }),
        now - 60_000,
        now - 60_000,
      );
      db.prepare(
        "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
      ).run(sellOrderId, userA, mint, JSON.stringify({ mode: "parallel", source: "launch", slippagePct: 20 }), now - 50_000, now - 50_000);
      db.prepare(
        "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, ?, '5000000', 'OK', ?, NULL)",
      ).run(sellOrderId, buyW.id, sellSig);
      db.prepare(
        "INSERT INTO launch_sell(launch_id, wallet_id, after_ms, pct, status, order_id, updated_at) VALUES(?, ?, 5000, 100, 'OK', ?, ?)",
      ).run(launchId, buyW.id, sellOrderId, now - 50_000);

      // Crear 25 órdenes más recientes en el mismo mint (de las cuales las 21 primeras son irresolubles)
      // para demostrar: (a) la venta programada queda fuera de las últimas 20 órdenes, y (b) >20 firmas no sufren inanición
      const validTailSigs = new Set<string>();
      for (let i = 0; i < 25; i++) {
        const oid = `ord_extra_${i}`;
        const sig = `sigExtra_${i}`;
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(oid, userA, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), now - 40_000 + i * 100, now - 40_000 + i * 100);
        db.prepare(
          "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, ?, '1000000', 'OK', ?, NULL)",
        ).run(oid, buyW.id, sig);
        if (i >= 21) validTailSigs.add(sig);
      }

      // Simular RPC que devuelve metadata para `sellSig` (95_000 lamports netos) y las firmas #21..24, pero NO para #0..20
      const requestedSigs: string[] = [];
      const origTxs = chain.reader.transactions;
      const origParse = chain.adapter.parseEvents;
      chain.reader.transactions = async (sigs: string[]) => {
        requestedSigs.push(...sigs);
        const out: RawTx[] = [];
        for (const s of sigs) {
          if (s === sellSig) {
            out.push({
              signature: sellSig,
              slot: 500,
              blockTime: Math.floor(now / 1000),
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [buyW.address]: 95_000n },
              tokenDeltas: { [buyW.address]: { [mint]: -5_000_000n } },
            });
          } else if (validTailSigs.has(s)) {
            out.push({
              signature: s,
              slot: 501,
              blockTime: Math.floor(now / 1000),
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [buyW.address]: 45_000n },
              tokenDeltas: { [buyW.address]: { [mint]: -1_000_000n } },
            });
          }
        }
        return out;
      };
      chain.adapter.parseEvents = (tx: RawTx) => {
        if (tx.signature === sellSig) {
          return [
            {
              kind: "trade",
              index: 0,
              venue: "curve",
              mint,
              side: "sell",
              lamports: 100_000n,
              feeLamports: 1_000n,
              tokens: 5_000_000n,
              user: buyW.address,
              ts: now,
              marketCapLamports: 30_000_000_000n,
            },
          ];
        }
        if (validTailSigs.has(tx.signature)) {
          return [
            {
              kind: "trade",
              index: 0,
              venue: "curve",
              mint,
              side: "sell",
              lamports: 50_000n,
              feeLamports: 500n,
              tokens: 1_000_000n,
              user: buyW.address,
              ts: now,
              marketCapLamports: 30_000_000_000n,
            },
          ];
        }
        return [];
      };

      try {
        // 1a) getLaunchReport concilia la venta programada `sellSig` EN LA PRIMERA CONSULTA (sin necesitar getOrderReport)
        const rep = await ctx.reports.getLaunchReport(userA, launchId);
        const sellEntry = rep.entries.find((e) => e.role === "sell");
        expect(sellEntry).toBeDefined();
        expect(sellEntry!.fill.reconciliation).toBe("reconciled");
        expect(sellEntry!.fill.resultValue).toBe("95000");
        expect(requestedSigs).toContain(sellSig);
        // Comprueba también que totales parciales están marcados porque dev no tiene tx en este mock
        expect(rep.totals.isPartial).toBe(true);

        // 1b) >20 firmas con las primeras 21 irresolubles: las últimas 4 (#21..24) NO sufren inanición en reconcilePendingDb
        const resolvedCount = await ctx.reports.reconcilePendingDb(50, { ignoreBackoff: true });
        expect(resolvedCount).toBe(4);
        const tailRow = db.prepare("SELECT result FROM trade_order_item WHERE order_id = 'ord_extra_24'").get() as { result: string | null };
        expect(tailRow.result).toBe("45000");

        // 1c) Guardas por firma y estado: respuesta tardía vacía NO degrada conciliada ni pisa firma activa
        await (
          ctx.reports as unknown as {
            reconcileSingleOrderItem: (p: {
              userId: string;
              orderId: string;
              mint: string;
              ord: number;
              walletId: string;
              walletAddress: string;
              side: "sell" | "buy";
              signature: string;
            }) => Promise<void>;
          }
        ).reconcileSingleOrderItem({
          userId: userA,
          orderId: sellOrderId,
          mint,
          ord: 0,
          walletId: buyW.id,
          walletAddress: buyW.address,
          side: "sell",
          signature: "sigDifferentOld",
        });
        const afterGuard = await ctx.reports.getOrderReport(userA, sellOrderId);
        expect(afterGuard.entries[0].fill.reconciliation).toBe("reconciled");
        expect(afterGuard.entries[0].fill.resultValue).toBe("95000");
        expect(afterGuard.entries[0].signature).toBe(sellSig);

        // 1d) Usuario normal (bob) recupera `trade_order_item.result` vía recuperación interna SIN pedir /report y SIN reenviar
        const bobRow = db.prepare("SELECT id FROM app_user WHERE username = 'bob_r1'").get() as { id: string };
        const bobWRes = await bob.call("POST", "/api/wallets", { count: 1, labelPrefix: "BobRec", role: "trading" });
        const bobW = (bobWRes.json as { wallets: { id: string; address: string }[] }).wallets[0];
        const bobOid = "ord_bob_delayed";
        const bobSig = "sigBobDelayed1";
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(bobOid, bobRow.id, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), now + 500, now + 500);
        db.prepare(
          "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, ?, '2000000', 'OK', ?, NULL)",
        ).run(bobOid, bobW.id, bobSig);

        // Bob NO puede acceder a /report (403)
        expect((await bob.call("GET", `/api/trade/${bobOid}/report`)).status).toBe(403);

        // Ahora el RPC entrega la metadata de bobSig; reconcilePendingDb recupera su resultado en segundo plano
        const prevTxFn = chain.reader.transactions;
        chain.reader.transactions = async (sigs: string[]) => {
          const base = await prevTxFn(sigs);
          if (sigs.includes(bobSig)) {
            base.push({
              signature: bobSig,
              slot: 505,
              blockTime: Math.floor(now / 1000),
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [bobW.address]: 88_000n },
              tokenDeltas: { [bobW.address]: { [mint]: -2_000_000n } },
            });
          }
          return base;
        };
        const prevParseFn = chain.adapter.parseEvents;
        chain.adapter.parseEvents = (tx: RawTx) => {
          if (tx.signature === bobSig) {
            return [
              {
                kind: "trade",
                index: 0,
                venue: "curve",
                mint,
                side: "sell",
                lamports: 93_000n,
                feeLamports: 900n,
                tokens: 2_000_000n,
                user: bobW.address,
                ts: now,
                marketCapLamports: 30_000_000_000n,
              },
            ];
          }
          return prevParseFn(tx);
        };

        const recBob = await ctx.reports.reconcilePendingDb(50, { ignoreBackoff: true });
        expect(recBob).toBeGreaterThanOrEqual(1);
        const bobOrd = await bob.call("GET", `/api/trade/${bobOid}`);
        expect(bobOrd.status).toBe(200);
        expect(bobOrd.json.items[0].result).toBe("88000");
      } finally {
        chain.reader.transactions = origTxs;
        chain.adapter.parseEvents = origParse;
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("Hallazgo 3 · Archiva intentos fallidos en cadena en la misma wallet sin duplicar P&L y evita inanición en pnl.doIndex con FAILED no aterrizados", async () => {
    const { app, ctx, call, dataDir } = await makeApp();
    try {
      const userA = ctx.uid;
      const chain = ctx.chain.get();
      const db = ctx.db();
      const mockLedger = (chain as unknown as { ledger: MockLedger }).ledger;

      const wRes = await call("POST", "/api/wallets", { count: 1, labelPrefix: "Retry", role: "trading" });
      const [w] = (wRes.json as { wallets: { id: string; address: string }[] }).wallets;
      await chain.reader.airdrop!(w.address, 2_000_000_000n);

      const mint = "MintRetryAudit11111111111111111111111111111";
      const idemKey = `launch:l_retry:buy:${w.id}`;
      const failedSig = "sigPriorFailedOnChain1";
      const okSig = "sigRetrySucceeded2";
      const now = Date.now();

      // 3a) Simular intento 1 fallido en cadena en `tx` con `idempotency_key` + `chain_fee` ya indexada
      mockLedger.record(failedSig, w.address, {
        fee: 22_000n,
        pre: new Map([[w.address, mockLedger.balance(w.address) + 22_000n]]),
        err: { InstructionError: [0, { Custom: 6002 }] },
      });
      db.prepare(
        "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, chain_fee, own_delta, indexed_at, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 22000, 100000, 22000, -22000, ?, ?, ?, ?, ?, ?)",
      ).run(idemKey, failedSig, now - 5_000, w.address, mint, now - 10_000, now - 5_000, userA);

      // Crear un mint válido en bóveda y en el mock ledger para poder enviar una compra real en el reintento
      const createdMint = await ctx.vault.createMintKey(userA);
      const createPrep = await chain.adapter.buildCreateTx({
        name: "RetryTok",
        symbol: "RTY",
        uri: "https://example.com/rty.json",
        creator: w.address,
        mint: createdMint,
        devBuyLamports: 100_000_000n,
        slippagePct: 20,
        mayhem: false,
      });
      const res = await chain.sender.send(createPrep, {
        idempotencyKey: idemKey,
        owner: userA,
        gen: 0,
        tipLamports: 50_000n,
      });
      expect(res.status).toBe("confirmed");
      expect(res.timings?.sendMs).toBeGreaterThanOrEqual(0);
      expect(res.timings?.confirmMs).toBeGreaterThanOrEqual(0);

      // Comprobar que el intento fallido se archivó bajo `:attempt:` y la fila activa se limpió antes de indexar
      const archived = db
        .prepare("SELECT idempotency_key, signature, status, chain_fee, tip_lamports FROM tx WHERE idempotency_key LIKE ? AND user_id = ?")
        .get(`${idemKey}:attempt:%`, userA) as { idempotency_key: string; signature: string; status: string; chain_fee: number; tip_lamports: number } | undefined;
      expect(archived).toBeDefined();
      expect(archived!.signature).toBe(failedSig);
      expect(archived!.status).toBe("FAILED");
      expect(archived!.chain_fee).toBe(22_000);

      // Indexar: la fila activa recibe su propia fee confirmada y el intento archivado conserva su fee fallida (sin duplicar ni sumar tip fallido)
      await ctx.pnl.indexOwn();
      const activeRow = db
        .prepare("SELECT signature, status, chain_fee, tip_lamports, indexed_at FROM tx WHERE idempotency_key = ? AND user_id = ?")
        .get(idemKey, userA) as { signature: string; status: string; chain_fee: number; tip_lamports: number; indexed_at: number | null };
      expect(activeRow.status).toBe("CONFIRMED");
      expect(activeRow.signature).not.toBe(failedSig);
      expect(activeRow.indexed_at).not.toBeNull();
      expect(activeRow.chain_fee).toBeGreaterThan(0);

      // 3b) Informe del lanzamiento suma la fee del intento previo fallido y 0 de propina fallida
      const lId = "launch_retry_cost";
      db.prepare(
        "INSERT INTO launch(id, user_id, mint, status, config, create_sig, created_at, updated_at) VALUES(?, ?, ?, 'DONE', ?, ?, ?, ?)",
      ).run(
        lId,
        userA,
        mint,
        JSON.stringify({ name: "Retry", symbol: "RTY", mode: "pro", devWalletId: w.id, devBuyLamports: "0", slippagePct: 20 }),
        okSig,
        now,
        now,
      );
      const preOk = new Map(mockLedger.sol);
      preOk.set(w.address, mockLedger.balance(w.address) + 10_000n);
      mockLedger.record(okSig, w.address, {
        fee: 10_000n,
        pre: preOk,
      });
      ctx.reports.recordLaunchItem(userA, lId, mint, "dev", {
        role: "dev",
        walletId: w.id,
        side: "buy",
        signature: okSig,
        retries: 2,
        priorAttempts: [
          {
            signature: failedSig,
            code: "SLIPPAGE",
            programCode: 6002,
            errorCategory: "slippage_6002",
            reason: "Slippage excedido",
            at: now - 5_000,
          },
          {
            signature: "sigUnlandedPriorAttempt",
            code: "BLOCKHASH_EXPIRED",
            programCode: null,
            errorCategory: "blockhash_expired",
            reason: "Blockhash caducado",
            at: now - 4_000,
          },
        ],
      });
      const rep = await ctx.reports.getLaunchReport(userA, lId);
      expect(rep.entries[0].priorAttempts).toHaveLength(2);
      expect(rep.entries[0].priorAttempts[0].fill?.reconciliation).toBe("reconciled");
      expect(rep.entries[0].priorAttempts[0].fill?.networkFeeLamports).toBe("22000");
      expect(rep.entries[0].priorAttempts[0].fill?.jitoTipLamports).toBe("0");
      // El segundo intento no aterrizado no tiene respuesta en RPC -> permanece por conciliar sin inventar fee
      expect(rep.entries[0].priorAttempts[1].fill?.reconciliation ?? "pending").toBe("pending");
      // Total de fees = 10_000 (confirmada) + 22_000 (intento previo fallido en cadena) = 32_000
      expect(rep.totals.networkFeeLamports).toBe("32000");
      expect(rep.totals.jitoTipLamports).toBe("0");

      // Llega resultado tardío para el intento previo `sigUnlandedPriorAttempt`: se concilia sin pisar `okSig`
      mockLedger.record("sigUnlandedPriorAttempt", w.address, {
        fee: 11_000n,
        pre: new Map([[w.address, mockLedger.balance(w.address) + 11_000n]]),
        err: { InstructionError: [0, { Custom: 6002 }] },
      });
      const repLate = await ctx.reports.getLaunchReport(userA, lId);
      expect(repLate.entries[0].signature).toBe(okSig);
      expect(repLate.entries[0].priorAttempts[1].fill?.reconciliation).toBe("reconciled");
      expect(repLate.entries[0].priorAttempts[1].fill?.networkFeeLamports).toBe("11000");
      expect(repLate.totals.networkFeeLamports).toBe("43000");
      expect(repLate.totals.jitoTipLamports).toBe("0");

      // 3c) pnl.doIndex NO sufre inanición con FAILED antiguos sin metadatos en RPC y NUNCA inventa chain_fee = 0
      const oldTs = now - 300_000;
      for (let i = 0; i < 30; i++) {
        db.prepare(
          "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 15000, 50000, ?, ?, ?, ?, ?)",
        ).run(`unlanded_fail_${i}`, `sigNeverLanded_${i}`, w.address, mint, oldTs, oldTs, userA);
      }
      const freshConfSig = "sigFreshConfirmedAfterFails";
      mockLedger.record(freshConfSig, w.address, {
        fee: 8_000n,
        pre: new Map([[w.address, mockLedger.balance(w.address) + 8_000n]]),
      });
      db.prepare(
        "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'CONFIRMED', 8000, 0, ?, ?, ?, ?, ?)",
      ).run("fresh_conf_1", freshConfSig, w.address, mint, now, now, userA);

      await ctx.pnl.indexOwn();
      const freshRow = db
        .prepare("SELECT chain_fee, indexed_at FROM tx WHERE idempotency_key = 'fresh_conf_1' AND user_id = ?")
        .get(userA) as { chain_fee: number | null; indexed_at: number | null };
      expect(freshRow.indexed_at).not.toBeNull();
      expect(freshRow.chain_fee).toBe(8_000);

      // Los FAILED sin respuesta del RPC permanecen desconocidos (NULL), sin inventar 0 ni bloquear nuevos CONFIRMED
      const unknownFail = db
        .prepare("SELECT chain_fee, indexed_at FROM tx WHERE idempotency_key = 'unlanded_fail_0' AND user_id = ?")
        .get(userA) as { chain_fee: number | null; indexed_at: number | null };
      expect(unknownFail.indexed_at).toBeNull();
      expect(unknownFail.chain_fee).toBeNull();
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("Hallazgo 4 · Tiempos reales (sin confirmMs en fallidas/pending) y resiliencia si falla el registro del informe", async () => {
    const { app, ctx, call, dataDir } = await makeApp();
    try {
      const userA = ctx.uid;
      const chain = ctx.chain.get();
      const mockLedger = (chain as unknown as { ledger: MockLedger }).ledger;

      const devRes = await call("POST", "/api/wallets", { count: 1, labelPrefix: "TmDev", role: "dev" });
      const trRes = await call("POST", "/api/wallets", { count: 1, labelPrefix: "TmTr", role: "trading" });
      const [w1] = (devRes.json as { wallets: { id: string; address: string }[] }).wallets;
      const [w2] = (trRes.json as { wallets: { id: string; address: string }[] }).wallets;
      await chain.reader.airdrop!(w1.address, 2_000_000_000n);
      await chain.reader.airdrop!(w2.address, 2_000_000_000n);

      const up = await call("POST", "/api/launches/media", { fileB64: PNG_1X1.toString("base64"), contentType: "image/png" });
      const { cid } = up.json as { cid: string };
      const draftId = `timing_${randomUUID().slice(0, 10)}`;
      const lRes = await call("POST", "/api/launches/launch", {
        draftId,
        name: "TimeTest",
        symbol: "TMT",
        description: "Test de tiempos",
        imageCid: cid,
        links: { x: "", telegram: "", web: "" },
        devWalletId: w1.id,
        devBuyLamports: "100000000",
        mode: "manual",
        bundle: [],
        holders: [],
        slippagePct: 20,
        mayhem: false,
        feeMode: "creator",
      });
      expect(lRes.status).toBe(200);
      const launched = await ctx.launches.waitIdle(draftId);

      // 4a) Orden confirmada -> mide prepareMs, sendMs y confirmMs reales
      const okOid = randomUUID();
      await ctx.trading.create(userA, {
        id: okOid,
        mint: launched.mint,
        side: "buy",
        walletIds: [w1.id],
        lamportsEach: "30000000",
        slippagePct: 20,
        mode: "parallel",
        source: "ticket",
      });
      const okDone = await ctx.trading.waitIdle(okOid, 15_000, userA);
      expect(okDone.items[0].status).toBe("OK");
      const okRep = await ctx.reports.getOrderReport(userA, okOid);
      expect(okRep.entries[0].timings?.prepareMs).toBeGreaterThanOrEqual(0);
      expect(okRep.entries[0].timings?.sendMs).toBeGreaterThanOrEqual(0);
      expect(okRep.entries[0].timings?.confirmMs).toBeGreaterThanOrEqual(0);

      // 4b) Orden que falla con SLIPPAGE y orden que queda PENDING por RPC_DOWN -> NUNCA fabrican confirmMs
      mockLedger.failures.push("SLIPPAGE");
      const failOid = randomUUID();
      await ctx.trading.create(userA, {
        id: failOid,
        mint: launched.mint,
        side: "buy",
        walletIds: [w1.id],
        lamportsEach: "30000000",
        slippagePct: 10,
        mode: "parallel",
        source: "ticket",
      });
      const failDone = await ctx.trading.waitIdle(failOid, 15_000, userA);
      expect(failDone.items[0].status).toBe("FAILED");
      const failRep = await ctx.reports.getOrderReport(userA, failOid);
      expect(failRep.entries[0].timings?.prepareMs).toBeGreaterThanOrEqual(0);
      expect(failRep.entries[0].timings?.confirmMs ?? null).toBeNull();

      mockLedger.failures.push("RPC_DOWN");
      const pendOid = randomUUID();
      await ctx.trading.create(userA, {
        id: pendOid,
        mint: launched.mint,
        side: "buy",
        walletIds: [w2.id],
        lamportsEach: "30000000",
        slippagePct: 20,
        mode: "parallel",
        source: "ticket",
      });
      const pendDone = await ctx.trading.waitIdle(pendOid, 15_000, userA);
      expect(pendDone.status).toBe("PAUSED");
      const pendRep = await ctx.reports.getOrderReport(userA, pendOid);
      expect(pendRep.entries[0].timings?.confirmMs ?? null).toBeNull();

      // 4c) Si `reports.recordOrderItem` lanza un error, las transacciones confirmadas siguen OK y no pausan las demás wallets
      const origRec = ctx.reports.recordOrderItem.bind(ctx.reports);
      ctx.reports.recordOrderItem = () => {
        throw new Error("fallo simulado de escritura de informe");
      };
      try {
        const resOid = randomUUID();
        await ctx.trading.create(userA, {
          id: resOid,
          mint: launched.mint,
          side: "buy",
          walletIds: [w1.id, w2.id],
          lamportsEach: "30000000",
          slippagePct: 20,
          mode: "parallel",
          source: "ticket",
        });
        const resDone = await ctx.trading.waitIdle(resOid, 15_000, userA);
        expect(resDone.status).toBe("COMPLETED");
        expect(resDone.items.every((it) => it.status === "OK")).toBe(true);
      } finally {
        ctx.reports.recordOrderItem = origRec;
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("Hallazgo 5 · createAdminReportGuard aborta refrescos manuales en vuelo y descarta respuestas tras revocación o cambio de cuenta/recurso", () => {
    const guard = createAdminReportGuard();
    const keyAdminMintA = "1:admin1:mint:MintA";
    guard.setContext(keyAdminMintA);

    // Carga inicial seguida de refresco manual: el refresco aborta la carga inicial
    const tInit = guard.begin(keyAdminMintA);
    const tRefresh = guard.begin(keyAdminMintA);
    expect(tInit.signal.aborted).toBe(true);
    expect(guard.isCurrent(tInit, "admin1", "admin1")).toBe(false);
    expect(tRefresh.signal.aborted).toBe(false);
    expect(guard.isCurrent(tRefresh, "admin1", "admin1")).toBe(true);

    // Revocación de rol en mitad del refresco manual (incluso antes de setContext)
    expect(guard.isCurrent(tRefresh, null, "admin1")).toBe(false);
    // Cambio de cuenta (admin2) en mitad del refresco manual
    expect(guard.isCurrent(tRefresh, "admin2", "admin1")).toBe(false);

    // Cambio de contexto por pérdida de rol o cambio de mint: aborta señal y descarta respuesta tardía
    guard.setContext("0:admin1:mint:MintA");
    expect(tRefresh.signal.aborted).toBe(true);
    expect(guard.isCurrent(tRefresh, "admin1", "admin1")).toBe(false);

    // Cambio de mint con el mismo admin
    guard.setContext("1:admin1:mint:MintB");
    const tMintB = guard.begin("1:admin1:mint:MintB");
    guard.setContext("1:admin1:mint:MintC");
    expect(tMintB.signal.aborted).toBe(true);
    expect(guard.isCurrent(tMintB, "admin1", "admin1")).toBe(false);
  });
});

describe("v0.9 · Regresiones Ronda 2 Codex (Pnl.doIndex sin falsos ceros, convergencia informe/P&L y paginación justa sin inanición)", () => {
  it("R2-1 · Pnl.doIndex no cierra en 0 un FAILED ausente temporalmente, expone estado parcial básico, recupera tras demora/reinicio y converge con informe", async () => {
    const dataDir = tmpDir();
    let fakeNow = 150_000;
    const { app, ctx } = await buildTestApp({
      profile: "test",
      dataDir,
      logToStdout: false,
      chainMode: "mock",
      clock: () => fakeNow,
    });
    try {
      const userA = ctx.uid;
      const db = ctx.db();
      const chain = ctx.chain.get();
      const wRes = await app.inject({
        method: "POST",
        url: "/api/wallets",
        headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, "content-type": "application/json" },
        payload: JSON.stringify({ count: 1, labelPrefix: "PnlR2", role: "trading" }),
      });
      const [w] = (wRes.json() as { wallets: { id: string; address: string }[] }).wallets;
      const mint = "MintPnlR2Test111111111111111111111111111111";

      // Caso reproducido por Codex: old FAILED (updated_at = 2, fee real 22_000) archivado + new CONFIRMED (fee 10_000, tip 500)
      const sigOld = "sigOldFailed22k";
      const sigNew = "sigNewConfirmed10k";
      const sigOldViaReport = "sigOldViaReport17k";
      db.prepare(
        "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 22000, 99999, ?, ?, 2, 2, ?)",
      ).run("trade:o1:w1:attempt:sigOldFailed22k", sigOld, w.address, mint, userA);
      db.prepare(
        "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'CONFIRMED', 10000, 500, ?, ?, 100000, 100000, ?)",
      ).run("trade:o1:w1", sigNew, w.address, mint, userA);

      let allowOld = false;
      let allowOldReport = false;
      const askedSigs: string[][] = [];
      const origTxs = chain.reader.transactions;
      chain.reader.transactions = async (sigs: string[]) => {
        askedSigs.push([...sigs]);
        const out: RawTx[] = [];
        for (const s of sigs) {
          if (s === sigNew) {
            out.push({
              signature: sigNew,
              slot: 100,
              blockTime: 100,
              err: null,
              logs: [],
              fee: 10_000n,
              deltas: { [w.address]: -10_500n },
              jitoTipLamports: 500n,
            });
          } else if (s === sigOld && allowOld) {
            out.push({
              signature: sigOld,
              slot: 99,
              blockTime: 99,
              err: { InstructionError: [0, { Custom: 6002 }] },
              logs: [],
              fee: 22_000n,
              deltas: { [w.address]: -22_000n },
              jitoTipLamports: 0n,
            });
          } else if (s === sigOldViaReport && allowOldReport) {
            out.push({
              signature: sigOldViaReport,
              slot: 98,
              blockTime: 98,
              err: { InstructionError: [0, { Custom: 6002 }] },
              logs: [],
              fee: 17_000n,
              deltas: { [w.address]: -17_000n },
              jitoTipLamports: 0n,
            });
          }
        }
        return out;
      };

      try {
        // t = 150_000: primer indexOwn recibe solo `sigNew`; `sigOld` queda desconocido (NULL, NO 0 definitivo)
        await ctx.pnl.indexOwn();
        const oldRow1 = db
          .prepare("SELECT chain_fee, own_delta, indexed_at FROM tx WHERE signature = ? AND user_id = ?")
          .get(sigOld, userA) as { chain_fee: number | null; own_delta: number | null; indexed_at: number | null };
        expect(oldRow1.chain_fee).toBeNull();
        expect(oldRow1.indexed_at).toBeNull();

        const newRow1 = db
          .prepare("SELECT chain_fee, tip_lamports, indexed_at FROM tx WHERE signature = ? AND user_id = ?")
          .get(sigNew, userA) as { chain_fee: number | null; tip_lamports: number | null; indexed_at: number | null };
        expect(newRow1.chain_fee).toBe(10_000);
        expect(newRow1.tip_lamports).toBe(500);
        expect(newRow1.indexed_at).toBe(150_000);

        // El resumen P&L expone estado parcial básico (sin filtrar detalles de auditoría)
        const sumPartial = await ctx.pnl.summary(userA, "all");
        expect(sumPartial.indexing.pending).toBe(0);
        expect(sumPartial.indexing.partial).toBe(true);
        expect(sumPartial.totals.networkFeesLamports).toBe(10_000);
        expect(sumPartial.totals.jitoLamports).toBe(500);

        // t = 155_000 (dentro del backoff de 15 s): NO reintenta `sigOld` en bucle
        fakeNow = 155_000;
        const callsBefore = askedSigs.length;
        await ctx.pnl.indexOwn();
        expect(askedSigs.length).toBe(callsBefore);

        // t = 450_000: el proveedor ya devuelve ambas -> indexOwn vuelve a preguntar por `sigOld` y suma 22_000 una sola vez
        fakeNow = 450_000;
        allowOld = true;
        await ctx.pnl.indexOwn();
        const oldRow2 = db
          .prepare("SELECT chain_fee, tip_lamports, indexed_at FROM tx WHERE signature = ? AND user_id = ?")
          .get(sigOld, userA) as { chain_fee: number | null; tip_lamports: number | null; indexed_at: number | null };
        expect(oldRow2.chain_fee).toBe(22_000);
        expect(oldRow2.tip_lamports).toBe(0);
        expect(oldRow2.indexed_at).toBe(450_000);

        // Llamada adicional no duplica la fee; P&L queda completo (`partial: false`) con 10_000 + 22_000 = 32_000 y tip 500
        await ctx.pnl.indexOwn();
        const sumComplete = await ctx.pnl.summary(userA, "all");
        expect(sumComplete.indexing.partial).toBe(false);
        expect(sumComplete.totals.networkFeesLamports).toBe(32_000);
        expect(sumComplete.totals.jitoLamports).toBe(500);

        // Convergencia informe -> P&L: otro intento previo fallido `sigOldViaReport` en backoff de Pnl se recupera
        // al consultar el informe y sincroniza `tx` de inmediato para que informe y P&L coincidan
        const launchId = "launch_conv_r2";
        db.prepare(
          "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 17000, 88888, ?, ?, 450000, 450000, ?)",
        ).run("launch:conv:attempt:sigOldViaReport", sigOldViaReport, w.address, mint, userA);
        db.prepare(
          "INSERT INTO launch(id, user_id, mint, status, config, create_sig, created_at, updated_at) VALUES(?, ?, ?, 'DONE', ?, ?, 450000, 450000)",
        ).run(
          launchId,
          userA,
          mint,
          JSON.stringify({ name: "Conv", symbol: "CNV", mode: "pro", devWalletId: w.id, devBuyLamports: "0", slippagePct: 20 }),
          sigNew,
        );
        ctx.reports.recordLaunchItem(userA, launchId, mint, "dev", {
          role: "dev",
          walletId: w.id,
          side: "buy",
          signature: sigNew,
          retries: 1,
          priorAttempts: [
            { signature: sigOldViaReport, code: "SLIPPAGE", programCode: 6002, errorCategory: "slippage_6002", reason: "Slippage", at: 449_000 },
          ],
        });

        // Pnl falla al pedirlo primero y lo deja en backoff
        await ctx.pnl.indexOwn();
        expect((await ctx.pnl.summary(userA, "all")).indexing.partial).toBe(true);

        // Ahora el RPC sirve `sigOldViaReport` durante la ventana de backoff de Pnl; consultar el informe lo recupera y actualiza `tx`
        allowOldReport = true;
        fakeNow = 452_000;
        const rep = await ctx.reports.getLaunchReport(userA, launchId);
        expect(rep.entries[0].priorAttempts[0].fill?.networkFeeLamports).toBe("17000");
        const sumAfterRep = await ctx.pnl.summary(userA, "all");
        expect(sumAfterRep.indexing.partial).toBe(false);
        expect(sumAfterRep.totals.networkFeesLamports).toBe(49_000);
        expect(sumAfterRep.totals.jitoLamports).toBe(500);
        // Simulación de reinicio: un FAILED que quedó con `indexed_at = NULL` en SQLite sobrevive al reinicio
        // y al arrancar una nueva instancia de la app con el mismo `dataDir` y RPC disponible se indexa exactamente una vez.
        const sigRestart = "sigFailedAfterRestart19k";
        db.prepare(
          "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'buy', ?, 'FAILED', 19000, 77777, ?, ?, 451000, 451000, ?)",
        ).run("trade:restart:attempt:sigRestart", sigRestart, w.address, mint, userA);
        await ctx.pnl.indexOwn(); // RPC aún no devuelve sigRestart -> queda NULL (en backoff)
        const preRestart = db
          .prepare("SELECT chain_fee, indexed_at FROM tx WHERE signature = ? AND user_id = ?")
          .get(sigRestart, userA) as { chain_fee: number | null; indexed_at: number | null };
        expect(preRestart.chain_fee).toBeNull();
        expect(preRestart.indexed_at).toBeNull();
      } finally {
        chain.reader.transactions = origTxs;
      }
      await app.close();

      // Reiniciar la app sobre el mismo dataDir: la memoria de backoff arranca limpia y la tx FAILED pendiente se recupera
      const reopened = await buildTestApp({
        profile: "test",
        dataDir,
        logToStdout: false,
        chainMode: "mock",
        clock: () => fakeNow + 1_000,
      });
      try {
        const db2 = reopened.ctx.db();
        const chain2 = reopened.ctx.chain.get();
        const origTxs2 = chain2.reader.transactions;
        chain2.reader.transactions = async (sigs: string[]) => {
          if (sigs.includes("sigFailedAfterRestart19k")) {
            return [
              {
                signature: "sigFailedAfterRestart19k",
                slot: 105,
                blockTime: 105,
                err: { InstructionError: [0, { Custom: 6002 }] },
                logs: [],
                fee: 19_000n,
                deltas: { [w.address]: -19_000n },
                jitoTipLamports: 0n,
              },
            ];
          }
          return [];
        };
        try {
          await reopened.ctx.pnl.indexOwn();
          const postRestart = db2
            .prepare("SELECT chain_fee, tip_lamports, indexed_at FROM tx WHERE signature = ? AND user_id = ?")
            .get("sigFailedAfterRestart19k", userA) as { chain_fee: number | null; tip_lamports: number | null; indexed_at: number | null };
          expect(postRestart.chain_fee).toBe(19_000);
          expect(postRestart.tip_lamports).toBe(0);
          expect(postRestart.indexed_at).not.toBeNull();
          const sumReopened = await reopened.ctx.pnl.summary(userA, "all");
          expect(sumReopened.indexing.partial).toBe(false);
          expect(sumReopened.totals.networkFeesLamports).toBe(68_000);
          expect(sumReopened.totals.jitoLamports).toBe(500);
        } finally {
          chain2.reader.transactions = origTxs2;
        }
      } finally {
        await reopened.app.close();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("R2-2 · doReconcilePendingDb progresa con paginación justa tras >1 lote bloqueado y filas sin address en órdenes y launch_buy (usuario normal), aplica backoff a fills parciales y rota cortes de 200", async () => {
    const dataDir = tmpDir();
    let fakeNow = 1_000_000;
    const { app, ctx } = await buildTestApp({
      profile: "test",
      dataDir,
      logToStdout: false,
      chainMode: "mock",
      clock: () => fakeNow,
    });
    try {
      const db = ctx.db();
      const chain = ctx.chain.get();
      const bob = await ctx.auth.createUser({ username: "bob_r2_fair", password: "correct horse battery staple", role: "user", mustChangePassword: false }, ctx.uid);
      const bobCookie = await loginCookie(app, "bob_r2_fair", "correct horse battery staple");
      const bobWRes = await app.inject({
        method: "POST",
        url: "/api/wallets",
        headers: { host: HOST, origin: ORIGIN, cookie: bobCookie, "content-type": "application/json" },
        payload: JSON.stringify({ count: 1, labelPrefix: "BobFair", role: "trading" }),
      });
      const [bobW] = (bobWRes.json() as { wallets: { id: string; address: string }[] }).wallets;
      const mint = "MintFairQueueR21111111111111111111111111111";

      // 1) 65 órdenes recientes sin datos (> 1 lote de 50) + 10 filas con wallet inexistente (address NULL) + 1 orden antigua resoluble de usuario normal `bob`
      for (let i = 0; i < 65; i++) {
        const oid = `ord_blk_${i}`;
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(oid, bob.id, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), 900_000 + i, 900_000 + i);
        db.prepare(
          "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, ?, '1000000', 'OK', ?, NULL)",
        ).run(oid, bobW.id, `sigOrdBlk_${i}`);
      }
      for (let i = 0; i < 10; i++) {
        const oid = `ord_noaddr_${i}`;
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(oid, bob.id, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), 950_000 + i, 950_000 + i);
        db.prepare(
          "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, 'missing-wallet-id', '1000000', 'OK', ?, NULL)",
        ).run(oid, `sigNoAddr_${i}`);
      }
      const sigBobOldest = "sigBobOldestResolvable";
      db.prepare(
        "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES('ord_bob_oldest', ?, ?, 'sell', 'COMPLETED', ?, 500000, 500000)",
      ).run(bob.id, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }));
      db.prepare(
        "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES('ord_bob_oldest', 0, ?, '3000000', 'OK', ?, NULL)",
      ).run(bobW.id, sigBobOldest);

      // 2) 1 orden cuya tx SÍ existe en RPC pero devuelve fill parcial (solo tokenDeltas, sin deltas de SOL ni evento)
      const sigPartial = "sigPartialFillBackoff";
      db.prepare(
        "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES('ord_partial_bo', ?, ?, 'sell', 'COMPLETED', ?, 990000, 990000)",
      ).run(bob.id, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }));
      db.prepare(
        "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES('ord_partial_bo', 0, ?, '2000000', 'OK', ?, NULL)",
      ).run(bobW.id, sigPartial);

      // 3) 65 launch_buy recientes sin datos (> 1 lote de 50) + 1 launch_buy antiguo resoluble de `bob`
      const lid = "launch_fair_bob";
      db.prepare(
        "INSERT INTO launch(id, user_id, mint, status, config, create_sig, created_at, updated_at) VALUES(?, ?, ?, 'DONE', ?, 'sigCreateFair', 900000, 900000)",
      ).run(lid, bob.id, mint, JSON.stringify({ name: "Fair", symbol: "FAIR", mode: "pro", devWalletId: bobW.id, devBuyLamports: "0", slippagePct: 20 }));
      for (let i = 0; i < 65; i++) {
        db.prepare(
          "INSERT INTO launch_buy(launch_id, ord, role, wallet_id, lamports, status, tokens, signature) VALUES(?, ?, 'snipe', ?, 50000000, 'OK', NULL, ?)",
        ).run(lid, i, bobW.id, `sigLbBlk_${i}`);
      }
      const lidOld = "launch_fair_bob_old";
      const sigLaunchOldest = "sigLaunchOldestResolvable";
      db.prepare(
        "INSERT INTO launch(id, user_id, mint, status, config, create_sig, created_at, updated_at) VALUES(?, ?, ?, 'DONE', ?, 'sigCreateOld', 500000, 500000)",
      ).run(lidOld, bob.id, mint, JSON.stringify({ name: "Old", symbol: "OLD", mode: "pro", devWalletId: bobW.id, devBuyLamports: "0", slippagePct: 20 }));
      db.prepare(
        "INSERT INTO launch_buy(launch_id, ord, role, wallet_id, lamports, status, tokens, signature) VALUES(?, 0, 'snipe', ?, 50000000, 'OK', NULL, ?)",
      ).run(lidOld, bobW.id, sigLaunchOldest);

      const sigQueries = new Map<string, number>();
      const origTxs = chain.reader.transactions;
      const origParse = chain.adapter.parseEvents;
      chain.reader.transactions = async (sigs: string[]) => {
        for (const s of sigs) sigQueries.set(s, (sigQueries.get(s) ?? 0) + 1);
        const out: RawTx[] = [];
        for (const s of sigs) {
          if (s === sigBobOldest) {
            out.push({
              signature: sigBobOldest,
              slot: 600,
              blockTime: 600,
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [bobW.address]: 87_000n },
              tokenDeltas: { [bobW.address]: { [mint]: -3_000_000n } },
            });
          } else if (s === sigLaunchOldest) {
            out.push({
              signature: sigLaunchOldest,
              slot: 601,
              blockTime: 601,
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [bobW.address]: -50_005_000n },
              tokenDeltas: { [bobW.address]: { [mint]: 4_200_000n } },
            });
          } else if (s === sigPartial) {
            // Tx presente pero evidencia parcial (solo tokenDeltas, sin deltas de SOL ni evento)
            out.push({
              signature: sigPartial,
              slot: 602,
              blockTime: 602,
              err: null,
              logs: [],
              tokenDeltas: { [bobW.address]: { [mint]: -2_000_000n } },
            });
          }
        }
        return out;
      };
      chain.adapter.parseEvents = (tx: RawTx) => {
        if (tx.signature === sigBobOldest) {
          return [{ kind: "trade", index: 0, venue: "curve", mint, side: "sell", lamports: 92_000n, feeLamports: 900n, tokens: 3_000_000n, user: bobW.address, ts: fakeNow, marketCapLamports: 30_000_000_000n }];
        }
        if (tx.signature === sigLaunchOldest) {
          return [{ kind: "trade", index: 0, venue: "curve", mint, side: "buy", lamports: 50_000_000n, feeLamports: 500_000n, tokens: 4_200_000n, user: bobW.address, ts: fakeNow, marketCapLamports: 30_000_000_000n }];
        }
        return [];
      };

      try {
        // 12 pasadas separadas por 15 s simulados (0..165 s) SIN abrir ningún informe admin
        for (let step = 0; step < 12; step++) {
          await ctx.reports.reconcilePendingDb(50);
          fakeNow += 15_000;
        }

        // Ambas firmas antiguas (detrás de 65 bloqueadas + 10 sin address) fueron alcanzadas y conciliadas para usuario normal
        const ordRow = db.prepare("SELECT result FROM trade_order_item WHERE order_id = 'ord_bob_oldest'").get() as { result: string | null };
        expect(ordRow.result).toBe("87000");
        const lbRow = db.prepare("SELECT tokens FROM launch_buy WHERE launch_id = ?").get(lidOld) as { tokens: string | null };
        expect(lbRow.tokens).toBe("4200000");

        // Las filas sin address nunca se enviaron al RPC
        expect(sigQueries.get("sigNoAddr_0") ?? 0).toBe(0);

        // El fill parcial respetó backoff exponencial (15s, +30s, +60s, +120s): en 12 pasadas cada 15 s (0..165 s)
        // solo se consultó exactamente 4 veces (t=0, 15, 45, 105) y se saltó en las otras 8
        const partialCount = sigQueries.get(sigPartial) ?? 0;
        expect(partialCount).toBe(4);

        // Modo a demanda con >200 firmas: corte de 200 rota hacia las no probadas en la segunda consulta
        const oid210 = "ord_ondemand_210";
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(oid210, ctx.uid, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), fakeNow, fakeNow);
        const admWRes = await app.inject({
          method: "POST",
          url: "/api/wallets",
          headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, "content-type": "application/json" },
          payload: JSON.stringify({ count: 1, labelPrefix: "Adm210", role: "trading" }),
        });
        const [adminW] = (admWRes.json() as { wallets: { id: string; address: string }[] }).wallets;
        for (let i = 0; i < 205; i++) {
          db.prepare(
            "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, ?, ?, '1000', 'OK', ?, NULL)",
          ).run(oid210, i, adminW.id, i === 204 ? "sigTail205" : `sigHead200_${i}`);
        }
        const prevTx2 = chain.reader.transactions;
        chain.reader.transactions = async (sigs: string[]) => {
          const out = await prevTx2(sigs);
          if (sigs.includes("sigTail205")) {
            out.push({
              signature: "sigTail205",
              slot: 700,
              blockTime: 700,
              err: null,
              logs: [],
              fee: 5_000n,
              deltas: { [adminW.address]: 55_000n },
              tokenDeltas: { [adminW.address]: { [mint]: -1_000n } },
            });
          }
          return out;
        };
        const prevParse2 = chain.adapter.parseEvents;
        chain.adapter.parseEvents = (tx: RawTx) => {
          if (tx.signature === "sigTail205") {
            return [{ kind: "trade", index: 0, venue: "curve", mint, side: "sell", lamports: 60_000n, feeLamports: 600n, tokens: 1_000n, user: adminW.address, ts: fakeNow, marketCapLamports: 30_000_000_000n }];
          }
          return prevParse2(tx);
        };
        await ctx.reports.getOrderReport(ctx.uid, oid210);
        const rep2 = await ctx.reports.getOrderReport(ctx.uid, oid210);
        expect(rep2.entries[204].fill.reconciliation).toBe("reconciled");
        expect(rep2.entries[204].fill.resultValue).toBe("55000");
      } finally {
        chain.reader.transactions = origTxs;
        chain.adapter.parseEvents = origParse;
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("R3-1 · Integración informe y Dashboard sin watcher Live: confirmadas siempre ingieren en live_trade antes de indexed_at en ambos órdenes, sin duplicar ni imputar bruto como rent", async () => {
    const dataDir = tmpDir();
    let fakeNow = 2_000_000;
    const { app, ctx } = await buildTestApp({
      profile: "test",
      dataDir,
      logToStdout: false,
      chainMode: "mock",
      clock: () => fakeNow,
    });
    try {
      const userA = ctx.uid;
      const db = ctx.db();
      const chain = ctx.chain.get();
      const wRes = await app.inject({
        method: "POST",
        url: "/api/wallets",
        headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, "content-type": "application/json" },
        payload: JSON.stringify({ count: 1, labelPrefix: "IntW", role: "trading" }),
      });
      const [w] = (wRes.json() as { wallets: { id: string; address: string }[] }).wallets;
      const mint = "MintIntReportPnl111111111111111111111111111";

      const seedSell = (oid: string, sig: string, ts: number) => {
        db.prepare(
          "INSERT INTO trade_order(id, user_id, mint, side, status, config, created_at, updated_at) VALUES(?, ?, ?, 'sell', 'COMPLETED', ?, ?, ?)",
        ).run(oid, userA, mint, JSON.stringify({ mode: "parallel", source: "ticket", slippagePct: 20 }), ts, ts);
        db.prepare(
          "INSERT INTO trade_order_item(order_id, ord, wallet_id, amount, status, signature, result) VALUES(?, 0, ?, '15', 'OK', ?, NULL)",
        ).run(oid, w.id, sig);
        db.prepare(
          "INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, 'sell', ?, 'CONFIRMED', 5000, 0, ?, ?, ?, ?, ?)",
        ).run(`trade:${oid}:${w.id}`, sig, w.address, mint, ts, ts, userA);
      };

      const sigT1 = "sigSellConfirmT1";
      const sigT2 = "sigSellConfirmT2";
      const sigT3 = "sigSellConfirmT3";
      const sigT4 = "sigSellConfirmT4Incomplete";
      const knownSigs = new Set([sigT1, sigT2, sigT3, sigT4]);
      let emitEventForT4 = false;

      const origTxs = chain.reader.transactions;
      const origParse = chain.adapter.parseEvents;
      chain.reader.transactions = async (sigs: string[]) =>
        sigs
          .filter((s) => knownSigs.has(s))
          .map((s) => ({
            signature: s,
            slot: 800,
            blockTime: Math.floor(fakeNow / 1000),
            err: null,
            logs: [],
            fee: 5_000n,
            deltas: { [w.address]: 95_000n },
            tokenDeltas: { [w.address]: { [mint]: -15n } },
          }));
      chain.adapter.parseEvents = (tx: RawTx) => {
        if (tx.signature === sigT4 && !emitEventForT4) return [];
        if (knownSigs.has(tx.signature)) {
          return [
            {
              kind: "trade",
              index: 0,
              venue: "curve",
              mint,
              side: "sell",
              lamports: 100_000n,
              feeLamports: 1_000n,
              tokens: 15n,
              user: w.address,
              ts: fakeNow,
              marketCapLamports: 30_000_000_000n,
            },
          ];
        }
        return [];
      };

      try {
        // 1) Sin watcher de Live: primero reports.reconcilePendingDb(), luego pnl.indexOwn()
        seedSell("ord_t1", sigT1, fakeNow);
        const rec1 = await ctx.reports.reconcilePendingDb();
        expect(rec1).toBe(1);
        const rowT1 = db.prepare("SELECT result FROM trade_order_item WHERE order_id = 'ord_t1'").get() as { result: string | null };
        expect(rowT1.result).toBe("95000");
        // Confirmada sigue pendiente de indexado en Pnl (no marcada prematuramente por ExecutionReports)
        expect(ctx.pnl.pending(userA)).toBe(1);

        await ctx.pnl.indexOwn();
        const sum1 = await ctx.pnl.summary(userA, "all");
        expect(sum1.totals.sellsLamports).toBe(100_000);
        expect(sum1.totals.rentLamports).toBe(0);
        expect(sum1.totals.networkFeesLamports).toBe(5_000);
        expect(sum1.totals.trades).toBe(1);
        expect(sum1.indexing.pending).toBe(0);
        expect(sum1.indexing.partial).toBe(false);

        // Segunda pasada idempotente: sin duplicar trades, ventas ni fees
        await ctx.reports.reconcilePendingDb();
        await ctx.pnl.indexOwn();
        const sum1Again = await ctx.pnl.summary(userA, "all");
        expect(sum1Again.totals.sellsLamports).toBe(100_000);
        expect(sum1Again.totals.rentLamports).toBe(0);
        expect(sum1Again.totals.networkFeesLamports).toBe(5_000);
        expect(sum1Again.totals.trades).toBe(1);
        expect(sum1Again.indexing.pending).toBe(0);

        // 2) Informe bajo demanda primero (getOrderReport), luego pnl.indexOwn()
        fakeNow += 5_000;
        seedSell("ord_t2", sigT2, fakeNow);
        const rep2 = await ctx.reports.getOrderReport(userA, "ord_t2");
        expect(rep2.entries[0].fill.reconciliation).toBe("reconciled");
        expect(rep2.entries[0].fill.resultValue).toBe("95000");
        expect(ctx.pnl.pending(userA)).toBe(1);

        await ctx.pnl.indexOwn();
        const sum2 = await ctx.pnl.summary(userA, "all");
        expect(sum2.totals.sellsLamports).toBe(200_000);
        expect(sum2.totals.rentLamports).toBe(0);
        expect(sum2.totals.networkFeesLamports).toBe(10_000);
        expect(sum2.totals.trades).toBe(2);
        expect(sum2.indexing.pending).toBe(0);

        // 3) Ruta normal: pnl.indexOwn() PRIMERO, luego reports.reconcilePendingDb()
        fakeNow += 5_000;
        seedSell("ord_t3", sigT3, fakeNow);
        await ctx.pnl.indexOwn();
        const sum3Before = await ctx.pnl.summary(userA, "all");
        expect(sum3Before.totals.sellsLamports).toBe(300_000);
        expect(sum3Before.totals.rentLamports).toBe(0);
        expect(sum3Before.totals.trades).toBe(3);
        expect(sum3Before.indexing.pending).toBe(0);

        const rec3 = await ctx.reports.reconcilePendingDb();
        expect(rec3).toBe(1);
        const rowT3 = db.prepare("SELECT result FROM trade_order_item WHERE order_id = 'ord_t3'").get() as { result: string | null };
        expect(rowT3.result).toBe("95000");
        const sum3After = await ctx.pnl.summary(userA, "all");
        expect(sum3After.totals.sellsLamports).toBe(300_000);
        expect(sum3After.totals.rentLamports).toBe(0);
        expect(sum3After.totals.trades).toBe(3);

        // 4) Evidencia incompleta (swap con tokenDeltas pero sin evento decodificado): no marca indexed_at ni imputa 100_000 bruto como rent
        fakeNow += 5_000;
        seedSell("ord_t4", sigT4, fakeNow);
        await ctx.pnl.indexOwn();
        expect(ctx.pnl.pending(userA)).toBe(1);
        const sum4Inc = await ctx.pnl.summary(userA, "all");
        expect(sum4Inc.totals.rentLamports).toBe(0);
        expect(sum4Inc.indexing.pending).toBe(1);
        expect(sum4Inc.indexing.partial).toBe(true);

        // Cuando llega el evento completo tras pasar el backoff, se ingiere y cierra limpiamente
        emitEventForT4 = true;
        fakeNow += 30_000;
        await ctx.pnl.indexOwn();
        const sum4Done = await ctx.pnl.summary(userA, "all");
        expect(sum4Done.totals.sellsLamports).toBe(400_000);
        expect(sum4Done.totals.rentLamports).toBe(0);
        expect(sum4Done.totals.networkFeesLamports).toBe(20_000);
        expect(sum4Done.totals.trades).toBe(4);
        expect(sum4Done.indexing.pending).toBe(0);
        expect(sum4Done.indexing.partial).toBe(false);
      } finally {
        chain.reader.transactions = origTxs;
        chain.adapter.parseEvents = origParse;
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
