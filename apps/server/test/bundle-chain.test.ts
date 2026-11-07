// Bundle de lanzamiento contra el programa real de Pump.fun (solo Surfpool, NEBULA_CHAIN_TESTS=1).
// Surfpool no tiene Block Engine: aquí se comprueba que las compras que `buildLaunchBundleBuys` arma sin curva
// (antes de que exista) son válidas en cadena justo después de la creación, en el mismo orden que irían en el bundle.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const SOL = 1_000_000_000n;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const run = process.env.NEBULA_CHAIN_TESTS === "1" ? describe : describe.skip;

run("Bundle de lanzamiento · compras armadas sin curva · surfpool", () => {
  let app: Awaited<ReturnType<typeof buildApp>>["app"];
  let ctx: Awaited<ReturnType<typeof buildApp>>["ctx"];
  let dev: { id: string; address: string };
  let buyers: { id: string; address: string }[] = [];

  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, "x-nebula-session": ctx.token, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() };
  };

  beforeAll(async () => {
    ({ app, ctx } = await buildApp({ profile: "test", dataDir: tmpDir(), token: "t".repeat(64), logToStdout: false, chainMode: "rpc" }));
    await call("POST", "/api/vault/setup", { password: PW, ack: true });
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

  for (const n of [1, 3]) {
    it(`creación y luego ${n} compra(s) del bundle, en orden: todas confirman y reciben tokens`, async () => {
      const chain = ctx.chain.get();
      const mint = await ctx.vault.createMintKey();
      const p = { mint, creator: dev.address, devBuyLamports: SOL / 10n, slippagePct: 15, mayhem: false, holderReward: false };
      // Las compras se arman ANTES de crear, igual que en submitBundle (la curva aún no existe)
      const buys = await chain.adapter.buildLaunchBundleBuys({ ...p, buys: buyers.slice(0, n).map((b) => ({ user: b.address, lamports: SOL / 20n })) });
      expect(buys).toHaveLength(n);
      const create = await chain.adapter.buildCreateTx({ ...p, name: "Bundle Test", symbol: "BNDL", uri: "https://example.com/meta.json" });
      const c = await chain.sender.send(create, { idempotencyKey: `t:bundle:${mint}:create` });
      expect(c.status, show(c)).toBe("confirmed");
      for (let i = 0; i < n; i++) {
        const r = await chain.sender.send(buys[i], { idempotencyKey: `t:bundle:${mint}:buy:${i}` });
        expect(r.status, `compra ${i}: ${show(r)}`).toBe("confirmed");
        expect(await chain.reader.tokenBalance(mint, buyers[i].address)).toBeGreaterThan(0n);
      }
    }, 180_000);
  }
});
