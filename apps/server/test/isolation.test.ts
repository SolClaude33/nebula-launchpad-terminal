// Contrato multiusuario, bloques 2 y 3. Cada intento de escritura parte de una base y una cadena nuevas.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kvSet } from "../src/db";
import { loginCookie, makeApp, PW, tmpDir } from "./helpers";
import { accounts, buy, config, dca, draft, finished, get, history, launch, market, ok, portfolio, post, secret, task, trade, wallet, type Call, type Method } from "./isolation-helpers";

type Env = Awaited<ReturnType<typeof accounts>>;
type Case<T> = [Method, string, string, (data: T) => { param?: string; body?: unknown }];
const covered = new Set<string>();
const later = () => Date.now() + 120_000;
const amount = "10000000";
const preset = { kind: "launch", name: "Rápido", data: { launchMode: "quick" } };
const folder = async (call: Call, name: string) =>
  (await post(call, "/folders", { name })).folders.find((f: { name: string }) => f.name === name).id as string;

function notFound(r: Awaited<ReturnType<Call>>) {
  expect.soft(r.status).toBe(404);
  if (r.json?.code !== undefined) expect.soft(r.json.code).toBe("NOT_FOUND");
}

// Una lectura de control válida antes y después, incluso cuando la petición indebida tuvo éxito.
// Las lecturas de saldos y del ledger detectan efectos que no cambian el recurso padre.
function matrix<T>(
  group: string,
  setup: (env: Env) => Promise<T>,
  paths: (data: T) => string[],
  cases: Case<T>[],
) {
  describe(group, () => {
    for (const [method, route, field, make] of cases) {
      covered.add(method + " /api" + route);
      it(`${method} ${route} · ${field}`, async () => {
        const env = await accounts();
        const { a, b, ctx } = env;
        const data = await setup(env);
        const { param, body } = make(data);
        const url = "/api" + route.replace(/:\w+/, () => {
          if (!param) throw new Error("Falta el parámetro de " + route);
          return param;
        });
        const controls = ["/wallets?archived=1", "/wallets/balances", ...paths(data)];
        const read = async () => {
          const entries = await Promise.all(controls.map(async path => {
            const r = await a("GET", "/api" + path);
            const value = path === "/wallets/balances" ? r.json?.balances : r.json;
            return [path, { status: r.status, value }] as const;
          }));
          return Object.fromEntries(entries);
        };
        const before = await read();
        for (const path of controls) expect(before[path].status, path).toBe(200);
        const sent = ctx.chain.get().ledger!.txs.length;
        const signatures = vi.spyOn(ctx.vault, "signMessage");
        const r = await b(method, url, body);
        notFound(r);
        // Si la versión aún sin aislamiento llegó a encolar trabajo, esperar a que termine antes de cerrar la BD.
        if (r.status === 200 && r.json?.status === "RUNNING") {
          const engine = { trade: ctx.trading, rewards: ctx.rewards, reclaim: ctx.reclaim, operations: ctx.ops }[route.split("/")[1]];
          await engine?.waitIdle(r.json.id, 3000);
        }
        if (r.status === 200 && ["CREATING", "CREATED", "BUYING"].includes(r.json?.status)) await ctx.launches.waitIdle(r.json.id, 3000);
        const after = await read();
        for (const path of controls) expect.soft(after[path], "A · " + path).toEqual(before[path]);
        expect.soft(ctx.chain.get().ledger!.txs.length, "transacciones emitidas").toBe(sent);
        expect.soft(signatures.mock.calls.length, "firmas de una petición rechazada").toBe(0);
        signatures.mockRestore();
      });
    }
  });
}

matrix("Wallets y carpetas", async ({ a, b }) => {
  const x = await portfolio(a, "A");
  const y = await portfolio(b, "B");
  const other = await wallet(a, "Reserva", "funder");
  const fa = await folder(a, "Carpeta A");
  const fb = await folder(b, "Carpeta B");
  await post(a, "/folders/" + fa + "/members", { walletIds: [x.dev.id], op: "add" });
  return { ...x, y, fa, fb, other };
}, () => ["/folders"], [
  ["POST", "/wallets", "folderId", x => ({ body: { count: 1, folderId: x.fa } })],
  ["POST", "/wallets/import", "folderId", x => ({ body: { text: secret(), folderId: x.fa } })],
  ["PATCH", "/wallets", "ids mixtos", x => ({ body: { ids: [x.y.holder.id, x.holder.id], archived: true } })],
  ["POST", "/wallets/export", "ids", x => ({ body: { ids: [x.dev.id] } })],
  ["DELETE", "/wallets", "ids", x => ({ body: { ids: [x.holder.id] } })],
  ["GET", "/wallets/:id/activity", "wallet", x => ({ param: x.dev.id })],
  ["POST", "/funders/default", "id del funder", x => ({ body: { id: x.other.id } })],
  ["GET", "/balance/:address", "dirección de A", x => ({ param: x.funder.address })],
  ["POST", "/dev/airdrop", "walletIds", x => ({ body: { walletIds: [x.dev.id], sol: 1 } })],
  ["PATCH", "/folders/:id", "renombrar", x => ({ param: x.fa, body: { name: "Cambio" } })],
  ["DELETE", "/folders/:id", "borrar", x => ({ param: x.fa })],
  ["POST", "/folders/:id/members", "carpeta de A", x => ({ param: x.fa, body: { op: "add", walletIds: [x.y.holder.id] } })],
  ["POST", "/folders/:id/members", "walletIds de A", x => ({ param: x.fb, body: { op: "add", walletIds: [x.holder.id] } })],
  ["POST", "/folders/:id/members", "quitar de A", x => ({ param: x.fa, body: { op: "remove", walletIds: [x.dev.id] } })],
]);

