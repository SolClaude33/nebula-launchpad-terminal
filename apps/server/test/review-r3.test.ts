// Revisión de los bloques 1 a 3, ronda 3. Solo datos temporales y cadena simulada.
import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ComputeBudgetInstruction, Keypair, SystemInstruction, TransactionMessage, type VersionedTransaction } from "@solana/web3.js";
import { SolanaSender } from "../src/chain/sender";
import { createChain } from "../src/chain";
import { RpcPool } from "../src/chain/rpc";
import { migrate, MIGRATIONS } from "../src/db";
import { addPaused, pausedList } from "../src/tasks";
import { OWNER, ownerDb, PW } from "./helpers";
import { accounts, buy, flip, gate, market, portfolio, post, trade } from "./isolation-helpers";

// Permite forzar en el servidor el UUID de una orden que ya existe.
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

describe("M2 · ids exclusivos y pausas antiguas", () => {
  const previews = (m: Awaited<ReturnType<typeof market>>) => ({
    operation: ["/operations/preview", { kind: "transfer", fromId: m.funder.id, to: m.dev.address, lamports: "1000000" }],
    claim: ["/rewards/preview", { walletIds: [m.dev.id] }],
    reclaim: ["/reclaim/preview", { walletIds: [m.holder.id], toId: m.funder.id }],
  } as const);

  it.each(["operation", "claim", "reclaim"] as const)("orden y %s se rechazan en ambos sentidos", async (kind) => {
    const { a } = await accounts();
    const m = await market(a);
    const [path, body] = previews(m)[kind];
    const order = buy(m.mint, m.holder.id);
    await trade(a, order);
    const { id } = await post(a, path, body);
    const collision = await a("POST", "/api/trade", { ...order, id });
    expect.soft(collision.status).toBe(404);
    vi.mocked(randomUUID).mockReturnValueOnce(order.id);
    expect((await a("POST", "/api" + path, body)).status).toBe(404);
  });

  it("la migración reserva los tres tipos de vista previa existentes", () => {
    const db = ownerDb();
    try {
      db.prepare("INSERT INTO operation(id, kind, status, plan, fee_total, created_at, updated_at, user_id) VALUES('o', 'transfer', 'PREVIEW', '{}', 0, 1, 1, ?)").run(OWNER);
      db.prepare("INSERT INTO claim(id, status, created_at, updated_at, user_id) VALUES('c', 'PREVIEW', 2, 2, ?)").run(OWNER);
      db.prepare("INSERT INTO reclaim(id, status, to_wallet_id, created_at, updated_at, user_id) VALUES('r', 'PREVIEW', 'w', 3, 3, ?)").run(OWNER);
      db.pragma(`user_version = ${MIGRATIONS.findIndex((sql) => sql.includes("CREATE INDEX client_id_by_id")) + 1}`);
      migrate(db);
      expect(db.prepare("SELECT kind, id FROM client_id WHERE user_id = ? ORDER BY created_at").all(OWNER)).toEqual([
        { kind: "operation", id: "o" }, { kind: "claim", id: "c" }, { kind: "reclaim", id: "r" },
      ]);
    } finally {
      db.close();
    }
  });

  it.each(["trade", "operations", "acuse parcial", "acuse total"])("colisión histórica en %s da 409 sin cambiar nada", async (action) => {
    const { ctx, a } = await accounts();
    const db = ctx.db();
    const id = randomUUID();
    db.prepare("INSERT INTO trade_order(id, mint, side, status, config, created_at, updated_at, user_id) VALUES(?, 'm', 'buy', 'PAUSED', '{}', 0, 0, ?)").run(id, ctx.uid);
    db.prepare("INSERT INTO operation(id, kind, status, plan, fee_total, created_at, updated_at, user_id) VALUES(?, 'transfer', 'PAUSED', ?, 0, 0, 0, ?)").run(id, JSON.stringify({ items: [], chunks: [] }), ctx.uid);
    for (const kind of ["orden", "operación"]) addPaused(db, ctx.uid, { id, kind, label: kind });
    addPaused(db, ctx.uid, { id: "otro", kind: "rent", label: "Rent" });
    const before = pausedList(db, ctx.uid);
    const res = action.startsWith("acuse")
      ? await a("POST", "/api/auth/paused/ack", action === "acuse total" ? {} : { ids: ["otro", id] })
      : await a("POST", `/api/${action}/${id}/resume`, {});
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("AMBIGUOUS_PAUSE");
    expect(pausedList(db, ctx.uid)).toEqual(before);
    for (const table of ["trade_order", "operation"]) {
      expect(db.prepare(`SELECT status, updated_at FROM ${table} WHERE user_id = ? AND id = ?`).get(ctx.uid, id)).toEqual({ status: "PAUSED", updated_at: 0 });
    }
  });
});

