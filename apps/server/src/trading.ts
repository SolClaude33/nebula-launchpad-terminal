// REQ-LIVE-002/003: comprar y vender desde una, varias o todas las wallets, en la curva o en PumpSwap.
// El cliente aporta el id de la orden (un doble clic no duplica nada) y cada wallet usa la idempotency key
// trade:<orden>:<wallet>. Resultado por wallet: entró (OK), falló (FAILED) u omitida (SKIPPED), con motivo.
// Un envío `pending` deja la wallet pendiente y la orden en pausa: nunca se marca como fallida.
// "Escalonado" = una wallet tras otra con un retardo FIJO (sin aleatoriedad: §2.3 de la spec).
import { z } from "zod";
import { SlippagePct } from "@nebula/shared";
import type { DB } from "./db";
import { logActivity } from "./db";
import { notFound } from "./owner";
import { addPaused, assertUnambiguousPauses } from "./tasks";
import type { Vault } from "./signer";
import { VaultError } from "./signer";
import type { ChainManager } from "./chain-manager";
import type { PreparedTx } from "./chain/types";
import type { Live } from "./live";
import { txFee } from "./chain/fees";
import { extractProgramCode } from "./chain/sender";
import { classifyErrorCategory, reconcileTradeFromTx } from "./chain/tx-meta";
import type { ExecutionReports, StoredPriorAttempt, StoredQuote, StoredTimings } from "./execution-report";
import { claimId } from "./client-ids";
import { assertActive, generation } from "./active";

export const STAGGER_MS = 800;
/** Órdenes manuales (ticket, Instant Trade) en marcha a la vez por usuario; las de automatizaciones y lanzamientos no cuentan. */
export const MAX_RUNNING_MANUAL = 3;
const PARALLEL = 6;
/** margen que el MAX deja en cada wallet además de fees y rent (REQ-COST-002) */
const MAX_BUFFER = 1_000_000n;
const CU_LIMIT = 400_000;
const bps = (pct: number) => BigInt(Math.floor(pct * 10 + 1e-9)) * 10n;
/** compra mínima con la que se mide el coste fijo en PumpSwap */
const PROBE_LAMPORTS = 1_000_000n;
const WSOL_RENT = 2_039_280n;
/**
 * SOL que la compra necesita tener la wallet durante la tx. En PumpSwap el SDK puede envolver en WSOL el
 * máximo con slippage (`maxQuote`, medido en Surfpool justo tras migrar) y devuelve lo que sobra al cerrar
 * la cuenta; en la curva se cobra el coste real. Se reserva el caso peor.
 */
export const heldForBuy = (lamports: bigint, venue: string, slippagePct: number) => (venue === "pumpswap" ? (lamports * (10_000n + bps(slippagePct))) / 10_000n + 1n : lamports);

const base = {
  mint: z.string().min(32).max(64),
  side: z.enum(["buy", "sell"]),
  walletIds: z.array(z.string()).min(1).max(100),
  lamportsEach: z.string().regex(/^\d+$/).optional(),
  pct: z.number().min(1).max(100).optional(),
  slippagePct: SlippagePct,
};
export const QuoteInput = z.object(base);
export const OrderInput = z.object({ ...base, id: z.string().uuid(), mode: z.enum(["parallel", "staggered"]).default("parallel"), source: z.enum(["ticket", "instant"]).default("ticket") });
export type OrderInput = z.infer<typeof OrderInput>;
/**
 * Orden creada por el servidor (REQ-AUTO): `taskId` la ata a su automatización, que es quien la pausa y la
 * reanuda (no entra en la lista de pausadas por su cuenta). `tokensEach`: venta de un número fijo de tokens
 * por wallet, recortado a su saldo.
 */
export type InternalOrder = Omit<OrderInput, "source"> & { source: "ticket" | "instant" | "auto" | "launch"; taskId?: string; tokensEach?: string; label?: string };

type ItemStatus = "PENDING" | "OK" | "FAILED" | "SKIPPED";
type W = { id: string; label: string; address: string };
export type ItemDiagnostic = {
  code?: string;
  programCode?: number;
  amountIn?: string;
  expectedOut?: string;
  limit?: string;
  slippagePct: number;
  venue?: string;
  marketCapLamports?: string;
  quotedAt?: number;
};

const MAX_DIAGNOSTICS = 400;

export class Trading {
  private running = new Set<string>();
  /** Contexto documentado al construir/enviar cada wallet (en memoria, sin cambiar migraciones SQLite). */
  private diagnostics = new Map<string, ItemDiagnostic>();

  private setDiagnostic(orderId: string, ord: number, diag: ItemDiagnostic) {
    const k = `${orderId}:${ord}`;
    this.diagnostics.set(k, diag);
    if (this.diagnostics.size > MAX_DIAGNOSTICS) {
      const oldest = this.diagnostics.keys().next().value;
      if (oldest) this.diagnostics.delete(oldest);
    }
  }

  private reports?: ExecutionReports;

  attachReports(reports: ExecutionReports) {
    this.reports = reports;
  }