matrix("Fondos y agenda", async ({ a, b }) => {
  const x = await portfolio(a, "A");
  const y = await portfolio(b, "B");
  await post(a, "/address-book", { address: x.dev.address, label: "Destino A" });
  const op = await post(a, "/operations/preview", { kind: "disperse", fromId: x.funder.id, toIds: [x.holder.id], lamportsEach: amount });
  expect(op.errors).toEqual([]);
  return { ...x, y, op: op.id };
}, x => ["/address-book", "/operations", "/operations/" + x.op], [
  ["DELETE", "/address-book/:address", "dirección", x => ({ param: x.dev.address })],
  ["GET", "/operations/:id", "plan", x => ({ param: x.op })],
  ["POST", "/operations/:id/execute", "ejecutar", x => ({ param: x.op })],
  ["POST", "/operations/:id/resume", "reanudar", x => ({ param: x.op })],
  ["POST", "/operations/preview", "transfer.fromId", x => ({ body: { kind: "transfer", fromId: x.dev.id, to: x.y.holder.address, lamports: amount } })],
  ["POST", "/operations/preview", "disperse.fromId", x => ({ body: { kind: "disperse", fromId: x.funder.id, toIds: [x.y.holder.id], lamportsEach: amount } })],
  ["POST", "/operations/preview", "disperse.toIds", x => ({ body: { kind: "disperse", fromId: x.y.funder.id, toIds: [x.holder.id], lamportsEach: amount } })],
  ["POST", "/operations/preview", "amounts[].walletId", x => ({ body: { kind: "disperse", fromId: x.y.funder.id, amounts: [{ walletId: x.holder.id, lamports: amount }] } })],
  ["POST", "/operations/preview", "collect.fromIds", x => ({ body: { kind: "collect", fromIds: [x.holder.id], toId: x.y.funder.id } })],
  ["POST", "/operations/preview", "collect.toId", x => ({ body: { kind: "collect", fromIds: [x.y.holder.id], toId: x.funder.id } })],
]);

matrix("Borradores, presets y vanity", async ({ a }) => {
  const id = await draft(a, "Privado");
  const p = await ok(a, "PUT", "/presets/" + randomUUID(), preset);
  const bound = await post(a, "/launches/" + id + "/vanity/import", { secret: secret() });
  expect(bound.bound).toBeTruthy();
  return { id, preset: p.id };
}, x => ["/drafts/" + x.id, "/presets?kind=launch", "/launches/" + x.id + "/vanity"], [
  ["GET", "/drafts/:id", "leer", x => ({ param: x.id })],
  ["PUT", "/drafts/:id", "sobrescribir", x => ({ param: x.id, body: { name: "Cambio" } })],
  ["DELETE", "/drafts/:id", "descartar", x => ({ param: x.id })],
  ["PUT", "/presets/:id", "sobrescribir", x => ({ param: x.preset, body: { ...preset, name: "Cambio" } })],
  ["DELETE", "/presets/:id", "borrar", x => ({ param: x.preset })],
  ["GET", "/launches/:draftId/vanity", "estado", x => ({ param: x.id })],
  ["POST", "/launches/:draftId/vanity/generate", "generar", x => ({ param: x.id, body: { suffix: "zzzzz" } })],
  ["POST", "/launches/:draftId/vanity/cancel", "cancelar", x => ({ param: x.id })],
  ["POST", "/launches/:draftId/vanity/import", "importar", x => ({ param: x.id, body: { secret: secret() } })],
  ["POST", "/launches/:draftId/vanity/clear", "desligar", x => ({ param: x.id })],
  ["POST", "/launches/:draftId/reserve", "reservar", x => ({ param: x.id })],
]);

async function launchPlans({ a, b }: Env) {
  const x = await portfolio(a, "A");
  const other = await config(b, await portfolio(b, "B"), "Plan B");
  const cfg = await config(a, x, "Plan A");
  const prepared = await post(a, "/launches/preflight", cfg);
  expect(prepared.preflight.ok).toBe(true);
  const scheduled = await post(a, "/launches/schedule-now", { config: { ...cfg, draftId: await draft(a, "Programado") }, at: later() });
  expect(scheduled.schedule.state).toBe("WAITING");
  return { ...x, other, cfg, id: prepared.id, scheduled: scheduled.id };
}

type Plans = Awaited<ReturnType<typeof launchPlans>>;
const foreignPlans: Case<Plans>[] = [];
for (const path of ["/launches/preflight", "/launches/launch", "/launches/schedule-now"]) {
  const refs: [string, (x: Plans) => object][] = [
    ["draftId", x => ({ draftId: x.cfg.draftId })],
    ["devWalletId", x => ({ devWalletId: x.dev.id })],
    ["holders[].walletId", x => ({ holders: x.cfg.holders })],
    ["bundle[].walletId", x => ({ bundle: x.cfg.holders })],
    // El esquema exige que toda venta corresponda a una compra del mismo plan.
    ["sells[].walletId", x => ({ holders: x.cfg.holders, sells: [{ walletId: x.holder.id, pct: 50, afterMs: 120000 }] })],
  ];
  for (const [field, patch] of refs) {
    foreignPlans.push(["POST", path, field, x => {
      const config = { ...x.other, ...patch(x) };
      return { body: path.endsWith("schedule-now") ? { config, at: later() } : config };
    }]);
  }
}

matrix("Lanzamientos", launchPlans, x => [
  "/drafts/" + x.cfg.draftId, "/launches/" + x.id, "/launches/" + x.scheduled, "/launches?all=1",
], [
  ...foreignPlans,
  ["GET", "/launches/:id", "leer", x => ({ param: x.id })],
  ["POST", "/launches/:id/execute", "ejecutar", x => ({ param: x.id })],
  ["POST", "/launches/:id/schedule", "programar", x => ({ param: x.id, body: { at: later() } })],
  ["POST", "/launches/:id/schedule/cancel", "cancelar", x => ({ param: x.scheduled })],
  ["POST", "/launches/:id/resume", "reanudar", x => ({ param: x.id })],
  ["POST", "/launches/:id/archive", "archivar", x => ({ param: x.id, body: { archived: true } })],
]);

matrix("Reparto de comisiones", async ({ a, ctx }) => {
  const x = await portfolio(a, "A");
  const cfg = { ...await config(a, x, "Reparto"), feeMode: "shared", feeShares: [{ kind: "wallet", value: x.holder.address, bps: 10000 }] };
  const { launchId, mint } = await launch(a, cfg);
  expect(await ctx.feeShares.waitIdle(launchId)).toMatchObject({ status: "OK" });
  ctx.chain.get().ledger!.curves.get(mint)!.creatorVault = 100000n;
  return { launchId };
}, x => ["/launches/" + x.launchId, "/fee-shares"], [
  ["POST", "/fee-shares/:id/apply", "fijar un reparto de A", x => ({ param: x.launchId })],
  ["POST", "/fee-shares/:id/distribute", "distribuir un reparto de A", x => ({ param: x.launchId })],
]);

covered.add("GET /api/fee-shares/github/:login");
it("GitHub · la caché compartida devuelve solo el perfil público del destinatario", async () => {
  const { a, b, ctx } = await accounts();
  const fetchUser = vi.fn(async () => Response.json({ type: "User", id: 583231, login: "octocat", name: "Octocat", email: "private@example.com" }));
  ctx.feeShares.fetchImpl = fetchUser;
  const path = "/fee-shares/github/octocat";
  const profile = { id: "583231", login: "octocat", name: "Octocat" };
  expect(await get(a, path)).toEqual(profile);
  expect(await get(b, path)).toEqual(profile);
  expect(fetchUser).toHaveBeenCalledTimes(1);
});

