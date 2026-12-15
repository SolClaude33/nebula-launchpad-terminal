// Live tras lanzar: al confirmarse la creación, `kick` deja listo el estado del token y los trades sin esperar al
// sondeo de 2 s, aunque hubiera en vuelo una lectura de antes de la creación (que daría 404).
import { describe, expect, it } from "vitest";
import { Live } from "../src/live";
import { openDb } from "../src/db";
import { tmpDir } from "./helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MINT = "Kick1111111111111111111111111111111111111111";

describe("Live · kick al confirmarse la creación", () => {
  it("el primer snapshot no hereda el 404 de antes y los trades llegan sin esperar al sondeo", async () => {
    const db = openDb(tmpDir());
    let exists = false;
    const chain = {
      kind: "mock",
      reader: {
        signatures: async () => (exists ? [{ signature: "S1", slot: 1, blockTime: 1, err: null }] : []),
        transactions: async (sigs: string[]) => sigs.map((signature) => ({ signature, slot: 1, blockTime: 1, err: null, logs: [], inner: [], fee: 0n, deltas: {} })),
        solUsd: async () => null,
      },
      adapter: {
        // la lectura de antes de la creación tarda y acaba en 404
        tokenInfo: async (mint: string) => {
          if (!exists) {
            await sleep(150);
            throw Object.assign(new Error("El mint no existe en la cadena."), { statusCode: 404 });
          }
          return { mint, supply: 1_000_000n, mayhem: false, metadata: null };
        },
        parseEvents: () => [{ kind: "trade", index: 0, venue: "curve", side: "buy", lamports: 1n, tokens: 1n, user: "U", ts: 1000, marketCapLamports: 1n }],
      },
    };
    const live = new Live(() => db, { get: () => chain } as never, () => {});
    try {
      live.prewatch(MINT);
      await sleep(30);
      // la creación se confirma mientras sigue en vuelo la lectura de antes
      exists = true;
      live.kick(MINT);
      const t0 = Date.now();
      const s = await live.snapshot("u-test", MINT);
      expect(s.info.mint).toBe(MINT);
      // trades indexados mucho antes del siguiente sondeo (2 s)
      let trades = 0;
      while (Date.now() - t0 < 1000 && trades === 0) {
        await sleep(20);
        trades = (await live.snapshot("u-test", MINT)).stats.trades;
      }
      expect(trades).toBe(1);
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      live.stopAll();
      db.close();
    }
  });
});
