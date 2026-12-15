// Revisión de los bloques 1 a 3, ronda 3. Solo datos temporales y cadena simulada.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { migrate, MIGRATIONS } from "../src/db";
import { addPaused, pausedList } from "../src/tasks";
import { OWNER, ownerDb } from "./helpers";
import { accounts, buy, market, post, trade } from "./isolation-helpers";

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
