// REQ-WAL-008 / REQ-FUND-003: movimientos de SOL como operaciones del servidor.
// preview → guarda el plan; execute → ejecuta ESE plan; cada tx usa la idempotency key op:<id>:<chunk>.
// Al bloquear o reiniciar, lo RUNNING pasa a PAUSED y se reanuda solo con confirmación.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DB } from "./db";
import { logActivity } from "./db";
import { notFound } from "./owner";
import { addPaused, assertUnambiguousPauses } from "./tasks";
import { claimId } from "./client-ids";
import type { Vault } from "./signer";
import { VaultError } from "./signer";
import type { ChainManager } from "./chain-manager";
import { isOnCurve, isValidAddress } from "./chain/transfers";
import type { PreparedTx } from "./chain/types";
import { assertActive, generation } from "./active";

export const OperationInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("transfer"), fromId: z.string(), to: z.string().trim(), lamports: z.string().regex(/^\d+$/).optional(), max: z.boolean().optional() }),
  z.object({
    kind: z.literal("disperse"),
    fromId: z.string(),
    toIds: z.array(z.string()).max(500).default([]),
    lamportsEach: z.string().regex(/^\d+$/).optional(),
    /** alternativa: un monto distinto por wallet */
    amounts: z.array(z.object({ walletId: z.string(), lamports: z.string().regex(/^\d+$/) })).max(500).optional(),
  }),
  z.object({ kind: z.literal("collect"), fromIds: z.array(z.string()).min(1).max(500), toId: z.string() }),
]);
export type OperationInput = z.infer<typeof OperationInput>;

type ItemStatus = "PENDING" | "OK" | "FAILED" | "SKIPPED";
export type PlanItem = { idx: number; chunk: number; from: string; fromLabel: string; to: string; toLabel: string | null; lamports: string; status: ItemStatus; signature?: string | null; reason?: string | null };
type Plan = {
  input: OperationInput;
  kind: "transfer" | "withdraw" | "disperse" | "collect";
  items: PlanItem[];
  chunks: { chunk: number; from: string; fee: string }[];
  errors: string[];
  warnings: string[];
  external: { address: string; newAddress: boolean; offCurve: boolean } | null;
  sources: { address: string; label: string; before: string; after: string }[];
  totalLamports: string;
  feeTotal: string;
  rentExemptMin: string;
};
export type OperationView = Plan & { id: string; status: string; createdAt: number; updatedAt: number };

const sol = (l: bigint) => `${(Number(l) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL`;