matrix("Lanzamiento terminado y ventas", async ({ a, b }) => {
  const x = await portfolio(a, "A");
  const cfg = { ...await config(a, x, "Venta"), sells: [{ walletId: x.holder.id, pct: 50, afterMs: 240000 }] };
  const { launchId } = await launch(a, cfg);
  const otherCfg = await config(b, await portfolio(b, "B"), "Venta B");
  const other = await launch(b, otherCfg);
  expect((await get(a, "/launches/" + launchId)).sells[0].status).toBe("PENDING");
  return { ...x, launchId, other, otherCfg };
}, x => ["/launches/" + x.launchId], [
  ["POST", "/launches/launch", "idempotencia de un lanzamiento terminado", x => ({ body: { ...x.otherCfg, draftId: x.launchId } })],
  ["POST", "/launches/:id/sells/cancel", "lanzamiento de A", x => ({ param: x.launchId })],
  ["POST", "/launches/:id/sells/cancel", "walletId de A en lanzamiento de B", x => ({ param: x.other.launchId, body: { walletId: x.holder.id } })],
]);

matrix("Órdenes, comisiones y rent", async ({ a, b }) => {
  const x = await history(a);
  const y = await portfolio(b, "B");
  return { ...x, y };
}, x => ["/trade/" + x.order, "/rewards/" + x.claim, "/reclaim/" + x.rent], [
  ["GET", "/trade/:id", "orden", x => ({ param: x.order })],
  ["POST", "/trade/:id/resume", "reanudar", x => ({ param: x.order })],
  ["POST", "/trade/quote", "walletIds", x => ({ body: buy(x.mint, x.holder.id) })],
  ["POST", "/trade", "id repetido con wallet propia", x => ({ body: { ...buy(x.mint, x.y.holder.id), id: x.order } })],
  ["POST", "/trade", "compra con walletIds mixtos", x => ({ body: { ...buy(x.mint, x.holder.id), walletIds: [x.y.holder.id, x.holder.id] } })],
  ["POST", "/trade", "venta con walletIds de A", x => ({ body: { id: randomUUID(), mint: x.mint, side: "sell", pct: 50, walletIds: [x.holder.id], slippagePct: 15 } })],
  ["POST", "/live/:mint/wallets", "añadir una wallet de A", x => ({ param: x.mint, body: { add: [x.y.holder.id, x.holder.id] } })],
  ["POST", "/rewards/preview", "walletIds", x => ({ body: { walletIds: [x.dev.id], fund: true } })],
  ["GET", "/rewards/:id", "reclamo", x => ({ param: x.claim })],
  ["POST", "/rewards/:id/execute", "ejecutar", x => ({ param: x.claim })],
  ["POST", "/rewards/:id/resume", "reanudar", x => ({ param: x.claim })],
  ["POST", "/reclaim/preview", "walletIds", x => ({ body: { walletIds: [x.seller.id], toId: x.y.funder.id } })],
  ["POST", "/reclaim/preview", "toId", x => ({ body: { walletIds: [x.y.holder.id], toId: x.funder.id } })],
  ["GET", "/reclaim/:id", "rent", x => ({ param: x.rent })],
  ["POST", "/reclaim/:id/execute", "ejecutar", x => ({ param: x.rent })],
  ["POST", "/reclaim/:id/resume", "reanudar", x => ({ param: x.rent })],
]);

matrix("Migración", async ({ a }) => {
  const x = await market(a);
  await post(a, "/dev/airdrop", { walletIds: [x.holder.id], sol: 100 });
  await trade(a, { ...buy(x.mint, x.holder.id), lamportsEach: "90000000000", slippagePct: 5 });
  await vi.waitFor(async () => expect((await get(a, "/live/" + x.mint)).info.venue).toBe("migrating"));
  return x;
}, x => ["/launches/" + x.launchId], [
  ["POST", "/dev/migrate", "payerWalletId", x => ({ body: { mint: x.mint, payerWalletId: x.dev.id } })],
]);

matrix("Tokens y tracker", async ({ a, b }) => {
  const x = await market(a);
  await post(a, "/tracker", { mint: x.mint });
  const y = await portfolio(b, "B");
  await trade(b, buy(x.mint, y.holder.id));
  const send = { id: randomUUID(), mint: x.mint, walletIds: [x.dev.id], pct: 5, to: x.holder.address };
  const burn = { id: randomUUID(), mint: x.mint, walletIds: [x.dev.id], pct: 5, confirmSymbol: "ISO" };
  expect((await post(a, "/tokens/send", send)).items[0].status).toBe("OK");
  expect((await post(a, "/tokens/burn", burn)).items[0].status).toBe("OK");
  return { ...x, y, send, burn };
}, x => ["/tracker?lite=1", "/wallets/" + x.dev.id + "/activity"], [
  ["DELETE", "/tracker/:mint", "dejar de seguir", x => ({ param: x.mint })],
  ["POST", "/tokens/send/preview", "walletIds", x => ({ body: { ...x.send, id: randomUUID(), to: x.y.holder.address } })],
  ["POST", "/tokens/burn/preview", "walletIds", x => ({ body: { ...x.burn, id: randomUUID() } })],
  ["POST", "/tokens/send/preview", "id repetido con wallet propia", x => ({ body: { ...x.send, walletIds: [x.y.holder.id], to: x.y.dev.address } })],
  ["POST", "/tokens/burn/preview", "id repetido con wallet propia", x => ({ body: { ...x.burn, walletIds: [x.y.holder.id] } })],
  ["POST", "/tokens/send", "walletIds", x => ({ body: { ...x.send, id: randomUUID(), to: x.y.holder.address } })],
  ["POST", "/tokens/burn", "walletIds", x => ({ body: { ...x.burn, id: randomUUID() } })],
  ["POST", "/tokens/send", "id repetido con wallet propia", x => ({ body: { ...x.send, walletIds: [x.y.holder.id], to: x.y.dev.address } })],
  ["POST", "/tokens/burn", "id repetido con wallet propia", x => ({ body: { ...x.burn, walletIds: [x.y.holder.id] } })],
]);

