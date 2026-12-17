// Tests de Nox v0.8.0: gráficos (espaciado limitado, escala Y honesta, sin etiquetas repetidas, 1 s / 15 s, MCap / Precio),
// simulación escasa y eventos múltiples en el mismo segundo, edición múltiple segura (protección dev y sin ventas imprevistas),
// errores 6002/6003 (sin inventar datos, pendiente vs fallida) y aislamiento por usuario en Apariencia.
import { describe, expect, it } from "vitest";
import { classify, extractProgramCode } from "../src/chain/sender";
import { computeAdaptivePriceRange, computeLimitedRange, formatAxisValue, MIN_VISIBLE_SLOTS } from "../../web/src/lib/chart-math";
import { defaultLiveFrame, mcToValue } from "../../web/src/lib/live-candles";
import { opsOf, secondsOf, type SimActorLike, type SimPointLike } from "../../web/src/lib/plan-sim-bars";
import { parseTradeIssue } from "../../web/src/lib/trade-errors";
import { bulkApplySell, bulkAssignRole, bulkClearSell, bulkSetAmount, bulkSetDelay, type DraftBulkLike } from "../../web/src/lib/draft-bulk";
import { appearanceStorageKey, DEFAULT_APPEARANCE, sanitizeAppearance } from "../../web/src/lib/appearance-prefs";

describe("v0.8.0 · gráfico Live y escala compartida", () => {
  it("marco automático usa 1s en lanzamientos nuevos (< 20 min) y 15s en tokens anteriores", () => {
    const now = 1_700_000_000_000;
    expect(defaultLiveFrame({ pref: "auto", createdAt: now - 5 * 60_000, firstSecond: null, nowMs: now })).toBe("1s");
    expect(defaultLiveFrame({ pref: "auto", createdAt: now - 45 * 60_000, firstSecond: null, nowMs: now })).toBe("15s");
    expect(defaultLiveFrame({ pref: "Todo", createdAt: now - 10_000, firstSecond: null, nowMs: now })).toBe("Todo");
  });

  it("espaciado limitado evita bloques gigantes incluso con 1 a 3 operaciones", () => {
    const r = computeLimitedRange({ total: 2, widthPx: 960, mode: "whole" });
    expect(r.to - r.from).toBeGreaterThanOrEqual(MIN_VISIBLE_SLOTS);
    expect(960 / (r.to - r.from)).toBeLessThanOrEqual(15.5);
  });

  it("escala Y adaptativa evita exagerar microcambios y evita aplastar por objetivos lejanos", () => {
    const micro = computeAdaptivePriceRange(5000, 5005, []);
    expect(micro.maxValue - micro.minValue).toBeGreaterThanOrEqual(399);

    const far = computeAdaptivePriceRange(4900, 5100, [25_000]);
    expect(far.maxValue).toBeLessThan(7000);

    const near = computeAdaptivePriceRange(4900, 5100, [5500]);
    expect(near.maxValue).toBeGreaterThanOrEqual(5500);
  });

  it("formateo de eje Y evita etiquetas repetidas en rangos estrechos (MCap y Precio)", () => {
    const mcLabels = [4920, 4950, 4980, 5010, 5040].map((v) => formatAxisValue(v, { metric: "mc", usd: true, span: 150 }));
    expect(new Set(mcLabels).size).toBe(mcLabels.length);

    const priceLabels = [0.00000491, 0.00000495, 0.00000499, 0.00000503].map((v) => formatAxisValue(v, { metric: "price", usd: true, span: 0.00000015 }));
    expect(new Set(priceLabels).size).toBe(priceLabels.length);
  });

  it("convierte correctamente market cap en lamports a MCap o Precio por token (USD y SOL)", () => {
    const mcLamports = 30 * 1e9;
    expect(mcToValue(mcLamports, { metric: "mc", solUsd: 200, supplyTokens: 1e9 })).toBeCloseTo(6000, 6);
    expect(mcToValue(mcLamports, { metric: "price", solUsd: 200, supplyTokens: 1e9 })).toBeCloseTo(0.000006, 10);
    expect(mcToValue(mcLamports, { metric: "price", solUsd: null, supplyTokens: 1e9 })).toBeCloseTo(3e-8, 12);
  });
});

