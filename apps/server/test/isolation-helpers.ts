import { randomUUID } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import type { WalletDto } from "@nebula/shared";
import { expect, onTestFinished, vi } from "vitest";
import { b58encode } from "../src/base58";
import { makeApp } from "./helpers";

export type Call = Awaited<ReturnType<typeof makeApp>>["call"];

/** Detiene las llamadas a `obj[key]` que cumplan `when(n)` hasta `release()`. `calls()` cuenta todas. */
export function gate<T extends object>(obj: T, key: keyof T, when: (n: number, args: any[]) => boolean = () => true) {
  const orig = obj[key] as unknown as (...a: unknown[]) => Promise<unknown>;
  let n = 0;
  let open!: () => void;
  let hit!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const entered = new Promise<void>((r) => (hit = r));
  (obj as Record<string, unknown>)[key as string] = async (...args: unknown[]) => {
    if (when(++n, args)) {
      hit();
      await opened;
    }
    return orig.apply(obj, args);
  };
  onTestFinished(() => void ((obj as Record<string, unknown>)[key as string] = orig));
  return { entered, release: () => open(), calls: () => n };
}

/** Desactivar y reactivar la cuenta en el mismo instante: solo la generación lo delata. */
export const flip = (ctx: Awaited<ReturnType<typeof accounts>>["ctx"], id: string, actor = ctx.uid) => {
  ctx.setUserDisabled(id, true, actor);
  ctx.setUserDisabled(id, false, actor);
};

export type Method = Parameters<Call>[0];
export const secret = () => b58encode(Keypair.generate().secretKey);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Los errores al preparar datos se distinguen del rechazo que se espera de B.
// No incluir los cuerpos de las peticiones (importación y exportación de claves).
export async function ok(call: Call, method: Method, path: string, body?: unknown) {
  const r = await call(method, "/api" + path, body);
  expect(r.status, `${method} ${path} · ${r.json?.message ?? ""}`).toBe(200);
  return r.json;
}
export const get = (call: Call, path: string) => ok(call, "GET", path);
export const post = (call: Call, path: string, body?: unknown) => ok(call, "POST", path, body);

export async function accounts() {
  const env = await makeApp();
  onTestFinished(async () => {
    env.ctx.vanity.cancelAll();
    await env.app.close();
  });
  const { call: b } = await env.asNewUser("bruno");
  return { ...env, a: env.call, b };
}

export async function wallet(call: Call, labelPrefix: string, role: "dev" | "holder" | "funder") {
  const body = role === "funder" ? { kind: role } : { role };
  const { created, wallets } = await post(call, "/wallets", { count: 1, labelPrefix, ...body });
  return (wallets as WalletDto[]).find(w => w.id === created[0])!;
}

export async function portfolio(call: Call, prefix: string) {
  const dev = await wallet(call, prefix + " Dev", "dev");
  const holder = await wallet(call, prefix + " Holder", "holder");
  const funder = await wallet(call, prefix + " Funder", "funder");
  const walletIds = [dev.id, holder.id, funder.id];
  expect((await post(call, "/dev/airdrop", { walletIds, sol: 5 })).ok).toBe(3);
  return { dev, holder, funder };
}

export async function draft(call: Call, name: string) {
  const id = randomUUID();
  return (await ok(call, "PUT", "/drafts/" + id, { name, symbol: "ISO" })).id as string;
}

export async function config(call: Call, owner: Awaited<ReturnType<typeof portfolio>>, name: string) {
  const draftId = await draft(call, name);
  const { cid: imageCid } = await post(call, "/launches/media", { fileB64: PNG, contentType: "image/png" });
  // La tabla de direcciones es infraestructura global (solo programas fijos) y solo la crea el admin: a una cuenta
  // normal le responde 403 y usa la que ya existe.
  const alt = await call("POST", "/api/launches/alt", { payerWalletId: owner.dev.id });
  expect([200, 403]).toContain(alt.status);
  return {
    draftId, name, symbol: "ISO", imageCid, mode: "quick", feeMode: "creator", feeAck: true,
    devWalletId: owner.dev.id, devBuyLamports: "300000000", slippagePct: 15,
    holders: [{ walletId: owner.holder.id, lamports: "100000000" }],
  };
}

// Leer por HTTP conserva la sesión incluso si cambia la firma interna de los motores.
export async function finished(call: Call, path: string, status = "COMPLETED") {
  return vi.waitFor(async () => {
    const view = await get(call, path);
    expect(view.status, path).toBe(status);
    return view;
  }, { interval: 10, timeout: 3000 });
}

export async function launch(call: Call, cfg: Awaited<ReturnType<typeof config>>) {
  const v = await post(call, "/launches/launch", cfg);
  expect(v.preflight?.ok, JSON.stringify(v.preflight)).toBe(true);
  const done = await finished(call, "/launches/" + v.id, "DONE");
  expect(done.buys[0].status).toBe("OK");
  return { launchId: done.id as string, mint: done.mint as string };
}

export const buy = (mint: string, walletId: string) => ({
  id: randomUUID(), mint, walletIds: [walletId], side: "buy", lamportsEach: "50000000", slippagePct: 15,
});
export async function trade(call: Call, body: object) {
  const { id } = await post(call, "/trade", body);
  const order = await finished(call, "/trade/" + id);
  expect(order.items[0].status).toBe("OK");
  return id as string;
}
export const dca = (mint: string, walletId: string) => ({
  type: "dca", side: "buy", mint, walletIds: [walletId], amount: { kind: "fixed", each: "10000000" },
  intervalSec: 60, startDelaySec: 600, end: { kind: "amount", totalAmount: "30000000" },
});
export const task = async (call: Call, mint: string, walletId: string, label: string) =>
  (await post(call, "/automations", { id: randomUUID(), label, config: dca(mint, walletId) })).id as string;

export async function market(call: Call) {
  const owner = await portfolio(call, "A");
  const cfg = await config(call, owner, "Mercado de A");
  const { launchId, mint } = await launch(call, cfg);
  return { ...owner, launchId, mint };
}

export async function history(call: Call) {
  const m = await market(call);
  const { mint, dev, funder } = m;
  const seller = await wallet(call, "A Venta", "holder");
  await post(call, "/dev/airdrop", { walletIds: [seller.id], sol: 1 });
  const order = await trade(call, buy(mint, seller.id));
  await trade(call, { id: randomUUID(), mint, side: "sell", pct: 100, walletIds: [seller.id], slippagePct: 15 });
  const claim = await post(call, "/rewards/preview", { walletIds: [dev.id], fund: true });
  const rent = await post(call, "/reclaim/preview", { walletIds: [seller.id], toId: funder.id });
  expect(BigInt(claim.totals.net)).toBeGreaterThan(0n);
  expect(rent.totals.accounts).toBe(1);
  return { ...m, seller, order, claim: claim.id as string, rent: rent.id as string };
}