  /** Registra/programa informe sin propagar nunca un fallo hacia el motor de ejecución ni pausar envíos. */
  private tryReport(fn: () => void) {
    try {
      fn();
    } catch (e) {
      this.log(`Informe de orden: ${(e as Error).message}`);
    }
  }

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private vault: Vault,
    private live: Live,
    private priority: (owner?: string) => number,
    private log: (m: string) => void,
  ) {}

  private walletsOf(userId: string, ids: string[]) {
    const get = this.db().prepare("SELECT id, label, address FROM wallet WHERE id = ? AND user_id = ? AND archived = 0 AND kind = 'wallet'");
    const out: W[] = [];
    for (const id of [...new Set(ids)]) {
      const w = get.get(id, userId) as W | undefined;
      // ajena, inexistente o archivada: el mismo 404
      if (!w) throw notFound("Una de las wallets no existe o está archivada.");
      out.push(w);
    }
    return out;
  }

  private fee(owner: string) {
    return txFee(1, CU_LIMIT, this.priority(owner));
  }

  /** REQ-COST-001/002: vista previa por wallet con el desglose de costes y el MAX que reserva fees y rent. */
  async quote(userId: string, input: z.infer<typeof QuoteInput>) {
    const chain = this.chain.get();
    const wallets = this.walletsOf(userId, input.walletIds);
    const info = await chain.adapter.tokenInfo(input.mint);
    const addrs = wallets.map((w) => w.address);
    const tradable = info.venue !== "migrating";
    const [sol, tok, rent] = await Promise.all([chain.reader.balances(addrs), chain.reader.tokenBalances(input.mint, addrs), chain.reader.tokenAccountRent(input.mint)]);
    // rent de las cuentas que creará cada compra (token, volumen y, en PumpSwap, la WSOL temporal)
    const extra = new Map<string, bigint>();
    if (tradable) for (const w of wallets) extra.set(w.address, await chain.adapter.tradeAccountsRent({ mint: input.mint, user: w.address, side: input.side }));
    const fee = this.fee(userId);
    const network = 5_000n;
    // F2 · bloque 5: propina de Jito por tx (0 sin Jito); el sender pone exactamente esta
    const tip = this.chain.tipFor(input.side, userId);
    // En PumpSwap el coste fijo de la primera compra (cuentas nuevas, ampliación del pool tras migrar…)
    // depende del estado del programa: se mide simulando una compra mínima y leyendo el saldo posterior.
    // La WSOL temporal se cierra en la misma tx, así que su rent no aparece en la diferencia y se suma aparte.
    const measured = new Map<string, bigint>();
    if (tradable && input.side === "buy" && info.venue === "pumpswap") {
      for (const w of wallets) {
        const bal = sol.get(w.address) ?? 0n;
        if (bal < PROBE_LAMPORTS * 3n) continue;
        const probe = await chain.adapter.buildBuyTx({ mint: input.mint, user: w.address, lamports: PROBE_LAMPORTS, slippagePct: input.slippagePct }).catch(() => null);
        const sim = probe ? await chain.sender.send(probe, { idempotencyKey: `trade-quote:${Date.now()}:${w.id}`, owner: userId, gen: generation(userId), simulateOnly: true, watch: w.address }) : null;
        if (sim?.status === "simulated" && sim.postLamports !== undefined) measured.set(w.address, bal - sim.postLamports - PROBE_LAMPORTS + WSOL_RENT);
      }
    }
    // fee incluida en lo medido; si no se pudo medir, la estimación de cuentas nuevas
    // (la simulación de la compra mínima ya lleva la propina)
    const reserveOf = (w: W) => (measured.has(w.address) ? measured.get(w.address)! : fee + tip + (extra.get(w.address) ?? 0n)) + MAX_BUFFER;
    // MAX: lo que cabe en la wallet más justa tras reservar fees, rent de cuentas nuevas y un margen;
    // en PumpSwap, además, el margen de slippage que se envuelve en WSOL durante la tx
    const toMax = (room: bigint) => (info.venue === "pumpswap" ? (room * 10_000n) / (10_000n + bps(input.slippagePct)) - 1n : room);
    const maxBuy = wallets.length ? wallets.map((w) => toMax((sol.get(w.address) ?? 0n) - reserveOf(w))).reduce((a, b) => (b < a ? b : a)) : 0n;
    const items: { walletId: string; label: string; ok: boolean; reason?: string; amountIn: string; expectedOut: string; limit: string }[] = [];
    let volume = 0n;
    let rentTotal = 0n;
    for (const w of wallets) {
      const s = sol.get(w.address) ?? 0n;
      const t = tok.get(w.address) ?? 0n;
      let amount = 0n;
      let reason: string | undefined;
      if (input.side === "buy") {
        amount = BigInt(input.lamportsEach ?? "0");
        const need = heldForBuy(amount, info.venue, input.slippagePct) + fee + tip + (extra.get(w.address) ?? 0n);
        if (amount <= 0n) reason = "Monto 0.";
        else if (s < need) reason = `Saldo insuficiente: tiene ${(Number(s) / 1e9).toFixed(4)} SOL y necesita ${(Number(need) / 1e9).toFixed(4)} (monto + fees${tip ? " + propina Jito" : ""} + rent).`;
      } else {
        amount = (t * BigInt(Math.round((input.pct ?? 100) * 100))) / 10_000n;
        if (amount <= 0n) reason = "Sin tokens de este token.";
        else if (s < fee + tip + (extra.get(w.address) ?? 0n)) reason = tip ? "Sin SOL para la fee de red, la propina de Jito y el rent de la operación." : "Sin SOL para la fee de red y el rent de la operación.";
      }
      let expectedOut = 0n;
      let limit = 0n;
      if (!reason && tradable) {
        const q = await chain.adapter.quote({ mint: input.mint, side: input.side, amount, slippagePct: input.slippagePct });
        expectedOut = q.amountOut;
        limit = q.limit;
        volume += input.side === "buy" ? amount : q.amountOut;
        if (input.side === "buy") rentTotal += extra.get(w.address) ?? 0n;
      }
      items.push({ walletId: w.id, label: w.label, ok: !reason, reason, amountIn: amount.toString(), expectedOut: expectedOut.toString(), limit: limit.toString() });
    }
    const n = BigInt(items.filter((i) => i.ok).length);
    const padFee = (volume * BigInt(info.padFeeBps)) / 10_000n;
    return {
      venue: info.venue,
      padFeeBps: info.padFeeBps,
      items,
      costs: {
        volume: volume.toString(),
        network: (network * n).toString(),
        priority: ((fee - network) * n).toString(),
        rent: rentTotal.toString(),
        padFee: padFee.toString(),
        jito: (tip * n).toString(),
        // compra: lo que sale de las wallets; venta: solo el coste de la operación
        total: (input.side === "buy" ? volume + (fee + tip) * n + rentTotal : (fee + tip) * n).toString(),
      },
      maxBuyPerWallet: (maxBuy > 0n ? maxBuy : 0n).toString(),
      rentPerAccount: rent.toString(),
      feePerTx: fee.toString(),
      tipPerTx: tip.toString(),
    };
  }

  /** La orden del usuario, o 404 (igual si no existe que si es de otra cuenta). */
  view(userId: string, id: string) {
    if (!this.db().prepare("SELECT 1 FROM trade_order WHERE id = ? AND user_id = ?").get(id, userId)) throw notFound("Orden no encontrada.");
    return this.show(id);
  }

  /** Vista por id sin comprobar el dueño: solo para el motor (automatizaciones y ventas programadas, con ids propios). */
  show(id: string) {
    // owner: uso interno; las rutas pasan por view(userId, id)
    const o = this.db().prepare("SELECT * FROM trade_order WHERE id = ?").get(id) as { id: string; user_id: string; mint: string; side: string; status: string; config: string; created_at: number; updated_at: number } | undefined;
    if (!o) throw notFound("Orden no encontrada.");
    const items = this.db()
      .prepare("SELECT i.ord, i.wallet_id AS walletId, w.label, w.address, i.status, i.amount, i.result, i.signature, i.reason, MAX(i.attempts - 1, 0) AS retries FROM trade_order_item i LEFT JOIN wallet w ON w.id = i.wallet_id AND w.user_id = ? WHERE i.order_id = ? ORDER BY i.ord")
      .all(o.user_id, id) as { ord: number; walletId: string; label: string; address: string; status: ItemStatus; amount: string | null; result: string | null; signature: string | null; reason: string | null; retries: number }[];
    const cfg = JSON.parse(o.config) as InternalOrder;
    const enriched = items.map((it) => {
      // En la vista ordinaria de la orden solo se expone el contexto accionable de error/pendiente para el panel básico;
      // las métricas de auditoría, latencias y comparativas viven exclusivamente en los endpoints /report de admin.
      if (it.status !== "FAILED" && it.status !== "PENDING") return { ...it, diagnostic: null };
      const mem = this.diagnostics.get(`${id}:${it.ord}`);
      const stored = !mem ? this.reports?.storedOrderItem(o.user_id, id, it.ord) : null;
      const diagnostic: ItemDiagnostic | null =
        mem ??
        (stored
          ? {
              ...(stored.code ? { code: stored.code } : {}),
              ...(stored.programCode ? { programCode: stored.programCode } : {}),
              ...(stored.quote
                ? {
                    amountIn: stored.quote.amountIn,
                    expectedOut: stored.quote.expectedOut,
                    limit: stored.quote.limit,
                    slippagePct: stored.quote.slippagePct,
                    venue: stored.quote.venue,
                    marketCapLamports: stored.quote.projectedMarketCapLamports,
                    quotedAt: stored.quote.quotedAt,
                  }
                : { slippagePct: cfg.slippagePct }),
            }
          : null);
      return { ...it, diagnostic };
    });
    return { id: o.id, mint: o.mint, side: o.side, status: o.status, mode: cfg.mode, source: cfg.source, slippagePct: cfg.slippagePct, lamportsEach: cfg.lamportsEach ?? null, pct: cfg.pct ?? null, tokensEach: cfg.tokensEach ?? null, taskId: cfg.taskId ?? null, items: enriched, createdAt: o.created_at, updatedAt: o.updated_at };
  }

  /** Crea y lanza la orden. Repetir con el mismo id devuelve la misma orden (doble clic). */
  /**
   * `gen`: la generación de la cuenta cuando se autorizó la orden (la de la automatización si viene de una).
   * `guard`: lo que tiene que seguir siendo cierto al darla de alta (p. ej. que su automatización siga en marcha).
   */
  async create(userId: string, input: OrderInput | InternalOrder, gen = generation(userId), guard?: () => boolean) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    // el id lo elige el cliente: uno de otra cuenta da 404 (nunca su orden); se reserva antes de la primera espera
    claimId(this.db(), "order", input.id, userId, "Orden no encontrada.");
    // owner: comprobación del dueño del id
    const existing = this.db().prepare("SELECT user_id FROM trade_order WHERE id = ?").get(input.id) as { user_id: string } | undefined;
    if (existing) {
      if (existing.user_id !== userId) throw notFound("Orden no encontrada.");
      return this.show(input.id);
    }
    if (input.side === "buy" && !(BigInt(input.lamportsEach ?? "0") > 0n)) throw Object.assign(new Error("Indica el SOL por wallet."), { statusCode: 400 });
    if (input.side === "sell" && !input.pct && !("tokensEach" in input && input.tokensEach && BigInt(input.tokensEach) > 0n)) throw Object.assign(new Error("Indica el porcentaje a vender."), { statusCode: 400 });
    const wallets = this.walletsOf(userId, input.walletIds);
    // una cuenta desactivada no empieza órdenes nuevas
    assertActive(this.db(), userId, gen);
    const manual = input.source === "ticket" || input.source === "instant";
    if (manual) this.assertManualSlot(userId);
    const info = await this.chain.get().adapter.tokenInfo(input.mint);
    if (info.venue === "migrating") throw Object.assign(new Error("La curva está completa y la migración a PumpSwap aún no ha ocurrido. Espera a que exista el pool."), { statusCode: 409, code: "MIGRATING" });
    const db = this.db();
    const now = Date.now();
    db.transaction(() => {
      // el cupo se vuelve a contar aquí, en la misma transacción que el alta: cuatro peticiones a la vez no lo pasan
      if (manual && !db.prepare("SELECT 1 FROM trade_order WHERE id = ?").get(input.id)) this.assertManualSlot(userId); // owner: existencia del id ya reservado
      // tras las esperas (lecturas de la cadena): la cuenta y quien pidió la orden siguen igual
      assertActive(db, userId, gen);
      if (guard && !guard()) throw Object.assign(new Error("Quien pidió la orden ya no está en marcha."), { statusCode: 409, code: "STALE" });
      // INSERT OR IGNORE: dos peticiones simultáneas con el mismo id crean una sola orden
      const r = db.prepare("INSERT OR IGNORE INTO trade_order(id, mint, side, status, config, created_at, updated_at, user_id) VALUES(?, ?, ?, 'RUNNING', ?, ?, ?, ?)").run(input.id, input.mint, input.side, JSON.stringify(input), now, now, userId);
      if (!r.changes) return;
      const ins = db.prepare("INSERT INTO trade_order_item(order_id, ord, wallet_id, status, amount) VALUES(?, ?, ?, 'PENDING', ?)");
      wallets.forEach((w, i) => ins.run(input.id, i, w.id, input.side === "buy" ? input.lamportsEach! : null));
    })();
    // dos peticiones a la vez con el mismo id y distinto dueño: solo una crea la orden; la otra no la ve
    // owner: comprobación del dueño tras el INSERT OR IGNORE
    if ((db.prepare("SELECT user_id FROM trade_order WHERE id = ?").get(input.id) as { user_id: string }).user_id !== userId) throw notFound("Orden no encontrada.");
    const sellDesc = "tokensEach" in input && input.tokensEach ? `${input.tokensEach} unidades por wallet` : `${input.pct} %`;
    const via = input.source === "launch" ? `venta programada${"label" in input && input.label ? ` de ${input.label}` : ""}` : input.source === "instant" ? "Instant Trade" : input.source === "auto" ? `automatización${"label" in input && input.label ? ` «${input.label}»` : ""}` : "ticket";
    logActivity(db, userId, `trade.${input.side}`, `${input.side === "buy" ? "Compra" : "Venta"} (${via}, ${input.mode === "parallel" ? "en paralelo" : "escalonada"}) en ${wallets.length} wallets · ${input.side === "buy" ? `${Number(input.lamportsEach) / 1e9} SOL por wallet` : sellDesc} · mint ${input.mint}`);
    void this.run(input.id, gen);
    return this.show(input.id);
  }

  async resume(userId: string, id: string, internal = false, gen = generation(userId)) {
    assertUnambiguousPauses(this.db(), userId, [id]);
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const v = this.view(userId, id);
    if (v.taskId && !internal) throw Object.assign(new Error("Esta orden pertenece a una automatización: se reanuda desde la tarea."), { statusCode: 409 });
    if (v.status !== "PAUSED") return v;
    assertActive(this.db(), userId, gen);
    const db = this.db();
    const resumed = db.transaction(() => {
      // reanudar también cuenta para el cupo de órdenes manuales
      if (v.source === "ticket" || v.source === "instant") this.assertManualSlot(userId);
      return db.prepare("UPDATE trade_order SET status = 'RUNNING', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'PAUSED'").run(Date.now(), id, userId).changes;
    })();
    if (!resumed) return this.view(userId, id);
    void this.run(id, gen);
    return this.show(id);
  }

  /** Como mucho MAX_RUNNING_MANUAL órdenes manuales (ticket, Instant Trade) en marcha por cuenta. */
  private assertManualSlot(userId: string) {
    const running = (this.db().prepare("SELECT COUNT(*) AS n FROM trade_order WHERE user_id = ? AND status = 'RUNNING' AND json_extract(config, '$.source') IN ('ticket','instant')").get(userId) as { n: number }).n;
    if (running >= MAX_RUNNING_MANUAL) throw Object.assign(new Error(`Tienes ${running} órdenes en marcha: espera a que termine alguna (máximo ${MAX_RUNNING_MANUAL} a la vez).`), { statusCode: 429, code: "LIMIT" });
  }

  /** Espera a que la orden deje de correr. Con `userId`, la vista con dueño (404 si no es suya). */
  async waitIdle(id: string, timeoutMs = 120_000, userId?: string) {
    const t = Date.now();
    while (this.running.has(id) && Date.now() - t < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    await this.reports?.waitPending(`order:${id}:`, Math.min(5_000, Math.max(200, timeoutMs - (Date.now() - t))));
    return userId ? this.view(userId, id) : this.show(id);
  }

  private status(id: string) {
    // owner: estado interno del motor, por id
    return (this.db().prepare("SELECT status FROM trade_order WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  }

  /** Generación con la que se autorizó cada orden en marcha: la llevan todos sus envíos. */
  private gens = new Map<string, number>();

  private async run(id: string, gen: number) {
    if (this.running.has(id)) return;
    this.running.add(id);
    this.gens.set(id, gen);
    try {
      // owner: el motor lee la orden por id y usa su dueño para todo lo demás
      const o = this.db().prepare("SELECT mint, config, user_id FROM trade_order WHERE id = ?").get(id) as { mint: string; config: string; user_id: string };
      const cfg = JSON.parse(o.config) as InternalOrder;
      const items = this.db().prepare("SELECT ord, wallet_id, amount FROM trade_order_item WHERE order_id = ? AND status = 'PENDING' ORDER BY ord").all(id) as { ord: number; wallet_id: string; amount: string | null }[];
      let pause: string | null = null;
      const one = async (it: (typeof items)[number]) => {
        if (pause || this.status(id) !== "RUNNING") return;
        const r = await this.item(o.user_id, id, o.mint, cfg, it);
        if (r) pause ??= r;
      };
      if (cfg.mode === "staggered") {
        for (let i = 0; i < items.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, STAGGER_MS));
          await one(items[i]);
        }
      } else {
        for (let i = 0; i < items.length; i += PARALLEL) await Promise.all(items.slice(i, i + PARALLEL).map(one));
      }
      if (pause) return this.pause(id);
      if (this.status(id) === "RUNNING") this.finish(id);
    } catch (e) {
      this.log(`Orden ${id} interrumpida: ${(e as Error).message}`);
      this.pause(id);
    } finally {
      this.running.delete(id);
      // owner: lectura interna por id
      const mint = (this.db().prepare("SELECT mint FROM trade_order WHERE id = ?").get(id) as { mint: string } | undefined)?.mint;
      if (mint) void this.live.refresh(mint).catch(() => {});
    }
  }

  /** Ejecuta una wallet. Devuelve un motivo si la orden debe pausarse. */
  private async item(owner: string, id: string, mint: string, cfg: InternalOrder, it: { ord: number; wallet_id: string; amount: string | null }): Promise<string | null> {
    const chain = this.chain.get();
    const upd = this.db().prepare("UPDATE trade_order_item SET status = ?, amount = COALESCE(?, amount), result = ?, signature = ?, reason = ? WHERE order_id = ? AND ord = ?");
    const w = this.db().prepare("SELECT address FROM wallet WHERE id = ? AND user_id = ?").get(it.wallet_id, owner) as { address: string } | undefined;
    if (!w) return void upd.run("SKIPPED", null, null, null, "La wallet ya no existe.", id, it.ord), null;
    const key = `trade:${id}:${it.wallet_id}`;
    // REQ-AUTO-007: cada paso por la wallet cuenta; los reintentos son los pasos tras el primero
    this.db().prepare("UPDATE trade_order_item SET attempts = attempts + 1 WHERE order_id = ? AND ord = ?").run(id, it.ord);
    // owner: clave derivada del id de la orden (del dueño)
    const sent = this.db().prepare("SELECT status, signature FROM tx WHERE idempotency_key = ?").get(key) as { status: string; signature: string | null } | undefined;
    try {
      const [sol, tok] =
        cfg.side === "sell" && !it.amount
          ? await Promise.all([chain.reader.balances([w.address]), chain.reader.tokenBalance(mint, w.address)])
          : [await chain.reader.balances([w.address]), 0n];
      const s = sol.get(w.address) ?? 0n;
      let amount: bigint;
      if (cfg.side === "buy") {
        amount = BigInt(it.amount ?? cfg.lamportsEach!);
        // Comprobación previa solo si aún no se envió nada con esta key (tras un pending, el saldo ya bajó)
        if (!sent) {
          const venue = (await chain.adapter.tokenInfo(mint)).venue;
          const need = heldForBuy(amount, venue, cfg.slippagePct) + this.fee(owner) + this.chain.tipFor("buy", owner) + (await chain.adapter.tradeAccountsRent({ mint, user: w.address, side: "buy" }));
          if (s < need) {
            const msg = `Saldo insuficiente: tiene ${(Number(s) / 1e9).toFixed(4)} SOL y necesita ${(Number(need) / 1e9).toFixed(4)} (monto + fees + rent).`;
            this.tryReport(() =>
              this.reports?.recordOrderItem(owner, id, mint, it.ord, {
                walletId: it.wallet_id,
                side: cfg.side,
                code: "INSUFFICIENT_FUNDS",
                reason: msg,
              }),
            );
            return void upd.run("SKIPPED", null, null, null, msg, id, it.ord), null;
          }
        }
      } else {
        // Venta: los tokens salen del saldo en cadena al ejecutar y se guardan ANTES de enviar
        // `tokensEach` (automatizaciones): número fijo de tokens, recortado al saldo de la wallet
        amount = it.amount ? BigInt(it.amount) : cfg.tokensEach ? (BigInt(cfg.tokensEach) < tok ? BigInt(cfg.tokensEach) : tok) : (tok * BigInt(Math.round((cfg.pct ?? 100) * 100))) / 10_000n;
        if (!it.amount) {
          if (amount <= 0n) {
            const msg = "Sin tokens de este token.";
            this.tryReport(() =>
              this.reports?.recordOrderItem(owner, id, mint, it.ord, {
                walletId: it.wallet_id,
                side: cfg.side,
                code: "INSUFFICIENT_FUNDS",
                reason: msg,
              }),
            );
            return void upd.run("SKIPPED", null, null, null, msg, id, it.ord), null;
          }
          if (s < this.fee(owner) + this.chain.tipFor("sell", owner) + (await chain.adapter.tradeAccountsRent({ mint, user: w.address, side: "sell" }))) {
            const msg = this.chain.tipFor("sell", owner) ? "Sin SOL para la fee de red, la propina de Jito y el rent de la operación." : "Sin SOL para la fee de red y el rent de la operación.";
            this.tryReport(() =>
              this.reports?.recordOrderItem(owner, id, mint, it.ord, {
                walletId: it.wallet_id,
                side: cfg.side,
                code: "INSUFFICIENT_FUNDS",
                reason: msg,
              }),
            );
            return void upd.run("SKIPPED", null, null, null, msg, id, it.ord), null;
          }
          this.db().prepare("UPDATE trade_order_item SET amount = ? WHERE order_id = ? AND ord = ?").run(amount.toString(), id, it.ord);
        }
      }
      const build = () => (cfg.side === "buy" ? chain.adapter.buildBuyTx({ mint, user: w.address, lamports: amount, slippagePct: cfg.slippagePct }) : chain.adapter.buildSellTx({ mint, user: w.address, tokens: amount, slippagePct: cfg.slippagePct }));
      let tx: PreparedTx;
      let builtAt = 0;
      let adapterBuildMs = 0;
      const tBuildStart = Date.now();
      try {
        tx = await build();
        builtAt = Date.now();
        adapterBuildMs = Math.max(0, builtAt - tBuildStart);
      } catch (e) {
        if ((e as { code?: string }).code === "MIGRATING") {
          this.setDiagnostic(id, it.ord, { code: "MIGRATING", slippagePct: cfg.slippagePct, amountIn: amount.toString() });
          this.tryReport(() =>
            this.reports?.recordOrderItem(owner, id, mint, it.ord, {
              walletId: it.wallet_id,
              side: cfg.side,
              code: "MIGRATING",
              reason: (e as Error).message,
              timings: { prepareMs: Math.max(0, Date.now() - tBuildStart), sendMs: null, confirmMs: null },
            }),
          );
          return void upd.run("FAILED", null, null, null, (e as Error).message, id, it.ord), null;
        }
        throw e;
      }
      const quoteSnapshot = (resSig?: string): Omit<ItemDiagnostic, "code" | "programCode"> => {
        // Al reanudar una tx previa (`sent` con la misma firma), nunca atribuir la cotización nueva a esa tx antigua
        const isOldTx = Boolean(sent && (sent.signature ? resSig === sent.signature : true));
        if (isOldTx) {
          const prev = this.diagnostics.get(`${id}:${it.ord}`);
          if (prev) return { amountIn: prev.amountIn, expectedOut: prev.expectedOut, limit: prev.limit, slippagePct: prev.slippagePct, venue: prev.venue, marketCapLamports: prev.marketCapLamports, quotedAt: prev.quotedAt };
          const stored = this.reports?.storedOrderItem(owner, id, it.ord)?.quote;
          if (stored) return { amountIn: stored.amountIn, expectedOut: stored.expectedOut, limit: stored.limit, slippagePct: stored.slippagePct, venue: stored.venue, marketCapLamports: stored.projectedMarketCapLamports, quotedAt: stored.quotedAt };
          return { slippagePct: cfg.slippagePct };
        }
        return tx.quote
          ? {
              amountIn: tx.quote.amountIn.toString(),
              expectedOut: tx.quote.amountOut.toString(),
              limit: tx.quote.limit.toString(),
              slippagePct: tx.quote.slippagePct,
              venue: tx.quote.venue,
              marketCapLamports: tx.quote.marketCapLamports.toString(),
              quotedAt: builtAt,
            }
          : { amountIn: amount.toString(), slippagePct: cfg.slippagePct };
      };
      const toStoredQuote = (snap: Omit<ItemDiagnostic, "code" | "programCode">): StoredQuote | null =>
        snap.amountIn && snap.expectedOut && snap.limit
          ? {
              amountIn: snap.amountIn,
              expectedOut: snap.expectedOut,
              limit: snap.limit,
              slippagePct: snap.slippagePct,
              venue: snap.venue,
              projectedMarketCapLamports: snap.marketCapLamports,
              quotedAt: snap.quotedAt ?? builtAt,
            }
          : null;
      const priorAttempts: StoredPriorAttempt[] = [];
      let res = await chain.sender.send(tx, { idempotencyKey: key, owner, gen: this.gens.get(id) ?? -1 });
      let retries = 0;
      // Reparto de comisiones: al fijarlo, el creador de la curva pasa a ser su configuración y una orden armada justo
      // antes falla en la simulación (creator_vault, 2006 ConstraintSeeds; no sale nada). Se rehace una vez.
      if (res.status === "failed" && res.code === "SIMULATION_FAILED" && /creator_vault/.test(res.message) && /ConstraintSeeds|2006/.test(res.message)) {
        const prevProg = extractProgramCode(res.message);
        priorAttempts.push({
          signature: res.signature ?? null,
          quote: toStoredQuote(quoteSnapshot(res.signature)),
          timings: {
            prepareMs: adapterBuildMs + (res.timings?.prepareMs ?? 0),
            sendMs: res.timings?.sendMs ?? null,
            confirmMs: null,
          },
          code: res.code,
          programCode: prevProg ?? null,
          errorCategory: classifyErrorCategory(res.code, prevProg, res.message),
          reason: res.message,
          at: Date.now(),
        });
        const tRebuild = Date.now();
        tx = await build();
        builtAt = Date.now();
        adapterBuildMs = Math.max(0, builtAt - tRebuild);
        retries = 1;
        res = await chain.sender.send(tx, { idempotencyKey: key, owner, gen: this.gens.get(id) ?? -1 });
      }
      const resSig = "signature" in res ? res.signature : undefined;
      const isOldTx = Boolean((sent && (sent.signature ? resSig === sent.signature : true)) || (res.status === "confirmed" && res.reused));
      const snap = quoteSnapshot(resSig);
      const expectedTip = this.chain.tipFor(cfg.side, owner);
      const measuredTimings: StoredTimings | undefined = isOldTx
        ? undefined
        : {
            prepareMs: adapterBuildMs + (res.timings?.prepareMs ?? 0),
            sendMs: res.timings?.sendMs ?? null,
            confirmMs: res.status === "confirmed" ? (res.timings?.confirmMs ?? null) : null,
          };

      if (res.status === "confirmed") {
        // Conciliación exacta por firma, mint y wallet (sin restar saldos globales entre llamadas).
        // Se marca OK con la firma al instante y la conciliación de metadatos/eventos corre sin frenar otros envíos.
        upd.run("OK", null, null, res.signature, null, id, it.ord);
        this.diagnostics.delete(`${id}:${it.ord}`);
        if (this.reports) {
          this.tryReport(() => {
            this.reports!.recordOrderItem(
              owner,
              id,
              mint,
              it.ord,
              {
                walletId: it.wallet_id,
                side: cfg.side,
                quote: isOldTx ? undefined : toStoredQuote(snap),
                timings: measuredTimings,
                retries,
                signature: res.signature,
                expectedTipLamports: (res.tipLamports ?? expectedTip).toString(),
                fill: { reconciliation: "pending" },
                ...(priorAttempts.length ? { priorAttempts } : {}),
              },
              { preserveExistingQuote: isOldTx },
            );
            this.reports!.scheduleOrderReconcile({
              userId: owner,
              orderId: id,
              ord: it.ord,
              mint,
              walletId: it.wallet_id,
              walletAddress: w.address,
              side: cfg.side,
              signature: res.signature,
              expectedTipLamports: res.tipLamports ?? expectedTip,
            });
          });
        } else {
          // Fallback sin servicio de informes (tests unitarios directos de Trading)
          const rawTx = (await chain.reader.transactions([res.signature]).catch(() => []))[0];
          if (rawTx) {
            const rec = reconcileTradeFromTx(rawTx, {
              mint,
              wallet: w.address,
              side: cfg.side,
              events: chain.adapter.parseEvents(rawTx),
              expectedTipLamports: res.tipLamports ?? expectedTip,
            });
            if (rec.reconciled && !rec.failedOnChain && rec.resultValue !== null) {
              upd.run("OK", null, rec.resultValue.toString(), res.signature, null, id, it.ord);
            }
          }
        }
        return null;
      }
      if (res.status === "pending") {
        this.setDiagnostic(id, it.ord, { ...snap, code: "PENDING" });
        this.tryReport(() =>
          this.reports?.recordOrderItem(
            owner,
            id,
            mint,
            it.ord,
            {
              walletId: it.wallet_id,
              side: cfg.side,
              quote: isOldTx ? undefined : toStoredQuote(snap),
              timings: measuredTimings,
              retries,
              code: "PENDING",
              errorCategory: "pending",
              reason: res.message,
              signature: res.signature ?? null,
              expectedTipLamports: expectedTip.toString(),
              fill: { reconciliation: "pending" },
              ...(priorAttempts.length ? { priorAttempts } : {}),
            },
            { preserveExistingQuote: isOldTx },
          ),
        );
        upd.run("PENDING", null, null, res.signature ?? null, res.message, id, it.ord);
        return res.message;
      }
      if (res.status === "failed") {
        const programCode = extractProgramCode(res.message);
        const errorCategory = classifyErrorCategory(res.code, programCode, res.message);
        this.setDiagnostic(id, it.ord, { ...snap, code: res.code, ...(programCode ? { programCode } : {}) });
        this.tryReport(() => {
          this.reports?.recordOrderItem(
            owner,
            id,
            mint,
            it.ord,
            {
              walletId: it.wallet_id,
              side: cfg.side,
              quote: isOldTx ? undefined : toStoredQuote(snap),
              timings: measuredTimings,
              retries,
              code: res.code,
              programCode: programCode ?? null,
              errorCategory,
              reason: res.message,
              signature: res.signature ?? null,
              expectedTipLamports: expectedTip.toString(),
              ...(priorAttempts.length ? { priorAttempts } : {}),
            },
            { preserveExistingQuote: isOldTx },
          );
          if (res.signature && this.reports) {
            this.reports.scheduleOrderReconcile({
              userId: owner,
              orderId: id,
              ord: it.ord,
              mint,
              walletId: it.wallet_id,
              walletAddress: w.address,
              side: cfg.side,
              signature: res.signature,
              expectedTipLamports: 0n,
            });
          }
        });
        if (res.code === "UNKNOWN") return res.message;
        upd.run("FAILED", null, null, res.signature ?? null, res.message, id, it.ord);
      }
      return null;
    } catch (e) {
      if (e instanceof VaultError && e.code === "LOCKED") return "Bóveda bloqueada";
      if (e instanceof VaultError && e.code === "NO_KEY") return void upd.run("FAILED", null, null, null, e.message, id, it.ord), null;
      // Error inesperado (RPC, construcción): la wallet sigue pendiente con el motivo y la orden se pausa
      this.db().prepare("UPDATE trade_order_item SET reason = ? WHERE order_id = ? AND ord = ?").run(`En pausa: ${(e as Error).message}`, id, it.ord);
      return (e as Error).message;
    }
  }

  /** Dueño de la orden (para la actividad y la lista de pausadas). */
  private ownerOf(id: string) {
    // owner: búsqueda del dueño por id
    return (this.db().prepare("SELECT user_id FROM trade_order WHERE id = ?").get(id) as { user_id: string }).user_id;
  }

  private finish(id: string) {
    const rows = this.db().prepare("SELECT status FROM trade_order_item WHERE order_id = ?").all(id) as { status: ItemStatus }[];
    const ok = rows.filter((r) => r.status === "OK").length;
    const failed = rows.filter((r) => r.status === "FAILED").length;
    const skipped = rows.filter((r) => r.status === "SKIPPED").length;
    const status = ok === rows.length ? "COMPLETED" : ok === 0 ? "FAILED" : "PARTIAL";
    // owner: transición interna del motor, por id
    this.db().prepare("UPDATE trade_order SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
    logActivity(this.db(), this.ownerOf(id), "trade.done", `Orden ${id.slice(0, 8)}: ${ok} entraron, ${failed} fallaron, ${skipped} omitidas`);
  }

  private pause(id: string) {
    // owner: transición interna del motor, por id
    const r = this.db().prepare("UPDATE trade_order SET status = 'PAUSED', updated_at = ? WHERE id = ? AND status = 'RUNNING'").run(Date.now(), id);
    if (!r.changes) return;
    const v = this.show(id);
    if (v.taskId) return; // la pausa la gestiona su automatización
    addPaused(this.db(), this.ownerOf(id), { id, kind: "orden", label: `${v.side === "buy" ? "Compra" : "Venta"} en ${v.items.length} wallets` });
  }

  /** La automatización pausa o para su orden: no se envía nada más (lo ya emitido termina). */
  halt(userId: string, id: string) {
    this.db().prepare("UPDATE trade_order SET status = 'PAUSED', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'RUNNING'").run(Date.now(), id, userId);
  }

  /** Tarea parada: lo que no llegó a enviarse queda omitido con el motivo y la orden se cierra. */
  async cancel(userId: string, id: string, reason: string) {
    this.view(userId, id);
    this.halt(userId, id);
    await this.waitIdle(id, 60_000, userId);
    const db = this.db();
    const items = db.prepare("SELECT ord, wallet_id FROM trade_order_item WHERE order_id = ? AND status = 'PENDING'").all(id) as { ord: number; wallet_id: string }[];
    for (const it of items) {
      // owner: clave derivada del id de la orden
      const sent = db.prepare("SELECT status FROM tx WHERE idempotency_key = ?").get(`trade:${id}:${it.wallet_id}`) as { status: string } | undefined;
      // un envío ya emitido (SENT) se queda pendiente: la conciliación con la cadena dirá si entró
      if (sent?.status === "CONFIRMED") db.prepare("UPDATE trade_order_item SET status = 'OK', reason = NULL WHERE order_id = ? AND ord = ?").run(id, it.ord);
      else if (!sent || sent.status === "FAILED" || sent.status === "EXPIRED") db.prepare("UPDATE trade_order_item SET status = 'SKIPPED', reason = ? WHERE order_id = ? AND ord = ?").run(reason, id, it.ord);
    }
    if (this.status(id) === "PAUSED") this.finish(id);
  }

  /** Al bloquear o reiniciar: lo RUNNING pasa a PAUSED y solo se reanuda con confirmación (REQ-AUTO-008). */
  /** Todo lo RUNNING pasa a pausa; con `userId`, solo lo de esa cuenta (al desactivarla). */
  pauseAllRunning(userId?: string) {
    // owner: recorrido global (reinicio); cada pausa va a la lista de su dueño
    const ids = (userId
      ? this.db().prepare("SELECT id FROM trade_order WHERE status = 'RUNNING' AND user_id = ?").all(userId)
      : this.db().prepare("SELECT id FROM trade_order WHERE status = 'RUNNING'").all()) as { id: string }[]; // owner: recorrido global (reinicio o bloqueo)
    for (const { id } of ids) this.pause(id);
    return ids.length;
  }
}
