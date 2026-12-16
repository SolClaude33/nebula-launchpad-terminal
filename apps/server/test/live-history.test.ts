import { expect, it, vi } from "vitest";
import { openDb, MIGRATIONS, migrate } from "../src/db";
import { Live } from "../src/live";
import { ownerDbAtVersion, tmpDir } from "./helpers";
import { candlesOf, mergeSeconds, type Point } from "../../web/src/lib/live-candles";

const mint = "PublicMint";

it("reabre un historial que la versión anterior había marcado como completo sin perder firmas", () => {
  const db = ownerDbAtVersion(MIGRATIONS.findIndex((sql) => sql.includes("ALTER TABLE live_mint ADD COLUMN oldest")));
  try {
    db.prepare("INSERT INTO live_mint(mint, newest, backfilled, updated_at) VALUES(?, 'S1', 1, 0)").run(mint);
    db.prepare("INSERT INTO live_sig(mint, signature) VALUES(?, 'S1')").run(mint);
    migrate(db);
    expect(db.prepare("SELECT newest, oldest, backfilled FROM live_mint WHERE mint = ?").get(mint)).toEqual({ newest: null, oldest: null, backfilled: 0 });
    expect(db.prepare("SELECT signature FROM live_sig WHERE mint = ?").get(mint)).toEqual({ signature: "S1" });
  } finally { db.close(); }
});

function fixture(count: number) {
  const db = openDb(tmpDir());
  const all = Array.from({ length: count }, (_, i) => i + 1);
  const chain = {
    reader: {
      signatures: vi.fn(async (_mint: string, { before, until, limit }: { before?: string; until?: string; limit: number }) => {
        const end = before ? Number(before) - 1 : all.length;
        return all.slice(Math.max(Number(until ?? 0), end - limit), end).reverse().map((slot) => ({ signature: String(slot), slot, blockTime: slot, err: null }));
      }),
      transactions: vi.fn(async (sigs: string[]) => sigs.map((signature) => ({ signature, slot: Number(signature), logs: [] }))),
      solUsd: async () => null,
    },
    adapter: {
      tokenInfo: async () => ({ mint, supply: 1_000_000n, mayhem: false }),
      parseEvents: ({ slot }: { slot: number }) => [{ kind: "trade", index: 0, venue: "curve", side: "buy", lamports: 1n, tokens: 1n, user: "U", ts: slot * 1000, marketCapLamports: BigInt(slot) }],
    },
  };
  const live = new Live(() => db, { get: () => chain } as never, () => {});
  return { db, live, all, chain, close() { live.stopAll(); db.close(); } };
}

it("Live recupera más de 1000 firmas, retoma el historial y cubre más de 100 novedades al volver", async () => {
  const { db, live, all, close } = fixture(1105);
  try {
    await live.snapshot("u", mint);
    await vi.waitFor(async () => expect((await live.snapshot("u", mint)).stats.trades).toBeGreaterThanOrEqual(200));
    live.stopAll();
    const { oldest } = db.prepare("SELECT oldest FROM live_mint WHERE mint = ?").get(mint) as { oldest: string };
    expect(Number(oldest)).toBeLessThan(1006);
    all.push(...Array.from({ length: 207 }, (_, i) => i + 1106));
    await live.snapshot("u", mint);
    await vi.waitFor(async () => {
      const s = await live.snapshot("u", mint);
      expect(s.stats.trades).toBe(1312);
      expect(s.live.history).toBe("ready");
      expect(s.trades[0].ts).toBe(1000);
      expect(s.trades.at(-1).ts).toBe(1312000);
    }, { timeout: 9000, interval: 150 });
  } finally { close(); }
});

it("Live separa el cursor de inserción del tiempo y pagina sin duplicar las velas al recibir trades atrasados", async () => {
  const { live, db, close } = fixture(0);
  try {
    const insert = db.prepare("INSERT INTO live_trade(mint,signature,idx,venue,side,lamports,tokens,user,ts,slot,mc) VALUES(?, ?, 0,'curve','buy','1000000000','1','U',?,?,?)");
    const add = (n: number) => insert.run(mint, String(n), 1000 * n, n, String(n));
    db.transaction(() => { for (let n = 7300; n >= 1; n--) add(n); })();
    const s = await live.snapshot("u", mint);
    expect(s.trades).toHaveLength(2000);
    expect(s.trades[0].ts).toBe(5301000);
    expect(s.cursor).toBe(7300);
    expect(s.stats).toMatchObject({ trades: 7300, buys: 7300, buyLamports: "7300000000000" });
    const late = insert.run(mint, "late", 1010, 2, "5");
    const next = await live.snapshot("u", mint, s.cursor);
    expect(next.stats.trades).toBe(7301);
    expect((await live.snapshot("u", mint, next.cursor)).stats.trades).toBe(7301);
    expect(next.trades.map((t: { seq: number }) => t.seq)).toEqual([late.lastInsertRowid]);
    const page = live.history(mint, s.historyBefore, s.cursor);
    expect(page.points).toHaveLength(5000);
    const tail = live.history(mint, page.before!, s.cursor);
    expect(tail.points).toHaveLength(300);
    expect(tail.before).toBeNull();
    const bars = mergeSeconds(mergeSeconds([], page.points as Point[]), tail.points as Point[]);
    expect(bars[0].time).toBe(1);
    expect(bars.at(-1)?.time).toBe(5300);
  } finally { close(); }
});

it("Una página antigua unida a media vela conserva apertura, cierre, extremos y volumen del intervalo correcto", () => {
  const recent = mergeSeconds([], [[3100, 3, 1, 12, 1e9], [1950, 2, 2, 15, 2e9]]);
  const seconds = mergeSeconds(recent, [[1400, 1, 4, 20, 1e9], [1000, 1, 5, 10, 1e9]]);
  expect(candlesOf(seconds, 1, Number)).toEqual([
    { time: 1, open: 10, high: 20, low: 10, close: 15, vol: 4 },
    { time: 3, open: 15, high: 15, low: 12, close: 12, vol: 1 },
  ]);
  expect(candlesOf(seconds, 5, Number)).toEqual([{ time: 0, open: 10, high: 20, low: 10, close: 12, vol: 5 }]);
});