matrix("Automatizaciones", async ({ a, b }) => {
  const x = await market(a);
  const y = await wallet(b, "B", "holder");
  const create = (name: string) => task(a, x.mint, x.holder.id, name);
  const id = await create("Inactiva");
  const running = await create("Activa");
  const paused = await create("Pausada");
  const stopped = await create("Parada");
  await post(a, "/automations/" + running + "/start");
  await post(a, "/automations/" + paused + "/start");
  await post(a, "/automations/" + paused + "/pause");
  await post(a, "/automations/" + stopped + "/stop");
  const own = await task(b, x.mint, y.id, "De B");
  return { id, running, paused, stopped, own, mine: dca(x.mint, y.id), foreign: dca(x.mint, x.holder.id) };
}, () => ["/automations"], [
  ["POST", "/automations", "id repetido", x => ({ body: { id: x.id, config: x.mine } })],
  ["POST", "/automations", "config.walletIds", x => ({ body: { id: randomUUID(), config: x.foreign } })],
  ["GET", "/automations/:id", "tarea", x => ({ param: x.id })],
  ["PATCH", "/automations/:id", "tarea de A", x => ({ param: x.id, body: { config: x.mine, label: "Cambio" } })],
  ["PATCH", "/automations/:id", "config.walletIds de A", x => ({ param: x.own, body: { config: x.foreign } })],
  ["GET", "/automations/:id/executions", "historial", x => ({ param: x.id })],
  ["POST", "/automations/:id/start", "iniciar", x => ({ param: x.id })],
  ["POST", "/automations/:id/rerun", "repetir", x => ({ param: x.stopped })],
  ["POST", "/automations/:id/pause", "pausar", x => ({ param: x.running })],
  ["POST", "/automations/:id/resume", "reanudar", x => ({ param: x.paused })],
  ["POST", "/automations/:id/stop", "parar", x => ({ param: x.running })],
  ["POST", "/automations/:id/duplicate", "duplicar", x => ({ param: x.id })],
  ["DELETE", "/automations/:id", "borrar", x => ({ param: x.stopped })],
]);

// Panel de admin (bloque 4): con el id de la cuenta A, B no es «No encontrado» sino 403 en todo el panel, y nada cambia.
// La cobertura completa (crear, restablecer, roles) está en admin.test.ts.
for (const [method, route] of [["POST", "/admin/users/:id/reset-password"], ["POST", "/admin/users/:id/disable"], ["POST", "/admin/users/:id/enable"], ["POST", "/admin/users/:id/role"]] as const) {
  covered.add(method + " /api" + route);
  it(`${method} ${route} · solo el admin`, async () => {
    const { a, b, ctx } = await accounts();
    const before = ctx.auth.user(ctx.uid);
    const r = await b(method, "/api" + route.replace(":id", ctx.uid), { role: "user" });
    expect(r.status).toBe(403);
    expect(ctx.auth.user(ctx.uid)).toEqual(before);
    expect((await a("GET", "/api/auth/me")).status).toBe(200);
  });
}

const exclusions = {
  "GET /api/health": "Estado público sin referencias",
  "POST /api/auth/login": "Inicio de sesión sin id de recurso",
};

it("Cobertura · cada método con parámetro de Fastify tiene un caso", async () => {
  const { app } = await accounts();
  const tree = app.printRoutes({ commonPrefix: false });
  // El árbol combina los nombres del mismo segmento (por ejemplo, :draftId|:id).
  const normalize = (s: string) => s.replace(/:[\w|:]+/g, ":param");
  const registered = new Set<string>();
  const parents: string[] = [];
  // Incluso sin prefijos comunes, Fastify anida /:id/acción debajo de /:id.
  for (const line of tree.split("\n").filter(Boolean)) {
    const row = /^(.*?)[├└]── (\S+)(?: \(([^)]+)\))?$/.exec(line);
    if (!row) throw new Error("Formato desconocido de printRoutes: " + line);
    parents.length = row[1].length / 4;
    parents.push(row[2]);
    const url = parents.join("");
    const methods = row[3]?.split(", ") ?? [];
    for (const method of methods) {
      // Fastify genera HEAD para cada GET. Una ruta HEAD independiente sí cuenta.
      if (method === "HEAD" && methods.includes("GET")) continue;
      const route = method + " " + url;
      if (route in exclusions) continue;
      if (url.includes(":")) registered.add(normalize(route));
    }
  }
  const tested = new Set([...covered].filter(route => route.includes(":")).map(normalize));
  expect([...registered].filter(route => !tested.has(route)), tree).toEqual([]);
  expect([...tested].filter(route => !registered.has(route)), tree).toEqual([]);
});

describe("Listas y P&L", () => {
  let env: Awaited<ReturnType<typeof makeApp>>;
  let a: Call, b: Call, mint: string;
  beforeAll(async () => {
    env = await makeApp();
    a = env.call;
    b = (await env.asNewUser("bruno")).call;
    const x = await history(a);
    mint = x.mint;
    await folder(a, "Privada");
    await post(a, "/address-book", { address: x.holder.address, label: "Destino A" });
    await draft(a, "Pendiente");
    await ok(a, "PUT", "/presets/" + randomUUID(), preset);
    await ok(a, "PUT", "/presets/" + randomUUID(), { ...preset, kind: "task", data: { type: "dca" } });
    await post(a, "/tracker", { mint });
    await task(a, mint, x.holder.id, "DCA de A");
    const op = await post(a, "/operations/preview", { kind: "transfer", fromId: x.funder.id, to: x.holder.address, lamports: amount });
    for (const path of ["/operations/" + op.id, "/rewards/" + x.claim]) {
      await post(a, path + "/execute");
      await finished(a, path);
    }
    // Mantener una cuenta vacía para que el escaneo de rent tenga un control positivo.
    await get(a, "/dashboard?period=all");
  });
  afterAll(async () => { await env?.app.close(); });

  for (const [path, key] of [
    ["/wallets", "wallets"], ["/wallets?archived=1", "wallets"], ["/folders", "folders"],
    ["/address-book"], ["/drafts"], ["/presets?kind=launch"], ["/presets?kind=task"],
    ["/tracker"], ["/tracker?lite=1"], ["/launches"], ["/launches?all=1"], ["/automations"],
    ["/operations"], ["/rewards"], ["/reclaim"], ["/activity?kind=trade"], ["/activity?kind=wallets"],
  ]) {
    it("GET " + path, async () => {
      const field = key ?? "items";
      expect((await get(a, path))[field].length).toBeGreaterThan(0);
      const other = await get(b, path);
      expect.soft(other[field]).toEqual([]);
      if (path === "/rewards") expect.soft(other.funder).toBeNull();
      if (path === "/reclaim") expect.soft(other.total).toBe("0");
    });
  }
  it("GET /activity · sin eventos de A incluso sin filtros", async () => {
    const first = (await get(a, "/activity")).items;
    const other = (await get(b, "/activity")).items;
    expect(first.length).toBeGreaterThan(0);
    expect(other.filter((e: { id: number }) => first.some((f: { id: number }) => e.id === f.id))).toEqual([]);
  });
  it("GET /wallets/balances", async () => {
    expect(Object.keys((await get(a, "/wallets/balances")).balances).length).toBeGreaterThan(0);
    expect((await get(b, "/wallets/balances")).balances).toEqual({});
  });
  it("GET /drafts/latest", async () => {
    expect((await get(a, "/drafts/latest")).draft.name).toBe("Pendiente");
    expect((await get(b, "/drafts/latest")).draft).toBeNull();
  });
  it("GET /automations?mint", async () => {
    const path = "/automations?mint=" + mint;
    expect((await get(a, path)).items).toHaveLength(1);
    expect((await get(b, path)).items).toEqual([]);
  });
  it("GET /dashboard · posiciones, actividad y resultados", async () => {
    const path = "/dashboard?period=all";
    const mine = await get(a, path);
    expect(mine.totals.trades).toBeGreaterThan(0);
    expect(mine.totals.claimsLamports).toBeGreaterThan(0);
    const other = await get(b, path);
    expect.soft(other.counts).toEqual({ wallets: 0, funders: 0, launches: 0, drafts: 0 });
    expect.soft(other.launches).toEqual([]);
    expect.soft(other.balances.totalLamports).toBe("0");
    expect.soft(Object.values(other.totals).every(n => n === 0)).toBe(true);
    expect.soft(other.series.every((p: { pnlLamports: number; cumLamports: number }) => p.pnlLamports === 0 && p.cumLamports === 0)).toBe(true);
  });
  it("GET /dashboard/calendar", async () => {
    const path = "/dashboard/calendar?year=" + new Date().getUTCFullYear();
    expect((await get(a, path)).firstMoveAt).toBeTruthy();
    const other = await get(b, path);
    expect.soft(other.firstMoveAt).toBeNull();
    expect.soft(other.totalLamports).toBe(0);
    expect.soft(other.cells.every((c: { moves: number; pnlLamports: number }) => c.moves === 0 && c.pnlLamports === 0)).toBe(true);
  });
});