describe("v0.8.0 · simulación del plan (escasa y múltiples eventos en el mismo segundo)", () => {
  const actors = new Map<string, SimActorLike>([
    ["dev", { id: "dev", walletId: "w-dev", role: "dev", badge: "D" }],
    ["b1", { id: "b1", walletId: "w-b1", role: "bundle", badge: "B1" }],
    ["b2", { id: "b2", walletId: "w-b2", role: "bundle", badge: "B2" }],
    ["s1", { id: "s1", walletId: "w-s1", role: "snipe", badge: "S1" }],
  ]);

  it("simulación escasa (1 evento) produce 1 sola vela real sin inventar precios ni operaciones", () => {
    const pts: SimPointLike[] = [{ id: "dev", kind: "buy", at: 0, lamports: "500000000", tokens: "1000", mcLamports: "30000000000" }];
    const val = (l: string) => Number(l) / 1e9;
    const bySec = secondsOf(pts, 28, val, actors);
    const byOp = opsOf(pts, 28, val, actors);
    expect(bySec).toHaveLength(1);
    expect(byOp).toHaveLength(1);
    expect(bySec[0].open).toBe(28);
    expect(bySec[0].close).toBe(30);
    expect(byOp[0].events[0].mcAfter).toBe(30);
  });

  it("vista Por operación separa eventos del mismo segundo mientras 1 s los agrupa honestamente", () => {
    const pts: SimPointLike[] = [
      { id: "dev", kind: "buy", at: 0, lamports: "500000000", tokens: "100", mcLamports: "30000000000" },
      { id: "b1", kind: "buy", at: 0, lamports: "200000000", tokens: "40", mcLamports: "31000000000" },
      { id: "b2", kind: "buy", at: 0, lamports: "200000000", tokens: "38", mcLamports: "32000000000" },
      { id: "s1", kind: "buy", at: 2500, lamports: "300000000", tokens: "50", mcLamports: "34000000000" },
    ];
    const val = (l: string) => Number(l) / 1e9;
    const bySec = secondsOf(pts, 28, val, actors);
    expect(bySec.map((b) => b.slot)).toEqual([0, 2]);
    expect(bySec[0].events).toHaveLength(3);
    expect(bySec[1].events).toHaveLength(1);

    const byOp = opsOf(pts, 28, val, actors);
    expect(byOp).toHaveLength(4);
    expect(byOp.map((b) => b.close)).toEqual([30, 31, 32, 34]);
    expect(byOp[1].open).toBe(30);
    expect(byOp[2].open).toBe(31);
  });
});

describe("v0.8.0 · seguridad del asistente (edición múltiple protege la dev y no activa ventas)", () => {
  it("bulkAssignRole, bulkSetAmount, bulkSetDelay y bulkApplySell nunca modifican la dev ni activan ventas por accidente", () => {
    let d: DraftBulkLike = {
      launchMode: "pro",
      amountMode: "fixed",
      fixedAmount: "0,1",
      devWalletId: "w-dev",
      devBuy: "0,5",
      bundle: ["w-b1"],
      plan: ["w-s1", "w-s2"],
      sells: {},
    };

    d = { ...d, ...bulkAssignRole(d, ["w-dev", "w-s1"], "bundle") };
    expect(d.devWalletId).toBe("w-dev");
    expect(d.bundle).toEqual(["w-b1", "w-s1"]);
    expect(d.sells).toEqual({});
    expect(d.devSell).toBeUndefined();

    d = { ...d, ...bulkSetAmount(d, ["w-dev", "w-s1", "w-s2"], "0,25") };
    expect(d.devBuy).toBe("0,5");
    expect(d.amounts?.["w-b1"]).toBe("0,1");
    expect(d.amounts?.["w-s1"]).toBe("0,25");
    expect(d.amounts?.["w-s2"]).toBe("0,25");
    expect(d.sells).toEqual({});
    expect(d.devSell).toBeUndefined();

    d = { ...d, ...bulkSetDelay(d, ["w-dev", "w-s2"], "750") };
    expect(d.delaysMs?.["w-s2"]).toBe("750");
    expect(d.delaysMs?.["w-dev"]).toBeUndefined();
    expect(d.sells).toEqual({});
    expect(d.devSell).toBeUndefined();

    d = { ...d, ...bulkApplySell(d, ["w-dev", "w-s1", "w-s2"], { by: "time", ms: "15000", mcK: "50", pct: "80" }) };
    expect(d.devSell).toBeUndefined();
    expect(d.sells?.["w-dev"]).toBeUndefined();
    expect(d.sells?.["w-s1"]?.on).toBe(true);
    expect(d.sells?.["w-s2"]?.on).toBe(true);

    d = { ...d, ...bulkClearSell(d, ["w-s1"]) };
    expect(d.sells?.["w-s1"]?.on).toBe(false);
    expect(d.sells?.["w-s2"]?.on).toBe(true);
  });
});

