// Tests de Nox v0.8.0 (incl. regresiones ronda 1 de Codex):
// - draft-bulk: preservación exacta de lamports/decimales desde rango, rechazo atómico si bundle está lleno,
//   preservación de orden/idempotencia, limpieza de ventas latentes al quitar papel y protección de dev.
// - trading/sender/trade-errors: 6002/6003, quotedAt al construir, sin atribuir cotización nueva al reanudar, PENDING vs FAILED.
// - chart-math/live-candles: microprecios normalizados ($0,0₅16), cambios de orden de magnitud, sin ticks repetidos,
//   minMove/precision para microprecios, sin supply nunca mostrar MCap como Precio.
// - simulación escasa y eventos múltiples, y aislamiento de Apariencia por usuario.
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { makeApp } from "./helpers";
import { classify, extractProgramCode } from "../src/chain/sender";
import {
  computeAdaptivePriceRange,
  computeLimitedRange,
  computeSeriesPriceFormat,
  formatAxisValue,
  formatTokenPrice,
  MIN_VISIBLE_SLOTS,
} from "../../web/src/lib/chart-math";
import {
  canShowAxisLabel,
  computeLiveRange,
  estimateLiveCandleBodyPx,
  LIVE_DEFAULT_BAR_SPACING,
  LIVE_MAX_BAR_SPACING,
  LIVE_MIN_BAR_SPACING,
} from "../../web/src/lib/live-chart-math";
import {
  buildPersonalSettingsPatch,
  choosePrimaryResizeCorner,
  clampInstantRect,
  formatDecimalInput,
  INSTANT_DEFAULT_H,
  INSTANT_DEFAULT_W,
  INSTANT_MIN_H,
  INSTANT_MIN_W,
  keyboardResizeInstantRect,
  parseInstantPrefs,
  resizeInstantRect,
  serializeInstantPrefs,
  validateInstantTradingDraft,
} from "../../web/src/lib/instant-trade-prefs";
import { parsePlainDecimal, presetLamports } from "../../web/src/lib/live-presets";
import { resetChainSyncForTests, useChain } from "../../web/src/lib/chain";
import { defaultLiveFrame, mcToValue } from "../../web/src/lib/live-candles";
import { opsOf, secondsOf, type SimActorLike, type SimPointLike } from "../../web/src/lib/plan-sim-bars";
import { parseTradeIssue } from "../../web/src/lib/trade-errors";
import {
  assignWalletRole,
  bulkApplySell,
  bulkAssignRole,
  bulkClearSell,
  bulkSetAmount,
  bulkSetDelay,
  clearLatentSells,
  exactSolText,
  type DraftBulkLike,
} from "../../web/src/lib/draft-bulk";
import { appearanceStorageKey, DEFAULT_APPEARANCE, sanitizeAppearance } from "../../web/src/lib/appearance-prefs";