describe("Unicidad y claves", () => {
  it("dos órdenes simultáneas con el mismo id no comparten resultados ni firmas", async () => {
    const { a, b, ctx } = await accounts();
    const { mint, holder } = await market(a);
    const y = await wallet(b, "Comprador B", "holder");
    await post(b, "/dev/airdrop", { walletIds: [y.id], sol: 1 });
    const id = randomUUID();
    const calls = [a, b];
    const wallets = [holder, y];
    const sent = ctx.chain.get().ledger!.txs.length;
    const replies = await Promise.all(calls.map((call, i) => call("POST", "/api/trade", { ...buy(mint, wallets[i].id), id })));
    const winner = replies.findIndex(r => r.status === 200);
    expect(winner).toBeGreaterThanOrEqual(0);
    notFound(replies[1 - winner]);
    const done = await finished(calls[winner], "/trade/" + id);
    expect.soft(done.items).toMatchObject([{ walletId: wallets[winner].id, status: "OK" }]);
    notFound(await calls[1 - winner]("GET", "/api/trade/" + id));
    expect(ctx.chain.get().ledger!.txs.length).toBe(sent + 1);
  });
  it("dos PUT simultáneos sobre un mismo draftId nuevo solo guardan el del ganador", async () => {
    const { a, b } = await accounts();
    const url = "/api/drafts/" + randomUUID();
    const calls = [a, b];
    const responses = await Promise.all(calls.map((call, i) => call("PUT", url, { name: "Cuenta " + i })));
    const winner = responses.findIndex(r => r.status === 200);
    expect(winner).toBeGreaterThanOrEqual(0);
    notFound(responses[1 - winner]);
    notFound(await calls[1 - winner]("GET", url));
    expect((await calls[winner]("GET", url)).json.data.name).toBe("Cuenta " + winner);
  });
  it("carpetas con el mismo nombre", async () => {
    const { a, b } = await accounts();
    const first = await folder(a, "Iguales");
    const second = await folder(b, "Iguales");
    expect(second).not.toBe(first);
    await ok(b, "DELETE", "/folders/" + second);
    expect((await get(a, "/folders")).folders).toMatchObject([{ id: first }]);
  });
  it("presets del mismo tipo y nombre", async () => {
    const { a, b } = await accounts();
    const p = await ok(a, "PUT", "/presets/" + randomUUID(), preset);
    const q = await ok(b, "PUT", "/presets/" + randomUUID(), { ...preset, data: { launchMode: "pro" } });
    expect((await get(a, "/presets?kind=launch")).items).toEqual([p]);
    expect((await get(b, "/presets?kind=launch")).items).toEqual([q]);
  });
  it("agenda con la misma dirección y etiquetas distintas", async () => {
    const { a, b } = await accounts();
    const { address } = await wallet(a, "Destino", "holder");
    await post(a, "/address-book", { address, label: "A" });
    await post(b, "/address-book", { address, label: "B" });
    expect.soft((await get(b, "/address-book")).items).toMatchObject([{ address, label: "B" }]);
    await ok(b, "DELETE", "/address-book/" + address);
    expect((await get(a, "/address-book")).items).toMatchObject([{ address, label: "A" }]);
  });
  it("tracker del mismo mint con atribución propia y borrado independiente", async () => {
    const { a, b } = await accounts();
    const { mint } = await market(a);
    await post(a, "/tracker", { mint });
    await post(b, "/tracker", { mint });
    expect.soft((await get(b, "/tracker")).items).toMatchObject([{ mint, own: false }]);
    await ok(b, "DELETE", "/tracker/" + mint);
    expect((await get(a, "/tracker")).items).toMatchObject([{ mint, own: true }]);
  });
  it("cambiar el funder de B conserva el de A", async () => {
    const { a, b } = await accounts();
    const first = await wallet(a, "A", "funder");
    await wallet(b, "B", "funder");
    const second = await wallet(b, "Preferido", "funder");
    await post(b, "/funders/default", { id: second.id });
    expect.soft((await get(a, "/rewards")).funder?.id).toBe(first.id);
    expect.soft((await get(b, "/rewards")).funder?.id).toBe(second.id);
  });
  it("un mint vanity de A no puede ligarse a un borrador de B por importación", async () => {
    const { a, b } = await accounts();
    const key = secret();
    const pathA = "/launches/" + await draft(a, "Vanity A") + "/vanity";
    const pathB = "/launches/" + await draft(b, "Vanity B") + "/vanity";
    const original = await post(a, pathA + "/import", { secret: key });
    const r = await b("POST", "/api" + pathB + "/import", { secret: key });
    expect.soft([400, 409]).toContain(r.status);
    expect.soft((await get(b, pathB)).bound).toBeNull();
    expect(await get(a, pathA)).toEqual(original);
  });
  for (const kind of ["wallet", "mint"]) {
    it("importar en B una clave de " + kind + " de A devuelve un error genérico", async () => {
      const { a, b } = await accounts();
      const text = secret();
      const user = (await get(a, "/auth/me")).user;
      const path = kind === "wallet" ? "/wallets" : "/launches/" + await draft(a, "Vanity") + "/vanity";
      if (kind === "wallet") expect((await post(a, "/wallets/import", { text })).rows[0].status).toBe("imported");
      else expect((await post(a, path + "/import", { secret: text })).bound).toBeTruthy();
      const before = await get(a, path);
      const r = await b("POST", "/api/wallets/import", { text });
      // Importación en bloque: cada fila lleva su estado. Una clave que ya es de otra cuenta se marca igual que un
      // duplicado propio («Ya existe»), sin importarla ni decir de quién es.
      expect(r.status).toBe(200);
      expect.soft(r.json.rows[0]).toMatchObject({ status: "duplicate", reason: "Ya existe" });
      const response = r.raw.toString();
      for (const value of [user.id, user.username, text, before.wallets?.[0].id, before.wallets?.[0].label].filter(Boolean)) {
        expect.soft(response.includes(value), "La respuesta revela datos privados").toBe(false);
      }
      expect.soft(await get(a, path)).toEqual(before);
      expect.soft((await get(b, "/wallets")).wallets.length).toBe(0);
    });
  }
});