describe("B3 · revocación durante una espera", () => {
  it.each(["ensure", "deactivate", "close"])("ALT %s conserva la generación de entrada hasta el envío", async (action) => {
    const { ctx, a } = await accounts();
    const admin = await ctx.auth.createUser({ username: "admin2", password: PW, role: "admin", mustChangePassword: false }, ctx.uid);
    const { funder } = await portfolio(a, "A");
    const table = { address: Keypair.generate().publicKey.toBase58(), authority: funder.address, lamports: 1000000n };

    // Usar la cola, el gestor ALT y el sender reales. Solo se sustituye el RPC y lo que se lee de la cadena.
    const rpc = {
      getSlot: async () => 1000,
      getLatestBlockhash: async () => ({ blockhash: table.address, lastValidBlockHeight: 1100 }),
      simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
      sendRawTransaction: vi.fn(async () => "firma"),
      // Si salió, basta con contar el envío, sin esperar a que se active la tabla.
      confirmTransaction: async () => ({ value: { err: "fallo simulado" } }),
    };
    vi.spyOn(RpcPool.prototype, "start").mockImplementation(() => {});
    vi.spyOn(RpcPool.prototype, "run").mockImplementation(async (fn) => fn(rpc as never));
    onTestFinished(() => void vi.restoreAllMocks());
    const chain = createChain({ profile: "test", mode: "rpc", endpoints: [{ http: "http://127.0.0.1:8899" }], db: ctx.db, sign: () => new Uint8Array(64), priorityMicroLamports: () => 0 });
    const alt = chain.launchAlt;
    ctx.chain.get().launchAlt = alt;
    alt.closing = async () => action === "close"
      ? { current: null, closing: { ...table, deactivationSlot: 1, slotsLeft: 0 } }
      : { current: table, closing: null };
    alt.status = async () => ({ ready: false, address: null, keys: 0, rentLamports: 0n });
    chain.adapter.buildCreateTx = async () => ({ kind: "create", payer: funder.address, signers: [funder.address], payload: { instructions: [] } });

    // ensure no consulta altInfo antes de entrar en la cola. Detenerlo justo al entrar en el gestor.
    const g = gate(alt, action === "ensure" ? "ensure" : "closing");
    const p = a("POST", "/api/launches/alt" + (action === "ensure" ? "" : "/" + action), { payerWalletId: funder.id, recipientId: funder.id });
    await g.entered;
    flip(ctx, ctx.uid, admin.id);
    g.release();
    const res = await p;
    expect(rpc.sendRawTransaction.mock.calls).toHaveLength(0);
    expect(res).toMatchObject({ status: 403, json: { code: "ACCOUNT_DISABLED" } });
  });

  it("migrar tras revocar la cuenta durante tokenInfo no emite la transacción", async () => {
    const { ctx, a, b } = await accounts();
    const m = await market(a);
    const { funder } = await portfolio(b, "B");
    const user = (await b("GET", "/api/auth/me")).json.user.id;
    await post(a, "/dev/airdrop", { walletIds: [m.holder.id], sol: 100 });
    await trade(a, { ...buy(m.mint, m.holder.id), lamportsEach: "90000000000", slippagePct: 5 });
    const chain = ctx.chain.get();
    expect((await chain.adapter.tokenInfo(m.mint)).venue).toBe("migrating");
    const g = gate(chain.adapter, "tokenInfo");
    const p = b("POST", "/api/dev/migrate", { mint: m.mint, payerWalletId: funder.id });
    await g.entered;
    flip(ctx, user);
    g.release();
    const res = await p;
    expect(chain.ledger!.sent.has(`migrate:${m.mint}`)).toBe(false);
    expect(res).toMatchObject({ status: 403, json: { code: "ACCOUNT_DISABLED" } });
  });
});

it("M1 · presign conserva precio y propina por tipo mientras espera el blockhash", async () => {
  const db = ownerDb();
  onTestFinished(() => void db.close());
  const payer = Keypair.generate().publicKey.toBase58();
  const rpc = { getLatestBlockhash: async () => ({ blockhash: payer, lastValidBlockHeight: 1000 }) };
  const pool = { run: async <T>(fn: (c: typeof rpc) => Promise<T>) => fn(rpc) } as unknown as RpcPool;
  const settings = { price: 123, tipLamports: 4000n, enabled: true, simulated: true, endpoint: "" };
  const sender = new SolanaSender(pool, () => db, () => new Uint8Array(64), {
    computeUnitLimit: 200000, priorityMicroLamports: () => settings.price, jito: () => settings,
  });
  const g = gate(rpc, "getLatestBlockhash");
  const pending = sender.presign(OWNER, (["buy", "transfer"] as const).map((kind) => ({
    tx: { kind, payer, signers: [payer], payload: { instructions: [] } }, idempotencyKey: kind,
  })));
  await g.entered;
  settings.price = 987;
  settings.tipLamports = 9000n;
  g.release();
  // Leer las instrucciones que se han firmado, además de comprobar que transfer no paga propina.
  const [buy, transfer] = (await pending).map(({ raw }) => TransactionMessage.decompile((raw as { vtx: VersionedTransaction }).vtx.message).instructions);
  expect(ComputeBudgetInstruction.decodeSetComputeUnitPrice(buy[1]).microLamports).toBe(123n);
  expect(SystemInstruction.decodeTransfer(buy[2]).lamports).toBe(4000n);
  expect(transfer).toHaveLength(2);
});
