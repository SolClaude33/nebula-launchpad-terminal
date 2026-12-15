// Gráfico del plan: `POST /launches/simulate` recorre el plan sobre una curva nueva (mock), sin otros compradores.
import { afterEach, describe, expect, it } from "vitest";
import { makeApp } from "./helpers";

type App = Awaited<ReturnType<typeof makeApp>>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.app.close();
});

const SOL = 1_000_000_000n;
const mc = (p: { mcLamports: string }) => BigInt(p.mcLamports);

describe("simulación del plan de lanzamiento", () => {
  it("dev buy en T+0, compras y ventas por tiempo en orden de hora; las ventas bajan el market cap", async () => {
    const a = await makeApp();
    apps.push(a);
    const r = await a.call("POST", "/api/launches/simulate", {
      devBuyLamports: (SOL / 2n).toString(),
      events: [
        { id: "x1", kind: "sell", of: "s1", pct: 50, at: 30_000 },
        { id: "s1", kind: "buy", lamports: (SOL / 5n).toString(), at: 300 },
        { id: "b1", kind: "buy", lamports: (SOL / 5n).toString(), at: 0 },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const pts = r.json.points as { id: string; kind: string; at: number; lamports: string; tokens: string; mcLamports: string }[];
    expect(pts.map((p) => p.id)).toEqual(["dev", "b1", "s1", "x1"]);
    expect(mc(pts[0])).toBeGreaterThan(BigInt(r.json.start.mcLamports));
    expect(mc(pts[1])).toBeGreaterThan(mc(pts[0]));
    expect(mc(pts[2])).toBeGreaterThan(mc(pts[1]));
    expect(mc(pts[3])).toBeLessThan(mc(pts[2]));
    // vende la mitad de lo que compró s1 y recibe algo menos de lo que pagó por esa mitad
    expect(BigInt(pts[3].tokens)).toBe(BigInt(pts[2].tokens) / 2n);
    expect(BigInt(pts[3].lamports)).toBeGreaterThan(0n);
    expect(BigInt(pts[3].lamports)).toBeLessThan(SOL / 10n);
    expect(r.json.final.mcLamports).toBe(pts[3].mcLamports);
    expect(r.json.skipped).toEqual([]);
  });

  it("una venta por market cap sale tras el evento que alcanza su valor; si nunca llega, queda en skipped", async () => {
    const a = await makeApp();
    apps.push(a);
    const base = await a.call("POST", "/api/launches/simulate", { devBuyLamports: SOL.toString(), events: [{ id: "s1", kind: "buy", lamports: SOL.toString(), at: 500 }] });
    const afterDev = mc(base.json.points[0]);
    const afterS1 = mc(base.json.points[1]);
    const target = (afterDev + afterS1) / 2n;
    const r = await a.call("POST", "/api/launches/simulate", {
      devBuyLamports: SOL.toString(),
      events: [
        { id: "s1", kind: "buy", lamports: SOL.toString(), at: 500 },
        { id: "xd", kind: "sell", of: "dev", pct: 100, mcLamports: target.toString() },
        { id: "never", kind: "sell", of: "s1", pct: 100, mcLamports: (afterS1 * 100n).toString() },
        { id: "ghost", kind: "sell", of: "nadie", pct: 10, at: 1_000 },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.points.map((p: { id: string }) => p.id)).toEqual(["dev", "s1", "xd"]);
    expect(r.json.points[2].at).toBe(500);
    expect(r.json.skipped).toEqual([
      { id: "ghost", reason: "unknown_buy" },
      { id: "never", reason: "not_reached" },
    ]);
  });

  it("valida el cuerpo: una venta va por tiempo o por market cap, y como mucho 60 eventos", async () => {
    const a = await makeApp();
    apps.push(a);
    const both = await a.call("POST", "/api/launches/simulate", { devBuyLamports: "0", events: [{ id: "x", kind: "sell", of: "dev", pct: 10, at: 1, mcLamports: "1" }] });
    expect(both.status).toBe(400);
    const none = await a.call("POST", "/api/launches/simulate", { devBuyLamports: "0", events: [{ id: "x", kind: "sell", of: "dev", pct: 10 }] });
    expect(none.status).toBe(400);
    const many = Array.from({ length: 61 }, (_, i) => ({ id: `b${i}`, kind: "buy", lamports: "1000", at: i }));
    expect((await a.call("POST", "/api/launches/simulate", { devBuyLamports: "0", events: many })).status).toBe(400);
  });
});