describe("Live", () => {
  // El mint es público. Los campos de cuenta se verifican con dos sesiones simultáneas.
  covered.add("GET /api/live/:mint/report");
  covered.add("GET /api/launches/:id/report");
  covered.add("GET /api/trade/:id/report");
  it("Informes de ejecución (/live/:mint/report, /launches/:id/report, /trade/:id/report) · solo admin y propiedad estricta", async () => {
    const { a, b, ctx, app } = await accounts();
    const { mint, launchId, order, dev, holder, seller } = await history(a);

    // 1) Sin sesión: 401 en todas las rutas de informes
    for (const url of [`/api/live/${mint}/report`, `/api/launches/${launchId}/report`, `/api/trade/${order}/report`]) {
      const unauth = await app.inject({ method: "GET", url, headers: { host: "127.0.0.1:4318" } });
      expect(unauth.statusCode).toBe(401);
    }

    // 2) Usuario normal B (incluso con su propia orden): 403 en todas las rutas de informes
    const buyer = await wallet(b, "Comprador B", "holder");
    await post(b, "/dev/airdrop", { walletIds: [buyer.id], sol: 1 });
    const bOrder = await trade(b, buy(mint, buyer.id));
    expect((await b("GET", `/api/live/${mint}/report`)).status).toBe(403);
    expect((await b("GET", `/api/launches/${launchId}/report`)).status).toBe(403);
    expect((await b("GET", `/api/trade/${order}/report`)).status).toBe(403);
    expect((await b("GET", `/api/trade/${bOrder}/report`)).status).toBe(403);

    // 3) Segundo admin A2: puede ver informes PROPIOS (200), pero nunca los de A (404 / vacío)
    const { call: a2 } = await (async () => {
      const created = await ctx.auth.createUser({ username: "admin2-" + randomUUID().slice(0, 6), password: "correct horse battery staple", role: "admin", mustChangePassword: false }, ctx.uid);
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "127.0.0.1:4318", origin: "http://127.0.0.1:4317", "content-type": "application/json" },
        payload: JSON.stringify({ username: created.username, password: "correct horse battery staple" }),
      });
      const cookie = String(loginRes.headers["set-cookie"] ?? "").split(";")[0];
      return {
        id: created.id,
        call: async (method: "GET", url: string) => {
          const r = await app.inject({ method, url, headers: { host: "127.0.0.1:4318", origin: "http://127.0.0.1:4317", cookie } });
          return { status: r.statusCode, json: r.json() };
        },
      };
    })();

    expect((await a("GET", `/api/launches/${launchId}/report`)).status).toBe(200);
    expect((await a("GET", `/api/trade/${order}/report`)).status).toBe(200);
    expect((await a2("GET", `/api/launches/${launchId}/report`)).status).toBe(404);
    expect((await a2("GET", `/api/trade/${order}/report`)).status).toBe(404);
    const repA = await get(a, `/live/${mint}/report`);
    const repA2 = await a2("GET", `/api/live/${mint}/report`);
    expect(repA2.status).toBe(200);
    expect(repA.launches.some((l: { id: string }) => l.id === launchId)).toBe(true);
    expect(repA2.json.launches).toEqual([]);
    expect(repA2.json.orders).toEqual([]);
    const rawA2 = JSON.stringify(repA2.json);
    for (const secretVal of [launchId, dev.id, dev.label, holder.id, holder.label, seller.id, seller.label, buyer.id, buyer.label]) {
      expect(rawA2.includes(secretVal)).toBe(false);
    }
  });
  for (const suffix of ["", "/holders", "/position"]) {
    covered.add("GET /api/live/:mint" + suffix);
    it("GET /live/:mint" + suffix + " · en paralelo y con caché caliente", async () => {
      const { a, b, ctx } = await accounts();
      const { mint, launchId, dev, holder, seller } = await history(a);
      const buyer = await wallet(b, "Comprador B", "holder");
      await post(b, "/dev/airdrop", { walletIds: [buyer.id], sol: 1 });
      await trade(b, buy(mint, buyer.id));
      const path = "/live/" + mint;
      await vi.waitFor(async () => expect((await get(a, path)).trades).toHaveLength(5));
      type Trade = { user: string; side: string; lamports: string };
      const events: Trade[] = (await get(a, path)).trades;
      const sold = events.filter(t => t.user === seller.address);
      expect(sold).toHaveLength(2);
      const realized = sold.reduce((sum, t) => sum + (t.side === "sell" ? 1 : -1) * Number(t.lamports), 0);
      expect(realized).not.toBe(0);
      const all = [dev, holder, seller, buyer];
      const check = async (call: Call) => {
        const view = await get(call, path + suffix);
        const mine = call === a ? [dev, holder, seller] : [buyer];
        const active = mine.filter(w => w !== seller);
        if (suffix === "/position") {
          const balances = await Promise.all(active.map(w => ctx.chain.get().reader.tokenBalance(mint, w.address)));
          const cost = events.filter(t => active.some(w => w.address === t.user)).reduce((n, t) => n + Number(t.lamports), 0);
          expect.soft(view.items.map((w: { walletId: string }) => w.walletId).sort()).toEqual(mine.map(w => w.id).sort());
          expect.soft(view.total).toMatchObject({
            tokens: String(balances.reduce((n, m) => n + m, 0n)), costLamports: cost, realizedLamports: call === a ? realized : 0,
          });
        } else if (suffix === "/holders") {
          for (const w of [dev, holder, buyer]) {
            const item = view.items.find((i: { owner: string }) => i.owner === w.address);
            expect.soft(item).toMatchObject({ own: mine.includes(w) ? { id: w.id, label: w.label } : null });
          }
        } else {
          expect.soft(view.token).toMatchObject({ own: call === a, launchId: call === a ? launchId : null });
          expect.soft([...view.token.launchWallets].sort()).toEqual(call === a ? [dev.id, holder.id].sort() : []);
          expect.soft(view.trades).toHaveLength(5);
          for (const event of view.trades) {
            const w = mine.find(w => w.address === event.user);
            expect.soft(event.own).toEqual(w ? { id: w.id, label: w.label } : null);
          }
        }
        for (const w of all.filter(w => !mine.includes(w))) expect.soft(JSON.stringify(view)).not.toContain(w.id);
      };
      await Promise.all([check(a), check(b)]);
      await Promise.all([check(b), check(a)]);
    });
  }

  covered.add("GET /api/live/:mint/image");
  it("GET /live/:mint/image · el prevuelo de A no publica la imagen", async () => {
    const { a, b } = await accounts();
    const cfg = await config(a, await portfolio(a, "A"), "Inédito");
    const prepared = await post(a, "/launches/preflight", cfg);
    expect(prepared.preflight.ok).toBe(true);
    const url = "/api/live/" + prepared.mint + "/image";
    // El propietario puede obtener la imagen o reservarla solo para el asistente. B nunca la recibe.
    await a("GET", url);
    const r = await b("GET", url);
    expect(r.status).toBe(404);
  });
  it("POST /launches/clone · un mint sin publicar no revela el borrador de A", async () => {
    const { a, b } = await accounts();
    const cfg = await config(a, await portfolio(a, "A"), "Inédito");
    const { mint } = await post(a, "/launches/preflight", cfg);
    const r = await b("POST", "/api/launches/clone", { mint });
    expect.soft([404, 422]).toContain(r.status);
    expect.soft(r.raw.toString()).not.toContain(cfg.name);
  });
  it("Launch Guard de A cuenta la compra de B como externa", async () => {
    const { a, b, ctx } = await accounts();
    const owner = await portfolio(a, "A");
    const buyer = await wallet(b, "Comprador", "holder");
    await post(b, "/dev/airdrop", { walletIds: [buyer.id], sol: 2 });
    const cfg = await config(a, owner, "Guardia");
    let bought = false;
    ctx.launches.testHooks.beforeBuy = async (id, ord) => {
      if (ord !== 0) return;
      const { mint } = await get(a, "/launches/" + id);
      await trade(b, buy(mint, buyer.id));
      bought = true;
    };
    const v = await post(a, "/launches/launch", { ...cfg, guard: { thresholdLamports: amount, windowSec: 120, whitelist: [] } });
    const done = await finished(a, "/launches/" + v.id, "DONE");
    expect(bought).toBe(true);
    expect(done.buys[0]).toMatchObject({ status: "SKIPPED", reason: expect.stringMatching(/Launch Guard/) });
  });
});