describe("v0.8.0 · errores accionables 6002/6003 y pendiente vs fallida", () => {
  it("classify y extractProgramCode distinguen 6002 y 6003", () => {
    const c6002 = classify(["Program log: Error Code: TooMuchSolRequired. Error Number: 6002"], { InstructionError: [0, { Custom: 6002 }] });
    expect(c6002.code).toBe("SLIPPAGE");
    expect(c6002.message).toContain("6002");
    expect(extractProgramCode(c6002.message)).toBe(6002);

    const c6003 = classify(null, { InstructionError: [0, { Custom: 6003 }] });
    expect(c6003.code).toBe("SLIPPAGE");
    expect(c6003.message).toContain("6003");
    expect(extractProgramCode(c6003.message)).toBe(6003);
  });

  it("parseTradeIssue no inventa campos ausentes, separa PENDING de FAILED y redacta URLs", () => {
    const failed6002 = parseTradeIssue(
      {
        walletId: "w1",
        label: "Snipe 1",
        status: "FAILED",
        signature: "5sigExample",
        reason: "Error en https://rpc.secret.io/?api-key=12345 (6002)",
        diagnostic: { code: "SLIPPAGE", programCode: 6002, expectedOut: "1000000", limit: "150000000", slippagePct: 50 },
      },
      { side: "buy", slippagePct: 50 },
    );
    expect(failed6002.isPending).toBe(false);
    expect(failed6002.codeLabel).toBe("6002 · SLIPPAGE");
    expect(failed6002.expectedOut).toBe("1000000");
    expect(failed6002.limit).toBe("150000000");
    expect(failed6002.marketCapLamports).toBeNull();
    expect(failed6002.detail).not.toContain("12345");
    expect(failed6002.signature).toBe("5sigExample");

    const pending = parseTradeIssue(
      {
        walletId: "w2",
        label: "Snipe 2",
        status: "PENDING",
        signature: null,
        reason: "Confirmación pendiente",
        diagnostic: null,
      },
      { side: "buy", slippagePct: 50 },
    );
    expect(pending.isPending).toBe(true);
    expect(pending.codeLabel).toBe("PENDIENTE");
    expect(pending.expectedOut).toBeNull();
    expect(pending.limit).toBeNull();
    expect(pending.signature).toBeNull();
  });
});

describe("v0.8.0 · aislamiento por usuario y defaults de Apariencia", () => {
  it("genera claves aisladas por cuenta y mantiene Clásica + sonidos apagados por defecto", () => {
    expect(appearanceStorageKey("user-a")).not.toBe(appearanceStorageKey("user-b"));
    expect(appearanceStorageKey(null)).toBeNull();
    expect(DEFAULT_APPEARANCE.liveLayout).toBe("classic");
    expect(DEFAULT_APPEARANCE.soundSuccess).toBe(false);
    expect(DEFAULT_APPEARANCE.soundError).toBe(false);
    expect(sanitizeAppearance({ liveLayout: "desconocido", soundSuccess: "si" })).toEqual(DEFAULT_APPEARANCE);
  });
});
