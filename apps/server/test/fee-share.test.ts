import { expect, it, vi } from "vitest";
import { accounts, config, flip, gate, get, launch, portfolio, post } from "./isolation-helpers";
import { mockSocialAccount } from "../src/chain/mock";
import { LaunchConfig } from "../src/launches";

async function setup() {
  const { a, b, ctx } = await accounts();
  const owner = await portfolio(a, "A");
  const github = vi.fn(async () => Response.json({ id: 583231, login: "octocat", type: "User" }));
  ctx.feeShares.fetchImpl = github;
  const feeShares = [{ kind: "wallet", value: owner.holder.address, bps: 6250 }, { kind: "github", value: "583231", login: "octocat", bps: 3750 }];
  const cfg = { ...(await config(a, owner, "Compartido")), feeMode: "shared", feeShares };
  return { a, b, owner, ctx, cfg, ledger: ctx.chain.get().ledger!, github };
}

it("valida los importes, duplicados y el id de GitHub antes de lanzar", async () => {
  const { a, ctx, cfg, github } = await setup();
  const [w, user] = cfg.feeShares;
  for (const feeShares of [[], [w], [w, { ...w, bps: 3750 }], [w, { ...user, value: "0" }], Array(11).fill(w)]) {
    expect(LaunchConfig.safeParse({ ...cfg, feeShares }).success).toBe(false);
  }
  expect(await get(a, "/fee-shares/github/Octocat")).toMatchObject({ login: "octocat", id: "583231" });
  expect((await a("POST", "/api/launches/launch", { ...cfg, feeShares: [w, { ...user, value: "456" }] })).status).toBe(409);
  expect(github).toHaveBeenCalledTimes(1);
  expect(ctx.db().prepare("SELECT 1 FROM launch WHERE id = ?").get(cfg.draftId)).toBeUndefined();
  ctx.feeShares.fetchImpl = async () => Response.json({ id: 8, login: "org", type: "Organization" });
  expect((await a("GET", "/api/fee-shares/github/org")).status).toBe(400);
});

it("el lanzamiento conserva la dev en Live, separa las comisiones anteriores y distribuye solo las nuevas", async () => {
  const { a, b, ctx, cfg, owner, ledger } = await setup();
  const { launchId, mint } = await launch(a, cfg);
  expect(await ctx.feeShares.waitIdle(launchId)).toMatchObject({ status: "OK" });
  expect(ledger.sharing.get(mint)?.revoked).toBe(true);
  expect(ledger.swept.get(owner.dev.address)).toBeGreaterThan(0n);
  expect((await get(a, "/live/" + mint)).token.devAddress).toBe(owner.dev.address);
  expect((await get(b, "/live/" + mint)).token.devAddress).toBeNull();
  expect((await get(b, "/fee-shares")).items).toHaveLength(0);
  const path = "/fee-shares/" + launchId;
  for (const action of ["apply", "distribute"]) expect((await b("POST", "/api" + path + "/" + action, {})).status).toBe(404);
  const before = ledger.balance(owner.holder.address);
  ledger.curves.get(mint)!.creatorVault = 100000n;
  expect((await get(a, "/fee-shares")).items[0].vault.canDistribute).toBe(true);
  expect(await post(a, path + "/distribute", {})).toMatchObject({ status: "confirmed", lamports: "100000" });
  expect(ledger.balance(owner.holder.address) - before).toBe(62500n);
  expect(ledger.balance(mockSocialAccount("583231"))).toBe(37500n);
  expect((await a("POST", "/api" + path + "/distribute", {})).status).toBe(409);
});

it("un reparto pendiente se reconcilia por su clave y no duplica el pago", async () => {
  const { a, ctx, cfg, ledger } = await setup();
  const { launchId, mint } = await launch(a, cfg);
  await ctx.feeShares.waitIdle(launchId);
  const curve = ledger.curves.get(mint)!;
  curve.creatorVault = 100000n;
  const path = "/fee-shares/" + launchId + "/distribute";
  expect(await post(a, path, {})).toMatchObject({ status: "confirmed" });
  const key = "distribute:" + launchId + ":1";
  expect(ctx.db().prepare("UPDATE tx SET status='SENT' WHERE idempotency_key = ?").run(key).changes).toBe(1);
  curve.creatorVault = 200000n;
  const reconcile = vi.spyOn(ctx.chain.get(), "reconcile");
  expect((await a("POST", "/api" + path, {})).status).toBe(409);
  expect(reconcile).toHaveBeenCalledWith(key);
  expect(curve.creatorVault).toBe(200000n);
});

it("un error al fijar conserva el 100 % para la dev y permite reintentar sin pagar otra configuración", async () => {
  const { a, ctx, cfg, ledger, owner } = await setup();
  const adapter = ctx.chain.get().adapter;
  const next = adapter.feeShareNext;
  adapter.feeShareNext = async (p) => {
    const result = await next(p);
    if (result.step === "shares") ledger.failures.push("INSUFFICIENT_FUNDS");
    return result;
  };
  const { launchId, mint } = await launch(a, cfg);
  expect(await ctx.feeShares.waitIdle(launchId)).toMatchObject({ status: "FAILED", step: "shares" });
  expect(ledger.sharing.get(mint)?.shares).toEqual([{ address: owner.dev.address, bps: 10000 }]);
  expect((await a("POST", "/api/fee-shares/" + launchId + "/distribute", {})).status).toBe(409);
  adapter.feeShareNext = next;
  await post(a, "/fee-shares/" + launchId + "/apply", {});
  expect(await ctx.feeShares.waitIdle(launchId)).toMatchObject({ status: "OK", attempt: 2 });
  expect(ctx.db().prepare("SELECT count(*) n FROM tx WHERE mint = ? AND kind = 'fee-share'").get(mint)).toEqual({ n: 3 });
});

it("no distribuye dos veces ni sigue tras desactivar y reactivar durante la consulta", async () => {
  const { a, b, ctx, owner } = await setup();
  const user = await portfolio(b, "B");
  const cfg = { ...(await config(b, user, "DeB")), feeMode: "shared", feeShares: [{ kind: "wallet", value: owner.holder.address, bps: 10000 }] };
  const { launchId, mint } = await launch(b, cfg);
  await ctx.feeShares.waitIdle(launchId);
  const chain = ctx.chain.get();
  chain.ledger!.curves.get(mint)!.creatorVault = 100000n;
  const gateVault = gate(chain.adapter, "feeShareVault");
  const url = "/api/fee-shares/" + launchId + "/distribute";
  const pending = b("POST", url, {});
  await gateVault.entered;
  expect((await b("POST", url, {})).status).toBe(409);
  flip(ctx, (await get(b, "/auth/me")).user.id);
  gateVault.release();
  expect((await pending).status).toBe(403);
  expect(chain.ledger!.curves.get(mint)!.creatorVault).toBe(100000n);
  expect((await get(a, "/fee-shares")).items).toHaveLength(0);
});
