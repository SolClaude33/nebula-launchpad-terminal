import { describe, expect, it } from "vitest";
import { DcaConfig, floorSlippageTenth, isValidSlippageStep, PutSettingsBody, solToLamportsExact } from "@nebula/shared";
import { LaunchConfig } from "../src/launches";
import { OrderInput, heldForBuy } from "../src/trading";
import { slipDown, slipUp } from "../src/chain/pumpfun";
import { settingsFor } from "../src/settings";
import { openDb } from "../src/db";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("Slippage explícito de 0,1 a 100 % en pasos de 0,1 % (resolución real del SDK)", () => {
  it.each([
    [0.1, true],
    [1.2, true],
    [1.29, false],
    [12.34, false],
    [50, true],
    [75.5, true],
    [100, true],
    [0, false],
    [0.05, false],
    [100.01, false],
    [100.1, false],
    [NaN, false],
    [Infinity, false],
  ])("valida %s -> %s en todos los flujos sin diferencia silenciosa", (s, ok) => {
    expect(isValidSlippageStep(s)).toBe(ok);
    expect(PutSettingsBody.safeParse({ slippageBuyPct: s, slippageSellPct: s }).success).toBe(ok);
    expect(LaunchConfig.safeParse({ draftId: "draft-123", name: "Test", symbol: "TEST", imageCid: "cid", devWalletId: "dev", devBuyLamports: "100000", mode: "manual", feeMode: "creator", slippagePct: s }).success).toBe(ok);
    expect(OrderInput.shape.slippagePct.safeParse(s).success).toBe(ok);
    expect(DcaConfig.shape.slippagePct.safeParse(s).success).toBe(ok);
  });

  it("floorSlippageTenth conserva compatibilidad de valores heredados sin ampliar jamás tolerancias", () => {
    expect(floorSlippageTenth(1.29)).toBe(1.2);
    expect(floorSlippageTenth(0.19)).toBe(0.1);
    expect(floorSlippageTenth(99.99)).toBe(99.9);
    expect(floorSlippageTenth(50)).toBe(50);
    expect(floorSlippageTenth(0.01)).toBe(0.1);
    expect(floorSlippageTenth(150)).toBe(100);

    const dir = mkdtempSync(join(tmpdir(), "nox-slip-compat-"));
    try {
      const db = openDb(dir);
      db.prepare("INSERT INTO app_user(id, username, pw_hash, role, created_at, updated_at) VALUES('u1', 'u1', 'h', 'user', 1, 1)").run();
      db.prepare("INSERT INTO user_setting(user_id, value) VALUES('u1', ?)").run(JSON.stringify({ slippageBuyPct: 1.29, slippageSellPct: 4.99 }));
      const eff = settingsFor(db, "u1");
      expect(eff.slippageBuyPct).toBe(1.2);
      expect(eff.slippageSellPct).toBe(4.9);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("al 100 % duplica el máximo de compra, permite cero en venta y coincide con el SDK en décimas exactas", () => {
    expect(slipUp(20_000_000n, 100)).toBe(40_000_000n);
    expect(slipDown(20_000_000n, 100)).toBe(0n);
    expect(slipUp(20_000_000n, 15)).toBe(23_000_000n);
    expect(slipDown(20_000_000n, 5)).toBe(19_000_000n);
    expect(slipUp(100_000_000n, 1.2)).toBe(101_200_000n);
    expect(slipDown(100_000_000n, 1.2)).toBe(98_800_000n);
    expect(heldForBuy(100_000_000n, "pumpswap", 1.2)).toBe(101_200_001n);
    expect(heldForBuy(100_000_000n, "curve", 1.2)).toBe(100_000_000n);
  });

  it("solToLamportsExact convierte exactamente sin hex, exponentes ni redondeo silencioso", () => {
    expect(solToLamportsExact("0,1")).toBe(100_000_000n);
    expect(solToLamportsExact("0.000000001")).toBe(1n);
    expect(solToLamportsExact("12,345678901")).toBe(12_345_678_901n);
    expect(solToLamportsExact("0", { allowZero: true })).toBe(0n);
    expect(solToLamportsExact("0")).toBeNull();
    expect(solToLamportsExact("0x10")).toBeNull();
    expect(solToLamportsExact("1e3")).toBeNull();
    expect(solToLamportsExact("0,0000000001")).toBeNull();
    expect(solToLamportsExact("-0,5")).toBeNull();
  });
});
