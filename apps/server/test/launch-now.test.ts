// Lanzar en un solo paso (sin dry-run aparte): POST /launches/launch comprueba y lanza en la misma llamada.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTestApp, type TestCtx } from "./helpers";
import { randomUUID } from "node:crypto";
import { HOST, ORIGIN, PW, tmpDir } from "./helpers";

const SOL = 1_000_000_000n;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("Lanzar en un solo paso · mock", () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>["app"];
  let ctx: TestCtx;
  let dev: { id: string; address: string };
  let holders: { id: string; address: string }[] = [];
  let poor: { id: string };
  let imageCid = "";
  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { host: HOST, origin: ORIGIN, cookie: ctx.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() };
  };
  const cfg = (over: Record<string, unknown> = {}) => ({
    draftId: `d-${randomUUID()}`,
    name: "Un Paso",
    symbol: "STEP",
    description: "",
    imageCid,
    links: { x: "", telegram: "", web: "" },
    devWalletId: dev.id,
    devBuyLamports: (SOL / 5n).toString(),
    mode: "pro",
    holders: holders.map((h) => ({ walletId: h.id, lamports: (SOL / 10n).toString(), delayMs: 0 })),
    slippagePct: 15,
    mayhem: false,
    feeMode: "creator",
    ...over,
  });
  const until = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const v = (await call("GET", `/api/launches/${id}`)).json;
      if (!["CREATING", "CREATED", "BUYING"].includes(v.status)) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("El lanzamiento no terminó");
  };

  beforeAll(async () => {
    ({ app, ctx } = await buildTestApp({ profile: "test", dataDir: tmpDir(), logToStdout: false, chainMode: "mock" }));
    dev = (await call("POST", "/api/wallets", { count: 1, role: "dev", labelPrefix: "Dev" })).json.wallets.find((w: { role: string }) => w.role === "dev");
    holders = (await call("POST", "/api/wallets", { count: 2, role: "holder" })).json.wallets.filter((w: { role: string }) => w.role === "holder");
    poor = (await call("POST", "/api/wallets", { count: 1, labelPrefix: "Pobre" })).json.wallets.find((w: { label: string }) => w.label.startsWith("Pobre"));
    await call("POST", "/api/dev/airdrop", { walletIds: [dev.id, ...holders.map((h) => h.id)], sol: 2 });
    imageCid = (await call("POST", "/api/launches/media", { fileB64: PNG, contentType: "image/png" })).json.cid;
    expect((await call("POST", "/api/launches/alt", { payerWalletId: dev.id })).status).toBe(200);
  });
  afterAll(async () => {
    await app?.close();
  });

  it("si una comprobación falla no se envía nada y vuelve la vista con el motivo", async () => {
    const c = cfg({ holders: [{ walletId: poor.id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
    const r = await call("POST", "/api/launches/launch", c);
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("PREPARED");
    expect(r.json.preflight.ok).toBe(false);
    expect(r.json.preflight.checks.find((x: { ok: boolean }) => !x.ok).reason).toMatch(/Saldo insuficiente/);
    expect(await ctx.chain.get().reader.accountExists(r.json.mint)).toBe(false);
  });

  it("comprueba y lanza en la misma llamada; dos clics a la vez dan un solo lanzamiento", async () => {
    const c = cfg();
    const [a, b] = await Promise.all([call("POST", "/api/launches/launch", c), call("POST", "/api/launches/launch", c)]);
    const ok = [a, b].filter((x) => x.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const x of [a, b]) if (x.status !== 200) expect(x.json.message).toMatch(/ya se está comprobando/);
    const v = await until(c.draftId);
    expect(v.status, JSON.stringify(v)).toBe("DONE");
    expect(v.buys.map((x: { status: string }) => x.status)).toEqual(["OK", "OK"]);
    // otro clic después no relanza nada
    expect((await call("POST", "/api/launches/launch", c)).json).toMatchObject({ status: "DONE", mint: v.mint });
    // el Live sabe qué wallets son del lanzamiento (dev + snipe) para dejarlas marcadas
    const s = (await call("GET", `/api/live/${v.mint}`)).json;
    expect(new Set(s.token.launchWallets)).toEqual(new Set([dev.id, ...holders.map((h) => h.id)]));
  });

  it("`wait=created` retiene la respuesta mientras se crea y contesta en cuanto el token existe", async () => {
    const c = cfg();
    await call("POST", "/api/launches/launch", c);
    const v = await until(c.draftId);
    // ya creado: contesta al momento
    expect((await call("GET", `/api/launches/${c.draftId}?wait=created`)).json).toMatchObject({ status: "DONE", createSignature: v.createSignature });
    const set = (status: string, sig: string | null) => ctx.db().prepare("UPDATE launch SET status = ?, create_sig = ? WHERE id = ?").run(status, sig, c.draftId);
    set("CREATING", null);
    let answered = false;
    const held = call("GET", `/api/launches/${c.draftId}?wait=created`).then((r) => ((answered = true), r));
    // sin `wait` se sigue contestando ya
    expect((await call("GET", `/api/launches/${c.draftId}`)).json.status).toBe("CREATING");
    await new Promise((r) => setTimeout(r, 120));
    expect(answered).toBe(false);
    set("CREATED", v.createSignature);
    expect((await held).json).toMatchObject({ status: "CREATED", createSignature: v.createSignature });
    set("DONE", v.createSignature);
  });

  it("el mint se reserva antes de lanzar y es el que usa el lanzamiento (el asistente abre su Live en el mismo clic)", async () => {
    const c = cfg();
    const a = await call("POST", `/api/launches/${c.draftId}/reserve`, {});
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(a.json.mint).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    // pedirlo otra vez (o dos a la vez) no genera otro
    const [b, b2] = await Promise.all([call("POST", `/api/launches/${c.draftId}/reserve`, {}), call("POST", `/api/launches/${c.draftId}/reserve`, {})]);
    expect([b.json.mint, b2.json.mint]).toEqual([a.json.mint, a.json.mint]);
    // reservar no prepara ni envía nada
    expect((await call("GET", `/api/launches/${c.draftId}`)).status).toBe(404);
    expect(await ctx.chain.get().reader.accountExists(a.json.mint)).toBe(false);
    // una comprobación que falla conserva ese mint y no envía nada
    const failed = await call("POST", "/api/launches/launch", { ...c, holders: [{ walletId: poor.id, lamports: (SOL / 10n).toString(), delayMs: 0 }] });
    expect(failed.json).toMatchObject({ status: "PREPARED", mint: a.json.mint });
    expect(failed.json.preflight.ok).toBe(false);
    expect(await ctx.chain.get().reader.accountExists(a.json.mint)).toBe(false);
    // y el lanzamiento bueno sale con él
    const r = await call("POST", "/api/launches/launch", c);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.mint).toBe(a.json.mint);
    const v = await until(c.draftId);
    expect(v).toMatchObject({ status: "DONE", mint: a.json.mint });
    expect(await ctx.chain.get().reader.accountExists(a.json.mint)).toBe(true);
    // ya lanzado: sigue devolviendo el suyo; otro borrador recibe uno distinto
    expect((await call("POST", `/api/launches/${c.draftId}/reserve`, {})).json.mint).toBe(a.json.mint);
    expect((await call("POST", `/api/launches/${cfg().draftId}/reserve`, {})).json.mint).not.toBe(a.json.mint);
  });

  it("programar también comprueba antes de guardar la hora", async () => {
    const bad = await call("POST", "/api/launches/schedule-now", { config: cfg({ holders: [{ walletId: poor.id, lamports: (SOL / 10n).toString(), delayMs: 0 }] }), at: Date.now() + 5 * 60_000 });
    expect(bad.json.preflight.ok).toBe(false);
    expect(bad.json.schedule).toBeNull();
    const c = cfg({ mode: "manual", holders: [] });
    const good = await call("POST", "/api/launches/schedule-now", { config: c, at: Date.now() + 5 * 60_000 });
    expect(good.status, JSON.stringify(good.json)).toBe(200);
    expect(good.json.schedule).toMatchObject({ state: "WAITING" });
    expect((await call("POST", `/api/launches/${c.draftId}/schedule/cancel`, {})).status).toBe(200);
  });
});