describe("Firma y transferencias", () => {
  it("recuperar rent como A no expone el recibo a B", async () => {
    const { a, b } = await accounts();
    const { rent } = await history(a);
    const path = "/reclaim/" + rent;
    await post(a, path + "/execute");
    const done = await finished(a, path);
    expect(BigInt(done.items[0].received)).toBeGreaterThan(0n);
    notFound(await b("GET", "/api" + path));
    expect(await get(a, path)).toEqual(done);
  });
  it("una orden de B no llega a firmar ni emitir con la wallet de A", async () => {
    const { a, b, ctx } = await accounts();
    const { mint, holder } = await market(a);
    const order = buy(mint, holder.id);
    const chain = ctx.chain.get();
    const tokens = () => chain.reader.tokenBalance(mint, holder.address);
    const before = await tokens();
    const sign = vi.spyOn(ctx.vault, "signMessage");
    const send = vi.spyOn(chain.sender, "send");
    const r = await b("POST", "/api/trade", order);
    if (r.status === 200) await ctx.trading.waitIdle(order.id);
    expect.soft(sign.mock.calls.length).toBe(0);
    expect.soft(send.mock.calls.length).toBe(0);
    expect.soft(await tokens()).toBe(before);
    notFound(r);
    notFound(await a("GET", "/api/trade/" + order.id));
  });
  it("una transferencia de SOL a B es externa y el delta de A incluye el importe", async () => {
    const { a, b, ctx } = await accounts();
    const x = await portfolio(a, "A");
    const y = await wallet(b, "Destino B", "holder");
    const plan = await post(a, "/operations/preview", { kind: "transfer", fromId: x.funder.id, to: y.address, lamports: amount });
    expect.soft(plan.kind).toBe("withdraw");
    expect.soft(plan.items[0].toLabel).toBeNull();
    await post(a, "/operations/" + plan.id + "/execute");
    const done = await finished(a, "/operations/" + plan.id);
    await get(a, "/dashboard");
    const row = ctx.db().prepare("SELECT own_delta, chain_fee FROM tx WHERE signature = ?").get(done.items[0].signature) as { own_delta: number; chain_fee: number };
    expect(row.own_delta).toBe(-Number(amount) - row.chain_fee);
  });
  it("un envío de tokens a B no muestra su etiqueta a A", async () => {
    const { a, b } = await accounts();
    const { mint, holder } = await market(a);
    const y = await wallet(b, "Destino B", "holder");
    const body = { id: randomUUID(), walletIds: [holder.id], mint, pct: 10, to: y.address };
    const p = await post(a, "/tokens/send/preview", body);
    expect.soft(p.to.own).toBeNull();
    expect(JSON.stringify(p)).not.toContain(y.label);
  });
});

