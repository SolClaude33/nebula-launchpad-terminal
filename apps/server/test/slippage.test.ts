import { describe, expect, it } from "vitest";
import { DcaConfig, PutSettingsBody } from "@nebula/shared";
import { LaunchConfig } from "../src/launches";
import { OrderInput } from "../src/trading";
import { slipDown, slipUp } from "../src/chain/pumpfun";

describe("Slippage explícito de 0,1 a 100 %", () => {
  it.each([0.1, 50, 75.5, 100, 0, 100.01, NaN, Infinity])("valida %s en todos los flujos", (s) => {
    const ok = s >= 0.1 && s <= 100;
    expect(PutSettingsBody.safeParse({ slippageBuyPct: s, slippageSellPct: s }).success).toBe(ok);
    expect(LaunchConfig.safeParse({ draftId: "draft-123", name: "Test", symbol: "TEST", imageCid: "cid", devWalletId: "dev", devBuyLamports: "100000", mode: "manual", feeMode: "creator", slippagePct: s }).success).toBe(ok);
    expect(OrderInput.shape.slippagePct.safeParse(s).success).toBe(ok);
    expect(DcaConfig.shape.slippagePct.safeParse(s).success).toBe(ok);
  });

  it("al 100 % duplica el máximo de compra y permite cero como mínimo de venta", () => {
    expect(slipUp(20_000_000n, 100)).toBe(40_000_000n);
    expect(slipDown(20_000_000n, 100)).toBe(0n);
    expect(slipUp(20_000_000n, 15)).toBe(23_000_000n);
    expect(slipDown(20_000_000n, 5)).toBe(19_000_000n);
  });
});
