// Multiusuario (bloque 2, tramo 4): las preferencias de envío son de cada cuenta. Cada transacción lleva la
// priority fee y la propina de SU dueño, y cambiarlas no reconecta el RPC de todos.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeApp } from "./helpers";
import { config, portfolio } from "./isolation-helpers";

const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.app.close();
});

describe("Ajustes por cuenta en los envíos", () => {
  it("cada cuenta paga su priority fee y su propina; cambiarlas no reinicia el RPC", async () => {
    const env = await makeApp();
    apps.push(env);
    const { ctx, call: a } = env;
    const { call: b } = await env.asNewUser("bruno");
    const bId = (await b("GET", "/api/auth/me")).json.user.id as string;
    // Jito activado es global (admin); las propinas, de cada cuenta
    expect((await a("PUT", "/api/settings", { jitoEnabled: true, jitoTipSol: 0.001 })).status).toBe(200);
    const reload = vi.spyOn(ctx.chain, "reload");
    expect((await b("PUT", "/api/settings", { priorityFeeSol: 0.002, jitoTipSol: 0.003 })).status).toBe(200);
    expect(reload).not.toHaveBeenCalled();
    expect(ctx.chain.priority(bId)).toBeGreaterThan(ctx.chain.priority(ctx.uid));
    expect(ctx.chain.tipFor("buy", ctx.uid)).toBe(1_000_000n);
    expect(ctx.chain.tipFor("buy", bId)).toBe(3_000_000n);

    // Un envío real (mock) de cada una: la fee registrada sale de los Ajustes de su dueño
    const fee = async (call: typeof a) => {
      const { created, wallets } = (await call("POST", "/api/wallets", { count: 2 })).json as { created: string[]; wallets: { id: string; address: string }[] };
      const to = wallets.find((w) => w.id === created[1])!.address;
      await call("POST", "/api/dev/airdrop", { walletIds: [created[0]], sol: 1 });
      const plan = (await call("POST", "/api/operations/preview", { kind: "transfer", fromId: created[0], to, lamports: "1000000" })).json;
      await call("POST", `/api/operations/${plan.id}/execute`);
      await vi.waitFor(async () => expect((await call("GET", `/api/operations/${plan.id}`)).json.status).toBe("COMPLETED"), { timeout: 3000, interval: 20 });
      const sig = (await call("GET", `/api/operations/${plan.id}`)).json.items[0].signature as string;
      return (ctx.db().prepare("SELECT fee_lamports AS f, user_id AS u FROM tx WHERE signature = ?").get(sig) as { f: number; u: string });
    };
    const fa = await fee(a);
    const fb = await fee(b);
    expect(fa.u).toBe(ctx.uid);
    expect(fb.u).toBe(bId);
    expect(fb.f).toBeGreaterThan(fa.f);
  });

  it("una cuenta normal no ve ni cambia lo global, y su tema no cambia el del admin", async () => {
    const env = await makeApp();
    apps.push(env);
    const { call: a } = env;
    const { call: b } = await env.asNewUser("bruno");
    expect((await b("PUT", "/api/settings", { theme: "light", rpcMaxRps: 5 })).status).toBe(403);
    expect((await b("GET", "/api/settings")).json.theme).toBe("dark");
    expect((await b("PUT", "/api/settings", { theme: "light" })).status).toBe(200);
    expect((await a("GET", "/api/settings")).json.theme).toBe("dark");
    const mine = (await b("GET", "/api/settings")).json;
    expect(mine.theme).toBe("light");
    expect(mine.rpcPrimaryHttp).toBeUndefined();
    expect(mine.rpcKeySet).toBeUndefined();
  });

  it("como mucho un lanzamiento en curso por cuenta (429 LIMIT); el de otra cuenta no cuenta", async () => {
    const env = await makeApp();
    apps.push(env);
    const { ctx, call: a } = env;
    const { call: b } = await env.asNewUser("bruno");
    const bId = (await b("GET", "/api/auth/me")).json.user.id as string;
    // otra cuenta comprando no frena a A
    ctx.db().prepare("INSERT INTO launch(id, status, config, mint, created_at, updated_at, user_id) VALUES('en-curso-b', 'BUYING', '{}', 'MintB', 0, 0, ?)").run(bId);
    const cfg = await config(a, await portfolio(a, "A"), "Primero");
    expect((await a("POST", "/api/launches/launch", cfg)).status).toBe(200);
    ctx.db().prepare("INSERT INTO launch(id, status, config, mint, created_at, updated_at, user_id) VALUES('en-curso-a', 'BUYING', '{}', 'MintA', 0, 0, ?)").run(ctx.uid);
    const second = await a("POST", "/api/launches/launch", await config(a, await portfolio(a, "A2"), "Segundo"));
    expect(second.status).toBe(429);
    expect(second.json.code).toBe("LIMIT");
  });
});