describe("Ajustes", () => {
  const globals = {
    rpcPrimaryHttp: "http://127.0.0.1:9991", rpcPrimaryWs: "ws://127.0.0.1:9992",
    rpcBackupHttp: "http://127.0.0.1:9993", rpcBackupWs: "ws://127.0.0.1:9994",
    rpcKey: "rpc-ficticio", rpcBackupKey: "respaldo-ficticio", ipfsKey: "ipfs-ficticio",
    rpcMaxRps: 37, rpcSendPerSec: 3, jitoEndpoint: "https://ejemplo.invalid", ipfsGateway: "https://ejemplo.invalid/ipfs/", snipeEarly: false,
  };
  for (const [field, value] of Object.entries(globals)) {
    it("PUT /settings · solo admin puede cambiar " + field, async () => {
      const { a, b } = await accounts();
      const before = await get(a, "/settings");
      const r = await b("PUT", "/api/settings", { [field]: value });
      expect.soft(r.status).toBe(403);
      expect(await get(a, "/settings")).toEqual(before);
    });
  }
  it("GET /settings · sin URLs RPC ni indicadores de claves", async () => {
    const { a, b } = await accounts();
    await ok(a, "PUT", "/settings", globals);
    const settings = await get(b, "/settings");
    expect.soft(Object.keys(settings).filter(k => /KeySet$|^rpc(Primary|Backup)(Http|Ws)$/.test(k))).toEqual([]);
    for (const value of [globals.rpcPrimaryHttp, globals.rpcPrimaryWs, globals.rpcBackupHttp, globals.rpcBackupWs]) {
      expect.soft(JSON.stringify(settings)).not.toContain(value);
    }
  });
  it("50 % para todos aunque el RPC arrastre los valores antiguos, respetando cada preferencia personal", async () => {
    const { a, b, ctx } = await accounts();
    kvSet(ctx.db(), "settings", JSON.stringify({ slippageBuyPct: 15, slippageSellPct: 5 }));
    for (const account of [a, b]) {
      expect(await get(account, "/settings")).toMatchObject({ slippageBuyPct: 50, slippageSellPct: 50 });
      expect((await get(account, "/chain/status")).slippage).toEqual({ buy: 50, sell: 50 });
    }
    await ok(b, "PUT", "/settings", { slippageSellPct: 5 });
    await ok(a, "PUT", "/settings", { rpcMaxRps: 10 });
    expect((await get(a, "/chain/status")).slippage).toEqual({ buy: 50, sell: 50 });
    expect((await get(b, "/chain/status")).slippage).toEqual({ buy: 50, sell: 5 });
  });
  it("preferencias de B sin cambiar A ni reiniciar el RPC", async () => {
    const { a, b, ctx } = await accounts();
    const mine = await get(a, "/settings");
    const changes = { slippageBuyPct: 9, slippageSellPct: 7, priorityFeeSol: 0.0004, jitoTipSol: 0.002, jitoBundleTipSol: 0.003, keyboardLayout: "azerty", theme: "light" };
    const reload = vi.spyOn(ctx.chain, "reload");
    await ok(b, "PUT", "/settings", changes);
    expect.soft(await get(b, "/settings")).toMatchObject(changes);
    expect((await get(b, "/chain/status")).slippage).toEqual({ buy: 9, sell: 7 });
    expect((await get(a, "/chain/status")).slippage).toEqual({ buy: mine.slippageBuyPct, sell: mine.slippageSellPct });
    expect.soft(await get(a, "/settings")).toEqual(mine);
    expect(reload.mock.calls.length).toBe(0);
  });
  it("GET /diagnostics · solo admin", async () => {
    const { a, b } = await accounts();
    expect((await a("GET", "/api/diagnostics")).status).toBe(200);
    expect((await b("GET", "/api/diagnostics")).status).toBe(403);
  });
});

describe("Reinicio", () => {
  for (const mode of ["lista", "acuse ajeno", "acuse propio", "acuse total"]) {
    it("/auth/me y /auth/paused/ack · " + mode, async () => {
      const env = await makeApp();
      const snapshot = tmpDir();
      let first: string, second: string;
      try {
        const { call: a } = env;
        const { call: b } = await env.asNewUser("bruno");
        const { mint, holder } = await market(a);
        first = await task(a, mint, holder.id, "Tarea A");
        second = await task(b, mint, (await wallet(b, "B", "holder")).id, "Tarea B");
        for (const [call, id] of [[a, first], [b, second]] as const) {
          expect((await post(call, "/automations/" + id + "/start")).status).toBe("RUNNING");
        }
        // El cierre ordenado también pausa. Reabrir la copia anterior al cierre ejercita el arranque.
        await env.ctx.db().backup(join(snapshot, "nebula.sqlite"));
      } finally {
        await env.app.close();
      }
      const reopened = await makeApp(snapshot);
      try {
        const { call: a, request } = reopened;
        const cookie = await loginCookie(reopened.app, "bruno", PW);
        const b: Call = (...args) => request(cookie, ...args);
        const paused = async (call: Call) => (await get(call, "/auth/me")).paused.map((p: { id: string }) => p.id);
        expect((await get(a, "/automations/" + first)).status).toBe("PAUSED");
        expect((await get(b, "/automations/" + second)).status).toBe("PAUSED");
        if (mode === "acuse ajeno") notFound(await b("POST", "/api/auth/paused/ack", { ids: [first] }));
        if (mode === "acuse propio" || mode === "acuse total") {
          const r = await post(b, "/auth/paused/ack", mode === "acuse propio" ? { ids: [second] } : {});
          expect.soft(r.paused).toEqual([]);
          expect.soft(await paused(b)).toEqual([]);
        } else {
          expect.soft(await paused(b)).toEqual([second]);
        }
        expect(await paused(a)).toEqual([first]);
      } finally {
        await reopened.app.close();
      }
    });
  }
});

describe("Tabla de direcciones (global, solo admin)", () => {
  it("una cuenta normal no la crea, no la cierra ni la ve; con wallets de A, tampoco", async () => {
    const { a, b, ctx } = await accounts();
    const x = await portfolio(a, "A");
    await post(a, "/launches/alt", { payerWalletId: x.dev.id });
    const before = await get(a, "/launches/alt");
    const sent = ctx.chain.get().ledger!.txs.length;
    for (const [method, url, body] of [
      ["GET", "/api/launches/alt", undefined],
      ["POST", "/api/launches/alt", { payerWalletId: x.dev.id }],
      ["POST", "/api/launches/alt/deactivate", {}],
      ["POST", "/api/launches/alt/close", { recipientId: x.funder.id }],
    ] as const) {
      const r = await b(method, url, body);
      expect.soft(r.status, url).toBe(403);
    }
    expect(await get(a, "/launches/alt")).toEqual(before);
    expect(ctx.chain.get().ledger!.txs.length).toBe(sent);
  });
});