export class Operations {
  private running = new Set<string>();

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private vault: Vault,
    private log: (m: string) => void,
  ) {}

  private wallet(userId: string, id: string) {
    const w = this.db().prepare("SELECT id, label, address, archived FROM wallet WHERE id = ? AND user_id = ?").get(id, userId) as { id: string; label: string; address: string; archived: number } | undefined;
    if (!w) throw notFound("Wallet no encontrada.");
    return w;
  }
  /** Una wallet del propio usuario con esa dirección; la de otra cuenta cuenta como externa (es un retiro). */
  private ownByAddress(userId: string, addr: string) {
    return this.db().prepare("SELECT id, label, address FROM wallet WHERE address = ? AND user_id = ?").get(addr, userId) as { id: string; label: string; address: string } | undefined;
  }

  /** Construye y valida el plan sin enviar nada. */
  async plan(userId: string, input: OperationInput): Promise<Plan> {
    const chain = this.chain.get();
    const rentMin = await chain.transfers.rentExemptMin();
    const errors: string[] = [];
    const warnings: string[] = [];
    let external: Plan["external"] = null;
    let kind: Plan["kind"] = input.kind === "transfer" ? "transfer" : input.kind;
    type Raw = { from: { label: string; address: string }; to: string; toLabel: string | null; lamports: bigint | "MAX" };
    const raw: Raw[] = [];

    if (input.kind === "transfer") {
      const from = this.wallet(userId, input.fromId);
      if (!isValidAddress(input.to)) throw Object.assign(new Error("La dirección de destino no es una clave pública válida de Solana."), { statusCode: 400 });
      if (input.to === from.address) throw Object.assign(new Error("El destino es la misma wallet de origen."), { statusCode: 400 });
      const own = this.ownByAddress(userId, input.to);
      if (!own) {
        // El servidor decide: un destino que no es de la bóveda es un retiro (REQ-VAULT-004, REQ-FUND-003)
        kind = "withdraw";
        const known = !!this.db().prepare("SELECT 1 FROM address_book WHERE user_id = ? AND address = ?").get(userId, input.to);
        external = { address: input.to, newAddress: !known, offCurve: !isOnCurve(input.to) };
        if (!known) warnings.push("Dirección nueva: nunca has enviado fondos a esta dirección.");
        if (external.offCurve) warnings.push("La dirección está fuera de la curva (es un PDA): enviar SOL ahí casi siempre es un error.");
      }
      if (!input.max && !input.lamports) throw Object.assign(new Error("Indica un monto o MAX."), { statusCode: 400 });
      raw.push({ from, to: input.to, toLabel: own?.label ?? null, lamports: input.max ? "MAX" : BigInt(input.lamports!) });
    } else if (input.kind === "disperse") {
      const from = this.wallet(userId, input.fromId);
      const list = input.amounts ?? (input.lamportsEach ? input.toIds.map((walletId) => ({ walletId, lamports: input.lamportsEach! })) : []);
      if (list.length === 0) throw Object.assign(new Error("Indica las wallets y el monto (fijo o por wallet)."), { statusCode: 400 });
      const seen = new Set<string>();
      for (const { walletId, lamports } of list) {
        if (seen.has(walletId)) continue;
        seen.add(walletId);
        const each = BigInt(lamports);
        if (each <= 0n) throw Object.assign(new Error("Cada monto debe ser mayor que 0."), { statusCode: 400 });
        const t = this.wallet(userId, walletId);
        if (t.address === from.address) continue;
        raw.push({ from, to: t.address, toLabel: t.label, lamports: each });
      }
    } else {
      const to = this.wallet(userId, input.toId);
      for (const id of [...new Set(input.fromIds)]) {
        const f = this.wallet(userId, id);
        if (f.address === to.address) continue;
        raw.push({ from: f, to: to.address, toLabel: to.label, lamports: "MAX" });
      }
    }

    const addrs = [...new Set(raw.flatMap((r) => [r.from.address, r.to]))];
    const bal = await chain.reader.balances(addrs);
    const items: PlanItem[] = [];
    const chunks: Plan["chunks"] = [];
    const incoming = new Map<string, bigint>();
    let chunkNo = 0;

    // Agrupa por origen: dispersar es un origen con muchos destinos; recolectar, un origen por tx
    const bySource = new Map<string, Raw[]>();
    for (const r of raw) bySource.set(r.from.address, [...(bySource.get(r.from.address) ?? []), r]);
    const sources: Plan["sources"] = [];

    for (const [src, list] of bySource) {
      const before = bal.get(src) ?? 0n;
      // MAX: el origen acaba exactamente en 0 tras la fee (REQ-COST-002)
      const oneFee = chain.transfers.feeOf((await chain.transfers.build(src, [{ to: list[0].to, lamports: 1n }]))[0], userId);
      const resolved = list.map((r) => ({ ...r, amount: r.lamports === "MAX" ? before - oneFee : r.lamports }));
      const valid: typeof resolved = [];
      for (const r of resolved) {
        const base = { idx: items.length, chunk: -1, from: src, fromLabel: r.from.label, to: r.to, toLabel: r.toLabel, lamports: (r.amount > 0n ? r.amount : 0n).toString() };
        if (r.amount <= 0n) {
          items.push({ ...base, status: "SKIPPED", reason: "Sin saldo suficiente para cubrir la fee de red." });
          continue;
        }
        const destBefore = (bal.get(r.to) ?? 0n) + (incoming.get(r.to) ?? 0n);
        if (destBefore === 0n && r.amount < rentMin) {
          items.push({ ...base, status: "SKIPPED", reason: `Un destino vacío necesita al menos ${sol(rentMin)} (mínimo exento de rent).` });
          continue;
        }
        incoming.set(r.to, (incoming.get(r.to) ?? 0n) + r.amount);
        valid.push(r);
        items.push({ ...base, status: "PENDING" });
      }
      let fees = 0n;
      if (valid.length) {
        const txs = await chain.transfers.build(src, valid.map((v) => ({ to: v.to, lamports: v.amount })));
        let k = 0;
        for (const tx of txs) {
          const n = (tx.payload as { items?: unknown[]; instructions?: unknown[] }).items?.length ?? (tx.payload as { instructions: unknown[] }).instructions.length;
          const fee = chain.transfers.feeOf(tx, userId);
          fees += fee;
          chunks.push({ chunk: chunkNo, from: src, fee: fee.toString() });
          for (let j = 0; j < n; j++) {
            const it = items.find((x) => x.from === src && x.status === "PENDING" && x.chunk === -1)!;
            it.chunk = chunkNo;
            k++;
          }
          chunkNo++;
        }
        void k;
      }
      const out = valid.reduce((a, v) => a + v.amount, 0n);
      const after = before - out - fees;
      const label = list[0].from.label;
      if (after < 0n) errors.push(`${label}: saldo insuficiente, faltan ${sol(-after)} para montos y fees.`);
      else if (after > 0n && after < rentMin) errors.push(`${label}: quedaría con ${sol(after)}, por debajo del mínimo exento de rent (${sol(rentMin)}). Usa MAX o deja al menos ese mínimo.`);
      sources.push({ address: src, label, before: before.toString(), after: (after > 0n ? after : 0n).toString() });
    }

    if (!items.some((i) => i.status === "PENDING")) errors.push("No hay ninguna transferencia válida en el plan.");
    const total = items.filter((i) => i.status === "PENDING").reduce((a, i) => a + BigInt(i.lamports), 0n);
    const feeTotal = chunks.reduce((a, c) => a + BigInt(c.fee), 0n);
    return { input, kind, items, chunks, errors, warnings, external, sources, totalLamports: total.toString(), feeTotal: feeTotal.toString(), rentExemptMin: rentMin.toString() };
  }

  async preview(userId: string, input: OperationInput): Promise<OperationView> {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const id = randomUUID();
    claimId(this.db(), "operation", id, userId);
    const plan = await this.plan(userId, input);
    const now = Date.now();
    this.db().prepare("INSERT INTO operation(id, kind, status, plan, fee_total, created_at, updated_at, user_id) VALUES(?, ?, 'PREVIEW', ?, ?, ?, ?, ?)").run(id, plan.kind, JSON.stringify(plan), Number(plan.feeTotal), now, now, userId);
    return this.show(id);
  }

  /** La operación del usuario, o 404 (igual si no existe que si es de otra cuenta). */
  get(userId: string, id: string): OperationView {
    if (!this.db().prepare("SELECT 1 FROM operation WHERE id = ? AND user_id = ?").get(id, userId)) throw notFound("Operación no encontrada.");
    return this.show(id);
  }

  private ownerOf(id: string) {
    // owner: búsqueda del dueño por id (motor)
    return (this.db().prepare("SELECT user_id FROM operation WHERE id = ?").get(id) as { user_id: string }).user_id;
  }

  private show(id: string): OperationView {
    // owner: uso interno del motor por id; las rutas pasan por get(userId, id)
    const r = this.db().prepare("SELECT * FROM operation WHERE id = ?").get(id) as { id: string; status: string; plan: string; created_at: number; updated_at: number } | undefined;
    if (!r) throw notFound("Operación no encontrada.");
    const plan = JSON.parse(r.plan) as Plan;
    if (r.status !== "PREVIEW") {
      const rows = this.db().prepare("SELECT idx, status, signature, reason FROM operation_item WHERE op_id = ?").all(id) as { idx: number; status: ItemStatus; signature: string | null; reason: string | null }[];
      for (const row of rows) Object.assign(plan.items[row.idx], { status: row.status, signature: row.signature, reason: row.reason });
    }
    return { ...plan, id: r.id, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  list(userId: string, limit = 20) {
    const ids = this.db().prepare("SELECT id FROM operation WHERE user_id = ? AND status != 'PREVIEW' ORDER BY created_at DESC LIMIT ?").all(userId, limit) as { id: string }[];
    return ids.map((r) => this.show(r.id));
  }

  /** Ejecuta el plan guardado. Llamar dos veces con el mismo id no duplica nada. */
  async execute(userId: string, id: string): Promise<OperationView> {
    const gen = generation(userId); // la cuenta tiene que seguir activa (misma generación) hasta que esto arranque
    const op = this.get(userId, id);
    if (op.status !== "PREVIEW") return op;
    if (op.errors.length) throw Object.assign(new Error(op.errors.join(" ")), { statusCode: 400 });
    else if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    // REQ-COST-001: recalcular; si el coste o los montos cambian de forma significativa, se vuelve a confirmar
    const fresh = await this.plan(userId, op.input);
    const feeMoved = Math.abs(Number(BigInt(fresh.feeTotal) - BigInt(op.feeTotal))) > Number(BigInt(op.feeTotal)) / 100;
    const amountsMoved = fresh.totalLamports !== op.totalLamports || fresh.errors.length > 0 || fresh.items.length !== op.items.length;
    if (feeMoved || amountsMoved) {
      this.db().prepare("UPDATE operation SET plan = ?, fee_total = ?, updated_at = ? WHERE id = ? AND user_id = ?").run(JSON.stringify(fresh), Number(fresh.feeTotal), Date.now(), id, userId);
      throw Object.assign(new Error("El coste o los saldos han cambiado desde la vista previa. Revisa y vuelve a confirmar."), { statusCode: 409, code: "PREVIEW_CHANGED" });
    }
    assertActive(this.db(), userId, gen);
    const db = this.db();
    db.transaction(() => {
      const ins = db.prepare("INSERT INTO operation_item(op_id, idx, chunk, from_addr, to_addr, lamports, status, reason) VALUES(?, ?, ?, ?, ?, ?, ?, ?)");
      for (const it of op.items) ins.run(id, it.idx, it.chunk, it.from, it.to, Number(it.lamports), it.status, it.reason ?? null);
      db.prepare("UPDATE operation SET status = 'RUNNING', updated_at = ? WHERE id = ? AND user_id = ?").run(Date.now(), id, userId);
    })();
    logActivity(db, userId, `funds.${op.kind}`, `${op.kind === "withdraw" ? "Retiro" : op.kind === "disperse" ? "Dispersión" : op.kind === "collect" ? "Recolección" : "Transferencia"} iniciada: ${sol(BigInt(op.totalLamports))} en ${op.items.filter((i) => i.status === "PENDING").length} transferencias${op.external ? ` a ${op.external.address}` : ""}`);
    void this.run(id, gen);
    return this.show(id);
  }

  async resume(userId: string, id: string) {
    assertUnambiguousPauses(this.db(), userId, [id]);
    const gen = generation(userId); // la cuenta tiene que seguir activa (misma generación) hasta que esto arranque
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const op = this.get(userId, id);
    if (op.status !== "PAUSED") return op;
    assertActive(this.db(), userId, gen);
    this.db().prepare("UPDATE operation SET status = 'RUNNING', updated_at = ? WHERE id = ? AND user_id = ?").run(Date.now(), id, userId);
    void this.run(id, gen);
    return this.show(id);
  }

  /** Espera a que termine (para tests y para la vista que ya no sondea). */
  async waitIdle(id: string, timeoutMs = 60_000) {
    const t = Date.now();
    while (this.running.has(id) && Date.now() - t < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    return this.show(id);
  }

  private async run(id: string, gen: number) {
    if (this.running.has(id)) return;
    this.running.add(id);
    try {
      const chain = this.chain.get();
      const op = this.show(id);
      const owner = this.ownerOf(id);
      const byChunk = new Map<number, PlanItem[]>();
      for (const it of op.items) if (it.chunk >= 0) byChunk.set(it.chunk, [...(byChunk.get(it.chunk) ?? []), it]);
      const setItems = this.db().prepare("UPDATE operation_item SET status = ?, signature = ?, reason = ? WHERE op_id = ? AND chunk = ? AND status = 'PENDING'");
      for (const [chunk, items] of [...byChunk].sort((a, b) => a[0] - b[0])) {
        // owner: estado interno del motor, por id
        const st = (this.db().prepare("SELECT status FROM operation WHERE id = ?").get(id) as { status: string }).status;
        if (st !== "RUNNING") return; // pausada por un bloqueo
        if (items.every((i) => i.status !== "PENDING")) continue;
        const [tx] = await chain.transfers.build(items[0].from, items.map((i) => ({ to: i.to, lamports: BigInt(i.lamports) })));
        let res: Awaited<ReturnType<typeof chain.sender.send>>;
        try {
          res = await chain.sender.send(tx as PreparedTx, { idempotencyKey: `op:${id}:${chunk}`, owner, gen });
        } catch (e) {
          if (e instanceof VaultError && e.code === "LOCKED") return this.pause(id, "Bóveda bloqueada");
          if (e instanceof VaultError && e.code === "NO_KEY") {
            setItems.run("FAILED", null, e.message, id, chunk);
            continue;
          }
          return this.pause(id, (e as Error).message);
        }
        if (res.status === "confirmed") setItems.run("OK", res.signature, null, id, chunk);
        else if (res.status === "pending") return this.pause(id, res.message); // puede haber aterrizado: nunca FAILED
        else if (res.status === "failed" && res.code === "UNKNOWN") return this.pause(id, res.message);
        else if (res.status === "failed") setItems.run("FAILED", res.signature ?? null, res.message, id, chunk);
      }
      this.finish(id);
    } catch (e) {
      this.log(`Operación ${id} interrumpida: ${(e as Error).message}`);
      this.pause(id, (e as Error).message);
    } finally {
      this.running.delete(id);
    }
  }

  private finish(id: string) {
    const rows = this.db().prepare("SELECT status FROM operation_item WHERE op_id = ?").all(id) as { status: ItemStatus }[];
    const ok = rows.filter((r) => r.status === "OK").length;
    const failed = rows.filter((r) => r.status === "FAILED").length;
    const status = failed === 0 ? "COMPLETED" : ok === 0 ? "FAILED" : "PARTIAL";
    // owner: transición interna del motor, por id
    this.db().prepare("UPDATE operation SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
    const op = this.show(id);
    const owner = this.ownerOf(id);
    if (op.kind === "withdraw" && ok > 0 && op.external && op.external.newAddress) {
      this.db().prepare("INSERT OR IGNORE INTO address_book(user_id, address, label, created_at) VALUES(?, ?, ?, ?)").run(owner, op.external.address, `Externa ${op.external.address.slice(0, 4)}…${op.external.address.slice(-4)}`, Date.now());
    }
    logActivity(this.db(), owner, `funds.${op.kind}.done`, `Operación ${status === "COMPLETED" ? "completada" : status === "PARTIAL" ? "parcial" : "fallida"}: ${ok} OK, ${failed} fallidas`);
  }

  private pause(id: string, reason: string) {
    // owner: transición interna del motor, por id
    const r = this.db().prepare("UPDATE operation SET status = 'PAUSED', updated_at = ? WHERE id = ? AND status = 'RUNNING'").run(Date.now(), id);
    if (r.changes) this.addPaused(id, reason);
  }

  private addPaused(id: string, _reason: string) {
    const op = this.show(id);
    const label = `${op.kind === "disperse" ? "Dispersión" : op.kind === "collect" ? "Recolección" : op.kind === "withdraw" ? "Retiro" : "Transferencia"} · ${sol(BigInt(op.totalLamports))}`;
    addPaused(this.db(), this.ownerOf(id), { id, kind: "operación", label });
  }

  /** Al bloquear la bóveda o al arrancar: lo RUNNING pasa a PAUSED (REQ-VAULT-003, REQ-AUTO-008). */
  /** Todo lo RUNNING pasa a pausa; con `userId`, solo lo de esa cuenta (al desactivarla). */
  pauseAllRunning(userId?: string) {
    // owner: recorrido global (reinicio)
    const ids = (userId
      ? this.db().prepare("SELECT id FROM operation WHERE status = 'RUNNING' AND user_id = ?").all(userId)
      : this.db().prepare("SELECT id FROM operation WHERE status = 'RUNNING'").all()) as { id: string }[]; // owner: recorrido global (reinicio o bloqueo)
    for (const { id } of ids) this.pause(id, "Bóveda bloqueada");
    return ids.length;
  }
}