describe("v0.8.0 · gráfico Live, microprecios normalizados y escala compartida", () => {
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

  it("formatAxisValue normaliza microprecios sin ceros espurios, maneja cambios de orden de magnitud y evita etiquetas repetidas", () => {
    // Regresión exacta de Codex: 0.0000016 tiene 5 ceros tras la coma y 16 -> $0,0₅16 (nunca $0,0₄016)
    expect(formatAxisValue(0.0000016, { metric: "price", usd: true, span: 3.2e-7 })).toBe("$0,0₅16");
    // Cambios de orden de magnitud y redondeo (9,996e-6 redondeado a 3 cifras -> 1e-5 = 4 ceros)
    expect(formatAxisValue(0.000009996, { metric: "price", usd: true, span: 3e-6 })).toBe("$0,0₄1");
    expect(formatAxisValue(0.00001, { metric: "price", usd: true, span: 2e-6 })).toBe("$0,0₄1");
    expect(formatAxisValue(0.0016, { metric: "price", usd: true, span: 3e-4 })).toBe("$0,0016");
    expect(formatAxisValue(0.009999, { metric: "price", usd: true, span: 5e-3 })).toBe("$0,0100");
    expect(formatAxisValue(0.015, { metric: "price", usd: true, span: 0.005 })).toBe("$0,0150");

    // Ticks próximos sin etiquetas repetidas en MCap y Precio
    const mcLabels = [4920, 4950, 4980, 5010, 5040].map((v) => formatAxisValue(v, { metric: "mc", usd: true, span: 150 }));
    expect(new Set(mcLabels).size).toBe(mcLabels.length);

    const priceTicks = [1.55e-6, 1.60e-6, 1.65e-6, 1.70e-6, 1.75e-6].map((v) =>
      formatAxisValue(v, { metric: "price", usd: true, span: 2e-7 }),
    );
    expect(new Set(priceTicks).size).toBe(priceTicks.length);
  });

  it("formatTokenPrice unifica cabecera y gráfico en USD y SOL para 0.00000176, 0.0000016, potencias de diez y acarreos", () => {
    // Regresión ronda 2: cabecera y gráfico deben mostrar exactamente $0,0₅176 (nunca $0,0₄18)
    expect(formatTokenPrice(0.00000176, { usd: true })).toBe("$0,0₅176");
    expect(formatAxisValue(0.00000176, { metric: "price", usd: true })).toBe("$0,0₅176");
    expect(formatTokenPrice(0.00000176, { usd: false })).toBe("0,0₅176 SOL");
    expect(formatAxisValue(0.00000176, { metric: "price", usd: false })).toBe("0,0₅176 SOL");

    expect(formatTokenPrice(0.0000016, { usd: true })).toBe("$0,0₅16");
    expect(formatTokenPrice(0.0000016, { usd: false })).toBe("0,0₅16 SOL");

    // Potencias de diez exactas
    expect(formatTokenPrice(1e-6, { usd: true })).toBe("$0,0₅1");
    expect(formatTokenPrice(1e-5, { usd: true })).toBe("$0,0₄1");
    expect(formatTokenPrice(1e-4, { usd: true })).toBe("$0,0₃1");
    expect(formatTokenPrice(1e-3, { usd: true })).toBe("$0,001");
    expect(formatTokenPrice(1e-2, { usd: true })).toBe("$0,010");
    expect(formatTokenPrice(1e-1, { usd: true })).toBe("$0,100");
    expect(formatTokenPrice(1, { usd: true })).toBe("$1,00");
    expect(formatTokenPrice(1e-6, { usd: false })).toBe("0,0₅1 SOL");

    // Acarreos por redondeo entre órdenes de magnitud
    expect(formatTokenPrice(0.000009996, { usd: true })).toBe("$0,0₄1");
    expect(formatTokenPrice(0.00009996, { usd: true })).toBe("$0,0₃1");
    expect(formatTokenPrice(0.0009996, { usd: true })).toBe("$0,001");
    expect(formatTokenPrice(0.009999, { usd: true })).toBe("$0,010");
    expect(formatTokenPrice(0.000009996, { usd: false })).toBe("0,0₄1 SOL");
    expect(formatTokenPrice(0, { usd: true })).toBe("$0");
    expect(formatTokenPrice(0, { usd: false })).toBe("0 SOL");
  });

  it("computeSeriesPriceFormat configura minMove y precision suficientes para microprecios", () => {
    const pf = computeSeriesPriceFormat("price", 1.5e-6, 1.8e-6);
    expect(pf.precision).toBeGreaterThanOrEqual(8);
    expect(pf.minMove).toBeLessThanOrEqual(1e-8);
    const pfMc = computeSeriesPriceFormat("mc", 1500, 1800);
    expect(pfMc.precision).toBe(2);
    expect(pfMc.minMove).toBe(0.01);
  });

  it("mcToValue convierte a MCap o Precio y devuelve NaN en Precio si falta supply válida", () => {
    const mcLamports = 30 * 1e9;
    expect(mcToValue(mcLamports, { metric: "mc", solUsd: 200, supplyTokens: 1e9 })).toBeCloseTo(6000, 6);
    expect(mcToValue(mcLamports, { metric: "price", solUsd: 200, supplyTokens: 1e9 })).toBeCloseTo(0.000006, 10);
    expect(mcToValue(mcLamports, { metric: "price", solUsd: null, supplyTokens: 1e9 })).toBeCloseTo(3e-8, 12);
    // Sin supply válido nunca devuelve capitalización disfrazada de precio
    expect(Number.isNaN(mcToValue(mcLamports, { metric: "price", solUsd: 200, supplyTokens: 0 }))).toBe(true);
    expect(Number.isNaN(mcToValue(mcLamports, { metric: "price", solUsd: 200, supplyTokens: -1 }))).toBe(true);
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

describe("v0.8.0 · seguridad del asistente y regresiones de edición múltiple", () => {
  it("regresión rango -> custom: bulkSetAmount conserva lamports efectivos exactos (sin fixedAmount ni amounts obsoletos ni perder decimales)", () => {
    // Reproducción exacta de Codex: rango 0,1..0,9, fixedAmount 0,2, snipes a,b,c, amounts obsoletos, solo b seleccionada
    const d: DraftBulkLike = {
      launchMode: "pro",
      amountMode: "range",
      fixedAmount: "0,2",
      rangeMin: "0,1",
      rangeMax: "0,9",
      devWalletId: "w-dev",
      devBuy: "0,5",
      bundle: ["w-b0"],
      plan: ["a", "b", "c"],
      amounts: { a: "9,99", c: "8,88" }, // obsoletos de una edición custom anterior
      sells: {},
    };
    const patch = bulkSetAmount(d, ["b"], "0,44");
    expect(patch.amountMode).toBe("custom");
    // bundle[0]: i=0 -> 0,1 SOL; plan[0] (a): i=0 -> 0,1 SOL; plan[2] (c): i=2 -> 0,1 + (0,8 * 74 / 100) = 0,692 SOL
    expect(patch.amounts?.["w-b0"]).toBe("0,1");
    expect(patch.amounts?.["a"]).toBe("0,1");
    expect(patch.amounts?.["b"]).toBe("0,44");
    expect(patch.amounts?.["c"]).toBe("0,692");

    // Decimales de precisión fina (> 4 decimales) no se truncan ni redondean
    expect(exactSolText(123_456_789n)).toBe("0,123456789");
    const fine: DraftBulkLike = {
      ...d,
      rangeMin: "0,123456",
      rangeMax: "0,223456",
      bundle: [],
      plan: ["a", "b"],
      amounts: {},
    };
    const finePatch = bulkSetAmount(fine, ["a"], "0,5");
    // b es i=1 -> 123_456_000 + (100_000_000 * 37 / 100) = 160_456_000 lamports = 0,160456 SOL exactos
    expect(finePatch.amounts?.["b"]).toBe("0,160456");
  });

  it("regresión bundle lleno: bulkAssignRole rechaza lote completo con aviso sin quitar de plan, y preserva orden e idempotencia", () => {
    const full: DraftBulkLike = {
      launchMode: "quick",
      amountMode: "fixed",
      fixedAmount: "0,2",
      rangeMin: "0,1",
      rangeMax: "0,3",
      devWalletId: "w-dev",
      devBuy: "0,5",
      bundle: ["1", "2", "3", "4"],
      plan: ["a", "b", "c"],
      sells: {},
    };
    // Bundle lleno: intentar mover "a" a bundle rechaza el lote entero y deja plan intacto
    const rej = bulkAssignRole(full, ["a"], "bundle");
    expect(rej.ok).toBe(false);
    expect(rej.error).toMatch(/lleno/i);
    expect(rej.patch).toEqual({});

    // Bundle con 1 plaza: enviar [1, a] (donde 1 ya está en bundle) es idempotente y preserva el orden [1,2,3,a]
    const almost: DraftBulkLike = { ...full, bundle: ["1", "2", "3"] };
    const okPartial = bulkAssignRole(almost, ["1", "a"], "bundle");
    expect(okPartial.ok).toBe(true);
    expect(okPartial.patch.bundle).toEqual(["1", "2", "3", "a"]);
    expect(okPartial.patch.plan).toEqual(["b", "c"]);

    // Bundle con 1 plaza: enviar [a, b] (2 nuevas) rechaza el lote completo
    const rejTwo = bulkAssignRole(almost, ["a", "b"], "bundle");
    expect(rejTwo.ok).toBe(false);
    expect(rejTwo.error).toMatch(/1 plaza/);
    expect(rejTwo.patch).toEqual({});
  });

  it("regresión ventas latentes: quitar papel desactiva sells[id].on y reasignar no revive venta; mover bundle<->snipe conserva venta activa; devSell intacta", () => {
    const devSell = { on: true, by: "time" as const, ms: "10000", mcK: "50", pct: "50" };
    let d: DraftBulkLike = {
      launchMode: "pro",
      amountMode: "fixed",
      fixedAmount: "0,1",
      rangeMin: "0,1",
      rangeMax: "0,3",
      devWalletId: "w-dev",
      devBuy: "0,5",
      bundle: ["w-b1"],
      plan: ["w-s1", "w-s2"],
      sells: {
        "w-b1": { on: true, by: "time", ms: "15000", mcK: "50", pct: "80" },
        "w-s1": { on: true, by: "time", ms: "20000", mcK: "50", pct: "100" },
      },
      devSell,
    };

    // Mover w-b1 a snipe conserva su venta activa
    const moveRes = bulkAssignRole(d, ["w-b1"], "snipe");
    expect(moveRes.ok).toBe(true);
    d = { ...d, ...moveRes.patch };
    expect(d.sells?.["w-b1"]?.on).toBe(true);

    // Quitar papel a w-s1 (y pasar w-dev intentando tocarla) desactiva sells['w-s1'].on pero NO toca devSell
    const rmRes = bulkAssignRole(d, ["w-dev", "w-s1"], "none");
    expect(rmRes.ok).toBe(true);
    d = { ...d, ...rmRes.patch };
    expect(d.devWalletId).toBe("w-dev");
    expect(d.devSell).toEqual(devSell);
    expect(d.sells?.["w-s1"]?.on).toBe(false);

    // Reasignar w-s1 a snipe NO revive la venta latente
    const reAdd = bulkAssignRole(d, ["w-s1"], "snipe");
    d = { ...d, ...reAdd.patch };
    expect(d.sells?.["w-s1"]?.on).toBe(false);

    // También clearLatentSells para fila individual nunca toca devSell
    expect(clearLatentSells(d, ["w-dev"])).toBeUndefined();

    // bulkSetDelay y bulkApplySell protegen dev y no activan ventas no pedidas
    d = { ...d, ...bulkSetDelay(d, ["w-dev", "w-s2"], "750") };
    expect(d.delaysMs?.["w-dev"]).toBeUndefined();
    expect(d.sells?.["w-s2"]).toBeUndefined();

    d = { ...d, ...bulkApplySell(d, ["w-dev", "w-s2"], { by: "mc", ms: "30000", mcK: "80", pct: "60" }) };
    expect(d.devSell).toEqual(devSell);
    expect(d.sells?.["w-dev"]).toBeUndefined();
    expect(d.sells?.["w-s2"]?.on).toBe(true);

    d = { ...d, ...bulkClearSell(d, ["w-dev", "w-s2"]) };
    expect(d.devSell).toEqual(devSell);
    expect(d.sells?.["w-s2"]?.on).toBe(false);
  });

  it("regresión ronda 2 · borrador antiguo con ventas latentes (z fuera de plan/bundle): alta por lote, fila y allToSnipe las limpia sin tocar devSell ni ventas activas", () => {
    const devSell = { on: true, by: "time" as const, ms: "10000", mcK: "50", pct: "50" };
    const base: DraftBulkLike = {
      launchMode: "pro",
      amountMode: "fixed",
      fixedAmount: "0,1",
      rangeMin: "0,1",
      rangeMax: "0,3",
      devWalletId: "w-dev",
      devBuy: "0,5",
      bundle: ["w-b1"],
      plan: ["w-s1"],
      sells: {
        "w-b1": { on: true, by: "time", ms: "12000", mcK: "50", pct: "80" },
        "w-s1": { on: true, by: "time", ms: "15000", mcK: "50", pct: "90" },
        // Borrador antiguo: z está fuera de plan y bundle pero conserva sells.z.on = true
        z: { on: true, by: "time", ms: "20000", mcK: "50", pct: "100" },
        z2: { on: true, by: "mc", ms: "20000", mcK: "60", pct: "75" },
      },
      devSell,
    };

    // 1) Alta por lote a snipe limpia sells.z.on y conserva sells de w-b1 (activa que cambia de bundle a snipe) y devSell
    const rBulkSnipe = bulkAssignRole(base, ["w-dev", "w-b1", "z"], "snipe");
    expect(rBulkSnipe.ok).toBe(true);
    const d1 = { ...base, ...rBulkSnipe.patch };
    expect(d1.plan).toEqual(["w-s1", "w-b1", "z"]);
    expect(d1.sells?.z?.on).toBe(false);
    expect(d1.sells?.["w-b1"]?.on).toBe(true);
    expect(d1.devSell).toEqual(devSell);

    // 2) Alta por lote a bundle limpia sells.z.on y conserva sells de w-s1 (snipe -> bundle)
    const rBulkBundle = bulkAssignRole(base, ["w-s1", "z"], "bundle");
    expect(rBulkBundle.ok).toBe(true);
    const d2 = { ...base, ...rBulkBundle.patch };
    expect(d2.bundle).toEqual(["w-b1", "w-s1", "z"]);
    expect(d2.sells?.z?.on).toBe(false);
    expect(d2.sells?.["w-s1"]?.on).toBe(true);
    expect(d2.devSell).toEqual(devSell);

    // 3) Flujo allToSnipe (todas las sin rol -> snipe): limpia z y z2 sin tocar activas ni devSell
    const rAll = bulkAssignRole(base, ["z", "z2"], "snipe");
    expect(rAll.ok).toBe(true);
    const d3 = { ...base, ...rAll.patch };
    expect(d3.sells?.z?.on).toBe(false);
    expect(d3.sells?.z2?.on).toBe(false);
    expect(d3.sells?.["w-b1"]?.on).toBe(true);
    expect(d3.sells?.["w-s1"]?.on).toBe(true);
    expect(d3.devSell).toEqual(devSell);

    // 4) Alta por fila (assignWalletRole): z (none -> snipe / bundle) limpia sells.z.on; w-b1 (bundle -> snipe) la conserva
    const dRowSnipe = { ...base, ...assignWalletRole(base, "z", "snipe") };
    expect(dRowSnipe.plan).toContain("z");
    expect(dRowSnipe.sells?.z?.on).toBe(false);
    expect(dRowSnipe.devSell).toEqual(devSell);

    const dRowSwap = { ...base, ...assignWalletRole(base, "w-b1", "snipe") };
    expect(dRowSwap.sells?.["w-b1"]?.on).toBe(true);
  });

  it("regresión ronda 2 · cambiar dev desde el selector desactiva devSell anterior y evita que ventas de snipe reaparezcan al pasar por dev", () => {
    const devSell = { on: true, by: "time" as const, ms: "10000", mcK: "50", pct: "50" };
    let d: DraftBulkLike = {
      launchMode: "pro",
      amountMode: "fixed",
      fixedAmount: "0,1",
      rangeMin: "0,1",
      rangeMax: "0,3",
      devWalletId: "w-dev1",
      devBuy: "0,5",
      bundle: ["w-b1"],
      plan: ["w-s1"],
      sells: {
        "w-b1": { on: true, by: "time", ms: "12000", mcK: "50", pct: "80" },
        "w-s1": { on: true, by: "time", ms: "15000", mcK: "50", pct: "90" },
      },
      devSell,
    };

    // 1) Promover w-s1 a dev: la devSell activa de w-dev1 NO pasa a w-s1, y la venta de snipe de w-s1 se desactiva
    d = { ...d, ...assignWalletRole(d, "w-s1", "dev") };
    expect(d.devWalletId).toBe("w-s1");
    expect(d.plan).not.toContain("w-s1");
    expect(d.devSell?.on).toBe(false);
    expect(d.sells?.["w-s1"]?.on).toBe(false);
    // La venta explícita de w-b1 no se ve afectada
    expect(d.sells?.["w-b1"]?.on).toBe(true);

    // 2) Devolver w-s1 a snipe (dev -> snipe) NO revive su antigua venta de snipe
    d = { ...d, ...assignWalletRole(d, "w-s1", "snipe") };
    expect(d.devWalletId).toBe("");
    expect(d.plan).toContain("w-s1");
    expect(d.sells?.["w-s1"]?.on).toBe(false);

    // 3) Si w-dev1 vuelve a ser dev con devSell activa y se quita (dev -> none), devSell se apaga y no pasa al elegir w-dev2
    d = { ...d, devWalletId: "w-dev1", devSell };
    d = { ...d, ...assignWalletRole(d, "w-dev1", "none") };
    expect(d.devWalletId).toBe("");
    expect(d.devSell?.on).toBe(false);
    d = { ...d, ...assignWalletRole(d, "w-dev2", "dev") };
    expect(d.devWalletId).toBe("w-dev2");
    expect(d.devSell?.on).toBe(false);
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

  const openApps: { app: { close: () => Promise<unknown> } }[] = [];
  afterEach(async () => {
    while (openApps.length) await openApps.pop()!.app.close();
  });

  it("Trading registra quotedAt al construir (antes de esperar el envío) y no atribuye cotización nueva a una tx previa al reanudar", async () => {
    const a = await makeApp();
    openApps.push(a);
    const ws = (await a.call("POST", "/api/wallets", { count: 1 })).json.wallets;
    const wId = ws[0].id as string;
    await a.call("POST", "/api/dev/airdrop", { walletIds: [wId], sol: 5 });

    // Crear un token en el mock para tener un mint válido
    const chain = a.ctx.chain.get();
    const origBuildBuy = chain.adapter.buildBuyTx.bind(chain.adapter);
    const origSend = chain.sender.send.bind(chain.sender);
    const fakeMint = "So11111111111111111111111111111111111111112";
    chain.adapter.tokenInfo = async () =>
      ({
        mint: fakeMint,
        tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        decimals: 6,
        venue: "curve",
        mayhem: false,
        complete: false,
        creator: ws[0].address,
        priceLamports: 30n,
        solReserves: 30_000_000_000n,
        tokenReserves: 1_000_000_000_000_000n,
        supply: 1_000_000_000_000_000n,
        marketCapLamports: 30_000_000_000n,
        progressPct: 5,
      }) as unknown as Awaited<ReturnType<typeof chain.adapter.tokenInfo>>;
    chain.adapter.tradeAccountsRent = async () => 0n;

    // 1) quotedAt se captura justo tras build(), antes de que sender.send tarde 45 ms y falle con 6002
    let buildDoneAt = 0;
    let sendDoneAt = 0;
    let buildCall = 0;
    chain.adapter.buildBuyTx = async (p) => {
      buildCall++;
      const out = {
        kind: "buy" as const,
        payer: p.user,
        signers: [p.user],
        payload: {},
        quote: {
          side: "buy" as const,
          venue: "curve" as const,
          amountIn: p.lamports,
          amountOut: 1_000_000n,
          limit: p.lamports + p.lamports / 2n,
          slippagePct: p.slippagePct,
          priceImpactPct: 0.1,
          marketCapLamports: buildCall === 1 ? 31_000_000_000n : buildCall === 2 ? 42_000_000_000n : 99_000_000_000n,
          graduationPct: 5,
          complete: false,
        },
      };
      buildDoneAt = Date.now();
      return out;
    };
    chain.sender.send = async () => {
      await new Promise((r) => setTimeout(r, 45));
      sendDoneAt = Date.now();
      return { status: "failed", code: "SLIPPAGE", message: "Slippage excedido (6002 · TooMuchSolRequired)" };
    };

    const order1Id = randomUUID();
    const r1 = await a.call("POST", "/api/trade", { id: order1Id, mint: fakeMint, side: "buy", walletIds: [wId], lamportsEach: "50000000", slippagePct: 50 });
    expect(r1.status).toBe(200);
    // Esperar a que termine la orden asíncrona
    let view1 = (await a.call("GET", `/api/trade/${order1Id}`)).json;
    for (let i = 0; i < 40 && view1.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view1 = (await a.call("GET", `/api/trade/${order1Id}`)).json;
    }
    expect(view1.status).toBe("FAILED");
    const diag1 = view1.items[0].diagnostic;
    expect(diag1).toBeTruthy();
    expect(diag1.programCode).toBe(6002);
    expect(diag1.marketCapLamports).toBe("31000000000");
    expect(diag1.quotedAt).toBeGreaterThanOrEqual(buildDoneAt - 5);
    expect(diag1.quotedAt).toBeLessThan(sendDoneAt - 20);

    // 2) Al reanudar una orden con tx ya registrada (SENT, misma firma), NO se atribuye la cotización nueva (99 SOL) a la tx antigua
    const order2Id = randomUUID();
    const oldSig = "5OldTxSig111111111111111111111111111111111111111111";
    let sendCount = 0;
    chain.sender.send = async (_tx, opts) => {
      sendCount++;
      if (sendCount === 1) {
        a.ctx.db().prepare("INSERT INTO tx (idempotency_key, user_id, kind, status, signature, payer, created_at, updated_at) VALUES (?, ?, 'buy', 'SENT', ?, ?, ?, ?)").run(opts.idempotencyKey, a.ctx.uid, oldSig, ws[0].address, Date.now(), Date.now());
        return { status: "pending", signature: oldSig, message: "Confirmación pendiente del envío anterior." };
      }
      return { status: "failed", code: "SIMULATION_FAILED", signature: oldSig, message: "La transacción anterior falló en la cadena." };
    };
    await a.call("POST", "/api/trade", { id: order2Id, mint: fakeMint, side: "buy", walletIds: [wId], lamportsEach: "50000000", slippagePct: 50 });
    let view2 = (await a.call("GET", `/api/trade/${order2Id}`)).json;
    for (let i = 0; i < 40 && view2.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view2 = (await a.call("GET", `/api/trade/${order2Id}`)).json;
    }
    expect(view2.status).toBe("PAUSED");
    expect(view2.items[0].signature).toBe(oldSig);
    // Simular reinicio de servidor limpiando diagnósticos en memoria antes de reanudar
    (a.ctx.trading as unknown as { diagnostics: Map<string, unknown> }).diagnostics.clear();
    await a.call("POST", `/api/trade/${order2Id}/resume`);
    view2 = (await a.call("GET", `/api/trade/${order2Id}`)).json;
    for (let i = 0; i < 40 && view2.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view2 = (await a.call("GET", `/api/trade/${order2Id}`)).json;
    }
    expect(view2.status).toBe("FAILED");
    const diag2 = view2.items[0].diagnostic;
    expect(diag2.code).toBe("SIMULATION_FAILED");
    // Al reanudar tras reinicio con persistencia, conserva la cotización original (42 SOL) y NUNCA atribuye la nueva (99 SOL)
    expect(diag2.marketCapLamports).toBe("42000000000");
    expect(diag2.marketCapLamports).not.toBe("99000000000");

    // Y si tampoco existe registro persistido (historial anterior sin informe), nunca atribuye la cotización nueva
    const order3Id = randomUUID();
    const oldSig3 = "5OldTxSig333333333333333333333333333333333333333333";
    let sendCount3 = 0;
    chain.sender.send = async (_tx, opts) => {
      sendCount3++;
      if (sendCount3 === 1) {
        a.ctx.db().prepare("INSERT INTO tx (idempotency_key, user_id, kind, status, signature, payer, created_at, updated_at) VALUES (?, ?, 'buy', 'SENT', ?, ?, ?, ?)").run(opts.idempotencyKey, a.ctx.uid, oldSig3, ws[0].address, Date.now(), Date.now());
        return { status: "pending", signature: oldSig3, message: "Confirmación pendiente del envío anterior." };
      }
      return { status: "failed", code: "SIMULATION_FAILED", signature: oldSig3, message: "La transacción anterior falló en la cadena." };
    };
    await a.call("POST", "/api/trade", { id: order3Id, mint: fakeMint, side: "buy", walletIds: [wId], lamportsEach: "50000000", slippagePct: 50 });
    let view3 = (await a.call("GET", `/api/trade/${order3Id}`)).json;
    for (let i = 0; i < 40 && view3.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view3 = (await a.call("GET", `/api/trade/${order3Id}`)).json;
    }
    (a.ctx.trading as unknown as { diagnostics: Map<string, unknown> }).diagnostics.clear();
    a.ctx.db().prepare("DELETE FROM kv WHERE key = ?").run(`exec-report:${a.ctx.uid}:order:${order3Id}`);
    await a.call("POST", `/api/trade/${order3Id}/resume`);
    view3 = (await a.call("GET", `/api/trade/${order3Id}`)).json;
    for (let i = 0; i < 40 && view3.status === "RUNNING"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view3 = (await a.call("GET", `/api/trade/${order3Id}`)).json;
    }
    const diag3 = view3.items[0].diagnostic;
    expect(diag3.code).toBe("SIMULATION_FAILED");
    expect(diag3.marketCapLamports).toBeUndefined();
    expect(diag3.quotedAt).toBeUndefined();
    expect(diag3.expectedOut).toBeUndefined();

    chain.adapter.buildBuyTx = origBuildBuy;
    chain.sender.send = origSend;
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

describe("v0.8.0 · gráfico Live (encuadre deliberado tipo Axiom/GMGN) e Instant Trade (resize, plegado y ajustes reales)", () => {
  it("computeLiveRange ofrece velas finas tipo Axiom/GMGN: 5-7 px (cuerpo 3-5 px) en escaso y 2-4 px en historial largo sin tope de 115", () => {
    expect(LIVE_DEFAULT_BAR_SPACING).toBeGreaterThanOrEqual(5);
    expect(LIVE_DEFAULT_BAR_SPACING).toBeLessThanOrEqual(7);
    expect(LIVE_MIN_BAR_SPACING).toBeLessThanOrEqual(1.5);
    expect(LIVE_MAX_BAR_SPACING).toBeLessThanOrEqual(16);

    // 1) Lanzamiento escaso (5 y 13 velas) a 1280 (~860 px) y 1920 (~1240 px):
    // centros estrictamente entre 5 y 7 px, cuerpos entre 3 y 5 px, sin tope de 115 slots y sin agrandar para llenar
    for (const widthPx of [860, 1240]) {
      for (const dataCount of [5, 13]) {
        const r = computeLiveRange({ dataCount, total: dataCount + 6, widthPx, mode: "fresh" });
        const span = r.to - r.from;
        const spacing = widthPx / span;
        const bodyPx = estimateLiveCandleBodyPx(spacing, 1);
        expect(span).toBeGreaterThan(120); // sin el antiguo tope de 115
        expect(spacing).toBeGreaterThanOrEqual(5);
        expect(spacing).toBeLessThanOrEqual(7);
        expect(bodyPx).toBeGreaterThanOrEqual(3);
        expect(bodyPx).toBeLessThanOrEqual(5);
        // Margen de avance derecho útil (20-32 %) y velas no pegadas al borde izquierdo
        const lastPos = (dataCount - 1 - r.from) / span;
        expect(lastPos).toBeGreaterThan(0.55);
        expect(lastPos).toBeLessThan(0.84);
      }
    }

    // 2) Historial largo (150, 260 y 400 velas) en modo recent y Todo:
    // centros entre 2 y 4 px (cuerpos 1-3 px), mostrando cientos de velas finas sin tope de 115
    for (const widthPx of [860, 1240]) {
      for (const dataCount of [150, 260, 400]) {
        const recent = computeLiveRange({ dataCount, total: dataCount, widthPx, mode: "recent" });
        const recentSpan = recent.to - recent.from;
        const recentSpacing = widthPx / recentSpan;
        expect(recentSpan).toBeGreaterThan(180);
        expect(recentSpacing).toBeGreaterThanOrEqual(2);
        expect(recentSpacing).toBeLessThanOrEqual(4);
        expect(estimateLiveCandleBodyPx(recentSpacing, 1)).toBeLessThanOrEqual(3);

        const whole = computeLiveRange({ dataCount, total: dataCount, widthPx, mode: "whole" });
        const wholeSpan = whole.to - whole.from;
        const wholeSpacing = widthPx / wholeSpan;
        expect(wholeSpan).toBeGreaterThan(160);
        expect(wholeSpacing).toBeGreaterThanOrEqual(LIVE_MIN_BAR_SPACING);
        expect(wholeSpacing).toBeLessThanOrEqual(4);
      }
    }

    // 3) Con huecos largos de reloj inactivo (13 velas reales + 120 s sin trades),
    // las velas reales conservan espaciado fino 5-7 px y siguen visibles en zona útil
    const idle = computeLiveRange({ dataCount: 13, total: 133, widthPx: 860, mode: "fresh" });
    const idleSpan = idle.to - idle.from;
    const idleSpacing = 860 / idleSpan;
    expect(idleSpacing).toBeGreaterThanOrEqual(5);
    expect(idleSpacing).toBeLessThanOrEqual(7);
    const firstRealPos = (0 - idle.from) / idleSpan;
    const lastRealPos = (12 - idle.from) / idleSpan;
    expect(firstRealPos).toBeGreaterThan(0.45);
    expect(lastRealPos).toBeGreaterThan(0.55);
    expect(lastRealPos).toBeLessThan(0.84);

    // 4) canShowAxisLabel evita colisiones de etiquetas próximas en el eje derecho
    expect(canShowAxisLabel(0.00000176, [0.00000175], 2e-7)).toBe(false);
    expect(canShowAxisLabel(0.00000162, [0.00000176], 2e-7)).toBe(true);
  });

  it("Instant Trade prefs: compatibilidad con formato antiguo (desecha opacity/blur), clamp con uiZoom 1.14 y resize por bordes", () => {
    const migrated = parseInstantPrefs({ x: 180, y: 120, opacity: 0.65, blur: 24, min: false });
    expect(migrated).toEqual({ x: 180, y: 120, w: INSTANT_DEFAULT_W, h: INSTANT_DEFAULT_H, min: false, walletsOpen: true, degen: false });
    // el modo degen solo lo enciende el usuario, y se conserva
    expect(parseInstantPrefs({ degen: "sí" }).degen).toBe(false);
    expect(parseInstantPrefs(JSON.parse(serializeInstantPrefs({ ...migrated, degen: true }))).degen).toBe(true);
    const rawJson = serializeInstantPrefs(migrated);
    expect(rawJson).not.toContain("opacity");
    expect(rawJson).not.toContain("blur");

    // Clamp a 1920x1080 con zoom 1.14 (viewport lógico ~1684x947) y a 1024x768 con zoom 1
    const c1920 = clampInstantRect({ x: 2000, y: 1500, w: 420, h: 520 }, { width: 1920, height: 1080, zoom: 1.14, min: false });
    expect(c1920.x + c1920.w).toBeLessThanOrEqual(Math.ceil(1920 / 1.14));
    expect(c1920.y + c1920.h).toBeLessThanOrEqual(Math.ceil(1080 / 1.14) - 30);

    const c1024 = clampInstantRect({ x: 900, y: 700, w: 600, h: 900 }, { width: 1024, height: 768, zoom: 1, min: false });
    expect(c1024.w).toBeLessThanOrEqual(560);
    expect(c1024.x + c1024.w).toBeLessThanOrEqual(1024);
    expect(c1024.y + c1024.h).toBeLessThanOrEqual(768 - 30);

    // Ajustes abiertos estando minimizado en esquina inferior derecha se mantienen dentro de pantalla
    const cMinSettings = clampInstantRect({ x: 1050, y: 670, w: 336, h: 492 }, { width: 1280, height: 720, zoom: 1, min: true, settingsOpen: true });
    expect(cMinSettings.x + 336).toBeLessThanOrEqual(1280);
    expect(cMinSettings.y + 400).toBeLessThanOrEqual(720 - 30);

    // Resize por borde oeste fija el borde derecho; resize mínimo respeta INSTANT_MIN_W/H
    const rWest = resizeInstantRect({ x: 500, y: 100, w: 340, h: 460 }, "w", -60, 0, { width: 1280, height: 720, zoom: 1 });
    expect(rWest.x + rWest.w).toBe(840);
    expect(rWest.w).toBe(400);

    const rSmall = resizeInstantRect({ x: 100, y: 100, w: 340, h: 460 }, "se", -400, -400, { width: 1280, height: 720, zoom: 1 });
    expect(rSmall.w).toBe(INSTANT_MIN_W);
    expect(rSmall.h).toBe(INSTANT_MIN_H);
  });

  it("Instant Trade ajustes personales: valida límites reales y solo construye parche con claves personales modificadas", () => {
    const baseline = { slippageBuyPct: 50, slippageSellPct: 50, priorityFeeSol: 0.0001, jitoTipSol: 0.001, jitoEnabled: true };
    const ok = validateInstantTradingDraft({ buy: "37,5", sell: "50", prio: "0,00025", jitoTip: "0,002", presets: ["0,07", "0,1", "0,25", "0,5"] }, true);
    expect(ok.valid).toBe(true);
    const patch = buildPersonalSettingsPatch(baseline, ok.parsed);
    expect(patch).toEqual({ slippageBuyPct: 37.5, priorityFeeSol: 0.00025, jitoTipSol: 0.002 });
    expect("slippageSellPct" in patch).toBe(false);
    expect("jitoEnabled" in patch).toBe(false);
    expect("jitoBundleTipSol" in patch).toBe(false);

    // Con Jito activo rechaza propina 0; con Jito apagado acepta 0; rechaza slippage > 100 y priority > 0,1
    const badJitoOn = validateInstantTradingDraft({ buy: "50", sell: "50", prio: "0,0001", jitoTip: "0", presets: ["0,05", "0,1", "0,25", "0,5"] }, true);
    expect(badJitoOn.valid).toBe(false);
    expect(badJitoOn.errors.jitoTip).toBeTruthy();

    const okJitoOff = validateInstantTradingDraft({ buy: "50", sell: "50", prio: "0,0001", jitoTip: "0", presets: ["0,05", "0,1", "0,25", "0,5"] }, false);
    expect(okJitoOff.valid).toBe(true);

    const badLimits = validateInstantTradingDraft({ buy: "101", sell: "0", prio: "0,2", jitoTip: "2", presets: ["0", "0,1", "-1", "0,5"] }, false);
    expect(badLimits.valid).toBe(false);
    expect(badLimits.errors.buy).toBeTruthy();
    expect(badLimits.errors.sell).toBeTruthy();
    expect(badLimits.errors.prio).toBeTruthy();
    expect(badLimits.errors.jitoTip).toBeTruthy();
    expect(badLimits.errors.presets[0]).toBeTruthy();
    expect(badLimits.errors.presets[2]).toBeTruthy();
  });

  it("Instant Trade ronda 1: crecimiento natural desde anclaje inicial (nw/teclado) y reencaje por altura real", () => {
    // Anclaje por defecto abajo a la derecha a 1280x720: (932, 190, 336, 492)
    const start = { x: 932, y: 190, w: 336, h: 492 };
    const vp1280 = { width: 1280, height: 720, zoom: 1 };
    expect(choosePrimaryResizeCorner(start, vp1280)).toBe("nw");
    expect(choosePrimaryResizeCorner({ x: 80, y: 190, w: 336, h: 492 }, vp1280)).toBe("ne");
    expect(choosePrimaryResizeCorner({ x: 932, y: 118, w: 336, h: 300 }, vp1280)).toBe("sw");

    // Arrastrar esquina superior izquierda (-120, -80) crece hacia el espacio libre manteniendo borde derecho e inferior
    const grown = resizeInstantRect(start, "nw", -120, -80, vp1280);
    expect(grown.w).toBe(456);
    expect(grown.h).toBe(572);
    expect(grown.x + grown.w).toBe(start.x + start.w);
    expect(grown.y + grown.h).toBe(start.y + start.h);

    // Arrastrar borde superior e izquierdo también crece desde el anclaje inicial
    const grownNorth = resizeInstantRect(start, "n", 0, -60, vp1280);
    expect(grownNorth.h).toBe(552);
    expect(grownNorth.y + grownNorth.h).toBe(start.y + start.h);

    // Teclado (flechas) permite crecer directamente desde el anclaje por defecto sin desplazar antes
    const kb = keyboardResizeInstantRect(start, { dw: 24, dh: 24 }, vp1280);
    expect(kb.w).toBe(360);
    expect(kb.h).toBe(516);
    expect(kb.x + kb.w).toBeLessThanOrEqual(1280 - 8);
    expect(kb.y + kb.h).toBeLessThanOrEqual(720 - 34);

    // Reencaje por altura real medida: de loader (218 px) a formulario + errores (450 px) en posición custom abajo
    const customBottom = { x: 860, y: 640, w: 336, h: 492 };
    const fitLoader = clampInstantRect(customBottom, { ...vp1280, min: true, settingsOpen: true, actualWidth: 336, actualHeight: 218 });
    expect(fitLoader.y + 218).toBeLessThanOrEqual(720 - 34);
    const fitExpanded = clampInstantRect(fitLoader, { ...vp1280, min: true, settingsOpen: true, actualWidth: 336, actualHeight: 450 });
    expect(fitExpanded.y + 450).toBeLessThanOrEqual(720 - 34);
    expect(fitExpanded.y).toBeLessThan(fitLoader.y);
  });

  it("Instant Trade ronda 1: validación decimal estricta compartida (rechaza hex/exponente/sub-lamport y formatea 1e-7)", () => {
    // presetLamports rechaza hex, exponentes, >9 decimales, cero y desbordamiento
    expect(Number.isNaN(presetLamports("0x10"))).toBe(true);
    expect(Number.isNaN(presetLamports("1e3"))).toBe(true);
    expect(Number.isNaN(presetLamports("1e-5"))).toBe(true);
    expect(Number.isNaN(presetLamports("0,0000000001"))).toBe(true);
    expect(Number.isNaN(presetLamports("0.0000000001"))).toBe(true);
    expect(Number.isNaN(presetLamports("0"))).toBe(true);
    expect(Number.isNaN(presetLamports("-0,1"))).toBe(true);
    expect(Number.isNaN(presetLamports("99999999999"))).toBe(true);

    // Acepta decimales simples hasta 9 decimales exactos sin topes arbitrarios
    expect(presetLamports("0,000000001")).toBe(1);
    expect(presetLamports("0.05")).toBe(50_000_000);
    expect(presetLamports("0,25")).toBe(250_000_000);
    expect(presetLamports("5000")).toBe(5_000_000_000_000);

    // validateInstantTradingDraft rechaza hex/exponente/sub-lamport en presets, slippage y fees
    const badPresets = validateInstantTradingDraft(
      { buy: "50", sell: "50", prio: "0,0001", jitoTip: "0,001", presets: ["0x10", "1e3", "0,0000000001", "0,5"] },
      true,
    );
    expect(badPresets.valid).toBe(false);
    expect(badPresets.errors.presets[0]).toBeTruthy();
    expect(badPresets.errors.presets[1]).toBeTruthy();
    expect(badPresets.errors.presets[2]).toBeTruthy();
    expect(badPresets.errors.presets[3]).toBeNull();

    const badSciFees = validateInstantTradingDraft(
      { buy: "1e1", sell: "0x10", prio: "1e-5", jitoTip: "1e-3", presets: ["0,05", "0,1", "0,25", "0,5"] },
      true,
    );
    expect(badSciFees.valid).toBe(false);
    expect(badSciFees.errors.buy).toBeTruthy();
    expect(badSciFees.errors.sell).toBeTruthy();
    expect(badSciFees.errors.prio).toBeTruthy();
    expect(badSciFees.errors.jitoTip).toBeTruthy();

    // Una fee pequeña del servidor (1e-7) se muestra en decimal válido y vuelve a validar bien
    const tinyFormatted = formatDecimalInput(1e-7);
    expect(tinyFormatted).toBe("0,0000001");
    expect(parsePlainDecimal(tinyFormatted, 9)).toBeCloseTo(1e-7, 12);
    const tinyValid = validateInstantTradingDraft(
      { buy: "50", sell: "50", prio: tinyFormatted, jitoTip: "0,001", presets: ["0,000000001", "0,1", "500", "0,5"] },
      true,
    );
    expect(tinyValid.valid).toBe(true);
    expect(tinyValid.parsed.prio).toBeCloseTo(1e-7, 12);
  });

  it("useChain: descarta sondeos antiguos fuera de orden, bloquea si falla el refresco tras PUT y recupera al sincronizar", async () => {
    resetChainSyncForTests();
    const makeStatus = (buy: number, sell: number) => ({
      slippage: { buy, sell },
      profile: "test" as const,
      mode: "mock" as const,
      healthy: true,
      host: "127.0.0.1",
      latencyMs: 5,
      usingBackup: false,
      error: null,
    });

    const pendingResolvers: Array<{ resolve: (r: Response) => void; reject: (e: Error) => void }> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve, reject) => {
          pendingResolvers.push({ resolve, reject });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      // 1) Sondeo antiguo #1 arranca antes del PUT con slippage viejo 50/50
      const oldPoll = useChain.getState().refreshStatus();
      expect(pendingResolvers.length).toBe(1);

      // 2) Comienza el guardado de ajustes -> settingsPending pasa a true (bloquea todo useLiveSlippage)
      useChain.getState().beginSettingsSave();
      expect(useChain.getState().settingsPending).toBe(true);
      expect(useChain.getState().settingsRefreshFailed).toBe(false);

      // 3) Tras PUT exitoso, arranca refreshStatusStrict #2 y resuelve con el nuevo slippage 25/40
      const strictOk = useChain.getState().refreshStatusStrict();
      expect(pendingResolvers.length).toBe(2);
      pendingResolvers[1].resolve(new Response(JSON.stringify(makeStatus(25, 40)), { status: 200 }));
      expect(await strictOk).toBe(true);
      expect(useChain.getState().settingsPending).toBe(false);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 25, sell: 40 });

      // 4) El sondeo antiguo #1 llega tarde con 50/50 -> DEBE descartarse sin pisar 25/40
      pendingResolvers[0].resolve(new Response(JSON.stringify(makeStatus(50, 50)), { status: 200 }));
      await oldPoll;
      expect(useChain.getState().status?.slippage).toEqual({ buy: 25, sell: 40 });
      expect(useChain.getState().settingsPending).toBe(false);

      // 5) Segundo guardado cuyo refresco tras PUT falla -> NO confirma éxito y mantiene bloqueo global
      useChain.getState().beginSettingsSave();
      const strictFail = useChain.getState().refreshStatusStrict();
      pendingResolvers[2].reject(new Error("network down"));
      expect(await strictFail).toBe(false);
      expect(useChain.getState().settingsPending).toBe(true);
      expect(useChain.getState().settingsRefreshFailed).toBe(true);

      // 6) Al recuperarse el siguiente sondeo normal, confirma el nuevo valor y vuelve a habilitar un clic
      const recoverPoll = useChain.getState().refreshStatus();
      pendingResolvers[3].resolve(new Response(JSON.stringify(makeStatus(33, 44)), { status: 200 }));
      await recoverPoll;
      expect(useChain.getState().settingsPending).toBe(false);
      expect(useChain.getState().settingsRefreshFailed).toBe(false);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 33, sell: 44 });

      // 7) Si el PUT falla antes de refrescar, abortSettingsSave() restaura el acceso sin perder el estado vigente
      useChain.getState().beginSettingsSave();
      expect(useChain.getState().settingsPending).toBe(true);
      useChain.getState().abortSettingsSave();
      expect(useChain.getState().settingsPending).toBe(false);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 33, sell: 44 });
    } finally {
      vi.unstubAllGlobals();
      resetChainSyncForTests();
    }
  });

  it("useChain ronda 2: bloquea sondeo que inicia y termina DURANTE PUT lento y protege contra reject tardío de refreshStatusStrict", async () => {
    resetChainSyncForTests();
    const makeStatus = (buy: number, sell: number) => ({
      slippage: { buy, sell },
      profile: "test" as const,
      mode: "mock" as const,
      healthy: true,
      host: "127.0.0.1",
      latencyMs: 5,
      usingBackup: false,
      error: null,
    });

    const pending: Array<{ resolve: (r: Response) => void; reject: (e: Error) => void }> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      // Estado inicial confirmado 50/50
      const initPoll = useChain.getState().refreshStatus();
      pending[0].resolve(new Response(JSON.stringify(makeStatus(50, 50)), { status: 200 }));
      await initPoll;
      expect(useChain.getState().status?.slippage).toEqual({ buy: 50, sell: 50 });

      // CARRERA 1: beginSettingsSave() (PUT lento en curso) + refreshStatus() iniciado y resuelto DURANTE el PUT
      const prePutInFlight = useChain.getState().refreshStatus(); // #1 iniciado justo antes del PUT
      useChain.getState().beginSettingsSave();
      expect(useChain.getState().settingsSyncPhase).toBe("writing");
      expect(useChain.getState().settingsPending).toBe(true);

      // Sondeo que arranca DURANTE el PUT: ni siquiera debe desbloquear ni aplicar 50/50
      await useChain.getState().refreshStatus();
      expect(fetchMock).toHaveBeenCalledTimes(2); // solo initPoll + prePutInFlight, no se disparó lectura pre-PUT
      expect(useChain.getState().settingsSyncPhase).toBe("writing");
      expect(useChain.getState().settingsPending).toBe(true);

      // Aunque prePutInFlight termine durante el PUT con 50/50, sigue bloqueado
      pending[1].resolve(new Response(JSON.stringify(makeStatus(50, 50)), { status: 200 }));
      await prePutInFlight;
      expect(useChain.getState().settingsSyncPhase).toBe("writing");
      expect(useChain.getState().settingsPending).toBe(true);

      // CARRERA 2: PUT termina -> refreshStatusStrict (#2) pendiente -> sondeo posterior (#3) confirma 25/40 -> #2 rechaza tarde
      const strictOld = useChain.getState().refreshStatusStrict();
      expect(useChain.getState().settingsSyncPhase).toBe("confirming");
      expect(pending.length).toBe(3); // índice 2 = strictOld

      const newerPoll = useChain.getState().refreshStatus();
      expect(pending.length).toBe(4); // índice 3 = newerPoll
      pending[3].resolve(new Response(JSON.stringify(makeStatus(25, 40)), { status: 200 }));
      await newerPoll;
      expect(useChain.getState().status?.slippage).toEqual({ buy: 25, sell: 40 });
      expect(useChain.getState().settingsSyncPhase).toBe("idle");
      expect(useChain.getState().settingsPending).toBe(false);
      expect(useChain.getState().settingsRefreshFailed).toBe(false);

      // Ahora strictOld (#2) rechaza tarde -> NO debe borrar status a null, NO debe volver a bloquear y devuelve true
      pending[2].reject(new Error("timeout tardío de strict"));
      expect(await strictOld).toBe(true);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 25, sell: 40 });
      expect(useChain.getState().settingsSyncPhase).toBe("idle");
      expect(useChain.getState().settingsPending).toBe(false);
      expect(useChain.getState().settingsRefreshFailed).toBe(false);

      // CARRERA 2b: strictOld resuelve tarde con valor viejo tras otro sondeo más nuevo -> NO pisa el valor más nuevo
      useChain.getState().beginSettingsSave();
      const strictLateOk = useChain.getState().refreshStatusStrict(); // índice 4
      const newerPoll2 = useChain.getState().refreshStatus(); // índice 5
      pending[5].resolve(new Response(JSON.stringify(makeStatus(33, 44)), { status: 200 }));
      await newerPoll2;
      pending[4].resolve(new Response(JSON.stringify(makeStatus(19, 21)), { status: 200 }));
      expect(await strictLateOk).toBe(true);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 33, sell: 44 });
      expect(useChain.getState().settingsPending).toBe(false);

      // Reintento manual (`refreshStatusStrict` tras fallo previo): conserva `settingsRefreshFailed: true` mientras intenta
      // y pasa atómicamente a `false` junto con `settingsPending` al confirmarse (para que los suscriptores detecten la recuperación).
      useChain.getState().beginSettingsSave();
      const failFirst = useChain.getState().refreshStatusStrict(); // índice 6
      pending[6].reject(new Error("offline"));
      expect(await failFirst).toBe(false);
      expect(useChain.getState().settingsRefreshFailed).toBe(true);
      let recoveredTransitions = 0;
      const unsub = useChain.subscribe((st, prev) => {
        if (prev.settingsRefreshFailed && !st.settingsRefreshFailed && !st.settingsPending) recoveredTransitions++;
      });
      const retryOk = useChain.getState().refreshStatusStrict(); // índice 7
      expect(useChain.getState().settingsRefreshFailed).toBe(true);
      pending[7].resolve(new Response(JSON.stringify(makeStatus(41, 42)), { status: 200 }));
      expect(await retryOk).toBe(true);
      unsub();
      expect(recoveredTransitions).toBe(1);
      expect(useChain.getState().status?.slippage).toEqual({ buy: 41, sell: 42 });
    } finally {
      vi.unstubAllGlobals();
      resetChainSyncForTests();
    }
  });
});
