// Informe persistente y consultable de ejecución por firma, wallet y orden/lanzamiento.
// Guarda en `kv` (aislado por user_id, sin migración SQLite) la cotización real que salió,
// los tiempos medidos (preparación, envío, confirmación), reintentos, clasificación de fallos
// y el resultado conciliado por firma desde metadatos + eventos confirmados.
import type { DB } from "./db";
import { kvGet, kvSet } from "./db";
import { notFound } from "./owner";
import type { ChainManager } from "./chain-manager";
import type { RawTx, Side } from "./chain/types";
import {
  classifyErrorCategory,
  computePriceComparison,
  reconcileTradeFromTx,
  type ErrorCategory,
} from "./chain/tx-meta";

export type ReconciliationState = "reconciled" | "pending" | "unavailable";

export type StoredQuote = {
  amountIn: string;
  expectedOut: string;
  limit: string;
  slippagePct: number;
  venue?: string;
  /** Market cap proyectado tras la operación al cotizar (NO es el precio de ejecución). */
  projectedMarketCapLamports?: string;
  quotedAt: number;
};

export type StoredTimings = {
  prepareMs?: number | null;
  sendMs?: number | null;
  confirmMs?: number | null;
  landedAfterCreateMs?: number | null;
  sentAfterCreateMs?: number | null;
};

export type StoredFill = {
  reconciliation: ReconciliationState;
  failedOnChain?: boolean;
  slot?: number | null;
  blockTime?: number | null;
  venue?: string | null;
  grossIn?: string | null;
  grossOut?: string | null;
  netSolDelta?: string | null;
  resultValue?: string | null;
  networkFeeLamports?: string | null;
  jitoTipLamports?: string | null;
  jitoTipEstimated?: boolean;
  rentLamports?: string | null;
  padFeeLamports?: string | null;
  expectedLamportsPerToken?: number | null;
  effectiveLamportsPerToken?: number | null;
  deviationPct?: number | null;
  priceDirection?: "favorable" | "adverse" | "neutral" | null;
  priceUnit?: string;
};

export type StoredAttemptMeta = {
  key: string;
  role?: "dev" | "bundle" | "snipe" | "trade";
  walletId: string;
  side: Side;
  quote?: StoredQuote | null;
  timings?: StoredTimings | null;
  retries?: number;
  presigned?: boolean;
  early?: boolean;
  code?: string | null;
  programCode?: number | null;
  errorCategory?: ErrorCategory | null;
  reason?: string | null;
  signature?: string | null;
  expectedTipLamports?: string | null;
  fill?: StoredFill | null;
  updatedAt: number;
};

type StoredBag = {
  v: 1;
  mint: string;
  decimals?: number;
  updatedAt: number;
  items: Record<string, StoredAttemptMeta>;
};

export type ReportEntry = {
  key: string;
  role: "dev" | "bundle" | "snipe" | "sell" | "trade";
  walletId: string;
  walletLabel: string;
  walletAddress: string | null;
  side: Side;
  status: string;
  signature: string | null;
  retries: number;
  presigned: boolean;
  early: boolean;
  code: string | null;
  programCode: number | null;
  errorCategory: ErrorCategory | null;
  reason: string | null;
  quote: StoredQuote | null;
  timings: StoredTimings | null;
  fill: StoredFill;
};

export type ReportTotals = {
  ok: number;
  failed: number;
  skipped: number;
  pending: number;
  unreconciled: number;
  grossBuySolLamports: string;
  grossSellSolLamports: string;
  netSolDeltaLamports: string;
  networkFeeLamports: string;
  jitoTipLamports: string;
  jitoTipHasEstimates: boolean;
  rentLamports: string;
  rentKnown: boolean;
  padFeeLamports: string;
};

export type OrderExecutionReport = {
  id: string;
  mint: string;
  side: Side;
  status: string;
  mode: string;
  source: string;
  slippagePct: number;
  createdAt: number;
  updatedAt: number;
  historyIncomplete: boolean;
  totals: ReportTotals;
  entries: ReportEntry[];
};

export type LaunchExecutionReport = {
  id: string;
  mint: string;
  name: string;
  symbol: string;
  mode: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  landedAt: number | null;
  historyIncomplete: boolean;
  totals: ReportTotals;
  entries: ReportEntry[];
};

const MAX_RECONCILE_BATCH = 20;
const DEFAULT_DECIMALS = 6;
const PRICE_UNIT = "lamports / token";

const orderKey = (userId: string, orderId: string) => `exec-report:${userId}:order:${orderId}`;
const launchKey = (userId: string, launchId: string) => `exec-report:${userId}:launch:${launchId}`;

function parseBag(raw: string | null): StoredBag | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredBag;
    if (parsed && parsed.v === 1 && typeof parsed.items === "object") return parsed;
  } catch {}
  return null;
}

function emptyFill(reconciliation: ReconciliationState = "unavailable"): StoredFill {
  return {
    reconciliation,
    failedOnChain: false,
    slot: null,
    blockTime: null,
    venue: null,
    grossIn: null,
    grossOut: null,
    netSolDelta: null,
    resultValue: null,
    networkFeeLamports: null,
    jitoTipLamports: null,
    jitoTipEstimated: false,
    rentLamports: null,
    padFeeLamports: null,
    expectedLamportsPerToken: null,
    effectiveLamportsPerToken: null,
    deviationPct: null,
    priceDirection: null,
    priceUnit: PRICE_UNIT,
  };
}

function summarizeEntries(entries: ReportEntry[]): ReportTotals {
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let pending = 0;
  let unreconciled = 0;
  let grossBuySol = 0n;
  let grossSellSol = 0n;
  let netSol = 0n;
  let networkFee = 0n;
  let jitoTip = 0n;
  let jitoTipHasEstimates = false;
  let rent = 0n;
  let rentKnown = false;
  let padFee = 0n;

  for (const e of entries) {
    if (e.status === "OK") ok++;
    else if (e.status === "FAILED") failed++;
    else if (e.status === "SKIPPED" || e.status === "CANCELLED") skipped++;
    else pending++;

    if (e.fill.reconciliation === "pending") unreconciled++;

    if (e.fill.reconciliation === "reconciled") {
      if (!e.fill.failedOnChain) {
        if (e.side === "buy" && e.fill.grossIn) grossBuySol += BigInt(e.fill.grossIn);
        if (e.side === "sell" && e.fill.grossOut) grossSellSol += BigInt(e.fill.grossOut);
      }
      if (e.fill.netSolDelta) netSol += BigInt(e.fill.netSolDelta);
      if (e.fill.networkFeeLamports) networkFee += BigInt(e.fill.networkFeeLamports);
      // Nunca sumar propinas de transacciones fallidas en cadena
      if (!e.fill.failedOnChain && e.fill.jitoTipLamports) {
        jitoTip += BigInt(e.fill.jitoTipLamports);
        if (e.fill.jitoTipEstimated) jitoTipHasEstimates = true;
      }
      if (!e.fill.failedOnChain && e.fill.rentLamports !== null && e.fill.rentLamports !== undefined) {
        rent += BigInt(e.fill.rentLamports);
        rentKnown = true;
      }
      if (!e.fill.failedOnChain && e.fill.padFeeLamports) padFee += BigInt(e.fill.padFeeLamports);
    }
  }

  return {
    ok,
    failed,
    skipped,
    pending,
    unreconciled,
    grossBuySolLamports: grossBuySol.toString(),
    grossSellSolLamports: grossSellSol.toString(),
    netSolDeltaLamports: netSol.toString(),
    networkFeeLamports: networkFee.toString(),
    jitoTipLamports: jitoTip.toString(),
    jitoTipHasEstimates,
    rentLamports: rent.toString(),
    rentKnown,
    padFeeLamports: padFee.toString(),
  };
}

export class ExecutionReports {
  private inflight = new Map<string, Promise<void>>();

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private log: (m: string) => void,
  ) {}

  private loadBag(key: string): StoredBag | null {
    return parseBag(kvGet(this.db(), key) ?? null);
  }

  private saveBag(key: string, bag: StoredBag) {
    bag.updatedAt = Date.now();
    kvSet(this.db(), key, JSON.stringify(bag));
  }

  /** Guarda o actualiza los metadatos de un intento en una orden (síncrono en SQLite local, sin RPC). */
  recordOrderItem(
    userId: string,
    orderId: string,
    mint: string,
    ord: number,
    patch: Omit<Partial<StoredAttemptMeta>, "key"> & { walletId: string; side: Side },
    opts: { preserveExistingQuote?: boolean } = {},
  ) {
    const k = orderKey(userId, orderId);
    const bag = this.loadBag(k) ?? { v: 1, mint, updatedAt: Date.now(), items: {} };
    const itemKey = String(ord);
    const prev = bag.items[itemKey];
    const nextQuote = opts.preserveExistingQuote && prev?.quote ? prev.quote : patch.quote !== undefined ? patch.quote : prev?.quote;
    const nextTimings: StoredTimings | null =
      prev?.timings || patch.timings ? { ...(prev?.timings ?? {}), ...(patch.timings ?? {}) } : null;
    const nextFill = patch.fill !== undefined ? patch.fill : prev?.fill;
    const code = patch.code !== undefined ? patch.code : prev?.code;
    const programCode = patch.programCode !== undefined ? patch.programCode : prev?.programCode;
    const reason = patch.reason !== undefined ? patch.reason : prev?.reason;
    const errorCategory =
      patch.errorCategory !== undefined
        ? patch.errorCategory
        : code || programCode || reason
          ? classifyErrorCategory(code, programCode, reason)
          : prev?.errorCategory ?? null;

    bag.items[itemKey] = {
      key: itemKey,
      role: "trade",
      walletId: patch.walletId,
      side: patch.side,
      quote: nextQuote ?? null,
      timings: nextTimings,
      retries: patch.retries ?? prev?.retries ?? 0,
      presigned: patch.presigned ?? prev?.presigned ?? false,
      early: patch.early ?? prev?.early ?? false,
      code: code ?? null,
      programCode: programCode ?? null,
      errorCategory,
      reason: reason ?? null,
      signature: patch.signature !== undefined ? patch.signature : prev?.signature ?? null,
      expectedTipLamports: patch.expectedTipLamports !== undefined ? patch.expectedTipLamports : prev?.expectedTipLamports ?? null,
      fill: nextFill ?? null,
      updatedAt: Date.now(),
    };
    this.saveBag(k, bag);
  }

  /** Guarda o actualiza los metadatos de un intento en un lanzamiento (dev, bundle o snipe). */
  recordLaunchItem(
    userId: string,
    launchId: string,
    mint: string,
    itemKey: string,
    patch: Omit<Partial<StoredAttemptMeta>, "key"> & { role: "dev" | "bundle" | "snipe"; walletId: string; side: Side },
    opts: { preserveExistingQuote?: boolean } = {},
  ) {
    const k = launchKey(userId, launchId);
    const bag = this.loadBag(k) ?? { v: 1, mint, updatedAt: Date.now(), items: {} };
    const prev = bag.items[itemKey];
    const nextQuote = opts.preserveExistingQuote && prev?.quote ? prev.quote : patch.quote !== undefined ? patch.quote : prev?.quote;
    const nextTimings: StoredTimings | null =
      prev?.timings || patch.timings ? { ...(prev?.timings ?? {}), ...(patch.timings ?? {}) } : null;
    const nextFill = patch.fill !== undefined ? patch.fill : prev?.fill;
    const code = patch.code !== undefined ? patch.code : prev?.code;
    const programCode = patch.programCode !== undefined ? patch.programCode : prev?.programCode;
    const reason = patch.reason !== undefined ? patch.reason : prev?.reason;
    const errorCategory =
      patch.errorCategory !== undefined
        ? patch.errorCategory
        : code || programCode || reason
          ? classifyErrorCategory(code, programCode, reason)
          : prev?.errorCategory ?? null;

    bag.items[itemKey] = {
      key: itemKey,
      role: patch.role,
      walletId: patch.walletId,
      side: patch.side,
      quote: nextQuote ?? null,
      timings: nextTimings,
      retries: patch.retries ?? prev?.retries ?? 0,
      presigned: patch.presigned ?? prev?.presigned ?? false,
      early: patch.early ?? prev?.early ?? false,
      code: code ?? null,
      programCode: programCode ?? null,
      errorCategory,
      reason: reason ?? null,
      signature: patch.signature !== undefined ? patch.signature : prev?.signature ?? null,
      expectedTipLamports: patch.expectedTipLamports !== undefined ? patch.expectedTipLamports : prev?.expectedTipLamports ?? null,
      fill: nextFill ?? null,
      updatedAt: Date.now(),
    };
    this.saveBag(k, bag);
  }

  /** Devuelve el diagnóstico persistido de un item de orden (para `Trading.show` tras reinicio). */
  storedOrderItem(userId: string, orderId: string, ord: number): StoredAttemptMeta | null {
    return this.loadBag(orderKey(userId, orderId))?.items[String(ord)] ?? null;
  }

  /** Programa conciliación asíncrona por firma para una orden sin frenar el camino de envío. */
  scheduleOrderReconcile(params: {
    userId: string;
    orderId: string;
    ord: number;
    mint: string;
    walletId: string;
    walletAddress: string;
    side: Side;
    signature: string;
    expectedTipLamports?: bigint;
  }) {
    const taskKey = `order:${params.orderId}:${params.ord}`;
    const job = this.reconcileSingleOrderItem(params)
      .catch((e) => this.log(`Conciliación orden ${params.orderId.slice(0, 8)}#${params.ord}: ${(e as Error).message}`))
      .finally(() => {
        if (this.inflight.get(taskKey) === job) this.inflight.delete(taskKey);
      });
    this.inflight.set(taskKey, job);
  }

  /** Programa conciliación asíncrona por firma para un elemento de lanzamiento (dev, bundle o snipe). */
  scheduleLaunchReconcile(params: {
    userId: string;
    launchId: string;
    itemKey: string;
    role: "dev" | "bundle" | "snipe";
    ord?: number;
    mint: string;
    walletId: string;
    walletAddress: string;
    signature: string;
    devBuyZero?: boolean;
    expectedTipLamports?: bigint;
  }) {
    const taskKey = `launch:${params.launchId}:${params.itemKey}`;
    const job = this.reconcileSingleLaunchItem(params)
      .catch((e) => this.log(`Conciliación lanzamiento ${params.launchId.slice(0, 8)}:${params.itemKey}: ${(e as Error).message}`))
      .finally(() => {
        if (this.inflight.get(taskKey) === job) this.inflight.delete(taskKey);
      });
    this.inflight.set(taskKey, job);
  }

  /** Espera las conciliaciones en vuelo de una orden o lanzamiento (para `waitIdle`, nunca durante el envío). */
  async waitPending(prefix: string, timeoutMs = 5_000) {
    const matching = [...this.inflight.entries()].filter(([k]) => k.startsWith(prefix)).map(([, p]) => p);
    if (!matching.length) return;
    await Promise.race([Promise.allSettled(matching), new Promise<void>((r) => setTimeout(r, timeoutMs))]);
  }

  private buildFillFromTx(
    rawTx: RawTx,
    params: {
      mint: string;
      walletAddress: string;
      side: Side;
      quote?: StoredQuote | null;
      expectedTipLamports?: bigint;
      devBuyZero?: boolean;
      decimals?: number;
    },
  ): StoredFill {
    const chain = this.chain.get();
    if (params.devBuyZero && !rawTx.err) {
      const solDelta = rawTx.deltas ? (rawTx.deltas[params.walletAddress] ?? 0n) : null;
      const networkFee = rawTx.fee ?? null;
      const jitoTip = rawTx.jitoTipLamports ?? 0n;
      const rent =
        solDelta !== null && networkFee !== null ? -(networkFee + jitoTip) - solDelta : null;
      return {
        reconciliation: "reconciled",
        failedOnChain: false,
        slot: rawTx.slot,
        blockTime: rawTx.blockTime,
        venue: "curve",
        grossIn: "0",
        grossOut: "0",
        netSolDelta: solDelta !== null ? solDelta.toString() : null,
        resultValue: "0",
        networkFeeLamports: networkFee !== null ? networkFee.toString() : null,
        jitoTipLamports: jitoTip.toString(),
        jitoTipEstimated: false,
        rentLamports: rent !== null ? rent.toString() : null,
        padFeeLamports: "0",
        expectedLamportsPerToken: null,
        effectiveLamportsPerToken: null,
        deviationPct: null,
        priceDirection: null,
        priceUnit: PRICE_UNIT,
      };
    }

    const events = chain.adapter.parseEvents(rawTx);
    const rec = reconcileTradeFromTx(rawTx, {
      mint: params.mint,
      wallet: params.walletAddress,
      side: params.side,
      events,
      expectedTipLamports: params.expectedTipLamports ?? 0n,
    });
    if (!rec.reconciled) {
      return { ...emptyFill("pending"), slot: rawTx.slot, blockTime: rawTx.blockTime };
    }
    const cmp = rec.failedOnChain
      ? { expectedLamportsPerToken: null, effectiveLamportsPerToken: null, deviationPct: null, direction: null }
      : computePriceComparison({
          side: params.side,
          quote: params.quote ?? null,
          grossIn: rec.grossIn,
          grossOut: rec.grossOut,
          tokenDecimals: params.decimals ?? DEFAULT_DECIMALS,
        });
    return {
      reconciliation: "reconciled",
      failedOnChain: rec.failedOnChain,
      slot: rec.slot,
      blockTime: rec.blockTime,
      venue: rec.venue,
      grossIn: rec.grossIn !== null ? rec.grossIn.toString() : null,
      grossOut: rec.grossOut !== null ? rec.grossOut.toString() : null,
      netSolDelta: rec.netSolDelta !== null ? rec.netSolDelta.toString() : null,
      resultValue: rec.resultValue !== null ? rec.resultValue.toString() : null,
      networkFeeLamports: rec.networkFeeLamports !== null ? rec.networkFeeLamports.toString() : null,
      jitoTipLamports: rec.jitoTipLamports.toString(),
      jitoTipEstimated: rec.jitoTipEstimated,
      rentLamports: rec.rentLamports !== null ? rec.rentLamports.toString() : null,
      padFeeLamports: rec.padFeeLamports !== null ? rec.padFeeLamports.toString() : null,
      expectedLamportsPerToken: cmp.expectedLamportsPerToken,
      effectiveLamportsPerToken: cmp.effectiveLamportsPerToken,
      deviationPct: cmp.deviationPct,
      priceDirection: cmp.direction,
      priceUnit: PRICE_UNIT,
    };
  }

  private async reconcileSingleOrderItem(params: {
    userId: string;
    orderId: string;
    ord: number;
    mint: string;
    walletId: string;
    walletAddress: string;
    side: Side;
    signature: string;
    expectedTipLamports?: bigint;
  }) {
    const chain = this.chain.get();
    const txs = await chain.reader.transactions([params.signature]).catch(() => [] as RawTx[]);
    const rawTx = txs.find((t) => t.signature === params.signature);
    const existing = this.storedOrderItem(params.userId, params.orderId, params.ord);
    if (!rawTx) {
      this.recordOrderItem(params.userId, params.orderId, params.mint, params.ord, {
        walletId: params.walletId,
        side: params.side,
        signature: params.signature,
        fill: emptyFill("pending"),
      }, { preserveExistingQuote: true });
      return;
    }
    const fill = this.buildFillFromTx(rawTx, {
      mint: params.mint,
      walletAddress: params.walletAddress,
      side: params.side,
      quote: existing?.quote ?? null,
      expectedTipLamports: params.expectedTipLamports ?? (existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : 0n),
    });
    this.recordOrderItem(params.userId, params.orderId, params.mint, params.ord, {
      walletId: params.walletId,
      side: params.side,
      signature: params.signature,
      fill,
    }, { preserveExistingQuote: true });

    if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.resultValue !== null && fill.resultValue !== undefined) {
      // owner: order_id validado por pertenencia del usuario
      this.db()
        .prepare("UPDATE trade_order_item SET result = ? WHERE order_id = ? AND ord = ? AND status = 'OK'")
        .run(fill.resultValue, params.orderId, params.ord);
    }
  }

  private async reconcileSingleLaunchItem(params: {
    userId: string;
    launchId: string;
    itemKey: string;
    role: "dev" | "bundle" | "snipe";
    ord?: number;
    mint: string;
    walletId: string;
    walletAddress: string;
    signature: string;
    devBuyZero?: boolean;
    expectedTipLamports?: bigint;
  }) {
    const chain = this.chain.get();
    const txs = await chain.reader.transactions([params.signature]).catch(() => [] as RawTx[]);
    const rawTx = txs.find((t) => t.signature === params.signature);
    const bag = this.loadBag(launchKey(params.userId, params.launchId));
    const existing = bag?.items[params.itemKey];
    if (!rawTx) {
      this.recordLaunchItem(params.userId, params.launchId, params.mint, params.itemKey, {
        role: params.role,
        walletId: params.walletId,
        side: "buy",
        signature: params.signature,
        fill: emptyFill("pending"),
      }, { preserveExistingQuote: true });
      return;
    }
    const fill = this.buildFillFromTx(rawTx, {
      mint: params.mint,
      walletAddress: params.walletAddress,
      side: "buy",
      quote: existing?.quote ?? null,
      expectedTipLamports: params.expectedTipLamports ?? (existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : 0n),
      devBuyZero: params.devBuyZero,
    });
    this.recordLaunchItem(params.userId, params.launchId, params.mint, params.itemKey, {
      role: params.role,
      walletId: params.walletId,
      side: "buy",
      signature: params.signature,
      fill,
    }, { preserveExistingQuote: true });

    if (params.ord !== undefined && fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.grossOut !== null && fill.grossOut !== undefined) {
      // owner: launch_id validado por pertenencia del usuario
      this.db()
        .prepare("UPDATE launch_buy SET tokens = ? WHERE launch_id = ? AND ord = ? AND status = 'OK'")
        .run(fill.grossOut, params.launchId, params.ord);
    }
  }

  /** Concilia en lote las firmas pendientes de un conjunto de entradas (recuperación tras reinicio o recarga). */
  private async fetchBatchTxs(signatures: string[]): Promise<Map<string, RawTx>> {
    const unique = [...new Set(signatures.filter(Boolean))].slice(0, MAX_RECONCILE_BATCH);
    if (!unique.length) return new Map();
    const txs = await this.chain.get().reader.transactions(unique).catch(() => [] as RawTx[]);
    return new Map(txs.map((t) => [t.signature, t]));
  }

  /** Informe completo de una orden del usuario (404 si no es suya). */
  async getOrderReport(userId: string, orderId: string, prefetchedTxs?: Map<string, RawTx>): Promise<OrderExecutionReport> {
    const db = this.db();
    const o = db
      .prepare("SELECT id, mint, side, status, config, created_at, updated_at FROM trade_order WHERE id = ? AND user_id = ?")
      .get(orderId, userId) as
      | { id: string; mint: string; side: Side; status: string; config: string; created_at: number; updated_at: number }
      | undefined;
    if (!o) throw notFound("Orden no encontrada.");
    const cfg = JSON.parse(o.config) as { mode: string; source: string; slippagePct: number };
    const rows = db
      .prepare(
        `SELECT i.ord, i.wallet_id AS walletId, w.label, w.address, i.status, i.amount, i.result, i.signature, i.reason, MAX(i.attempts - 1, 0) AS retries, t.tip_lamports AS txTip
         FROM trade_order_item i
         LEFT JOIN wallet w ON w.id = i.wallet_id AND w.user_id = ?
         LEFT JOIN tx t ON t.idempotency_key = 'trade:' || i.order_id || ':' || i.wallet_id AND t.user_id = ?
         WHERE i.order_id = ?
         ORDER BY i.ord`,
      )
      .all(userId, userId, orderId) as {
      ord: number;
      walletId: string;
      label: string | null;
      address: string | null;
      status: string;
      amount: string | null;
      result: string | null;
      signature: string | null;
      reason: string | null;
      retries: number;
      txTip: number | null;
    }[];

    const bag = this.loadBag(orderKey(userId, orderId));
    const historyIncomplete = !bag && rows.some((r) => r.status !== "PENDING");

    // Identificar firmas aún por conciliar
    const needFetch: string[] = [];
    for (const r of rows) {
      const stored = bag?.items[String(r.ord)];
      if (r.signature && r.address && stored?.fill?.reconciliation !== "reconciled") {
        needFetch.push(r.signature);
      }
    }
    const txMap = prefetchedTxs ?? (await this.fetchBatchTxs(needFetch));

    const entries: ReportEntry[] = [];
    for (const r of rows) {
      const itemKey = String(r.ord);
      const stored = bag?.items[itemKey] ?? null;
      let fill: StoredFill;
      if (stored?.fill?.reconciliation === "reconciled") {
        fill = stored.fill;
      } else if (r.signature && r.address) {
        const rawTx = txMap.get(r.signature);
        if (rawTx) {
          fill = this.buildFillFromTx(rawTx, {
            mint: o.mint,
            walletAddress: r.address,
            side: o.side,
            quote: stored?.quote ?? null,
            expectedTipLamports: stored?.expectedTipLamports ? BigInt(stored.expectedTipLamports) : r.txTip ? BigInt(r.txTip) : 0n,
          });
          this.recordOrderItem(userId, orderId, o.mint, r.ord, {
            walletId: r.walletId,
            side: o.side,
            signature: r.signature,
            fill,
          }, { preserveExistingQuote: true });
          if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.resultValue !== null && fill.resultValue !== undefined && r.status === "OK" && r.result !== fill.resultValue) {
            // owner: orden comprobada arriba por user_id
            db.prepare("UPDATE trade_order_item SET result = ? WHERE order_id = ? AND ord = ? AND status = 'OK'").run(fill.resultValue, orderId, r.ord);
          }
        } else {
          fill = emptyFill("pending");
        }
      } else {
        fill = emptyFill(r.status === "PENDING" ? "pending" : "unavailable");
      }

      const reason = r.reason ?? stored?.reason ?? null;
      const code = stored?.code ?? (r.status === "PENDING" ? "PENDING" : null);
      const programCode = stored?.programCode ?? null;
      const errorCategory =
        r.status === "OK"
          ? null
          : stored?.errorCategory ?? (code || programCode || reason ? classifyErrorCategory(code, programCode, reason) : null);

      entries.push({
        key: itemKey,
        role: "trade",
        walletId: r.walletId,
        walletLabel: r.label ?? r.walletId.slice(0, 8),
        walletAddress: r.address ?? null,
        side: o.side,
        status: r.status,
        signature: r.signature ?? stored?.signature ?? null,
        retries: Math.max(r.retries, stored?.retries ?? 0),
        presigned: stored?.presigned ?? false,
        early: stored?.early ?? false,
        code,
        programCode,
        errorCategory,
        reason,
        quote: stored?.quote ?? null,
        timings: stored?.timings ?? null,
        fill,
      });
    }

    return {
      id: o.id,
      mint: o.mint,
      side: o.side,
      status: o.status,
      mode: cfg.mode,
      source: cfg.source,
      slippagePct: cfg.slippagePct,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
      historyIncomplete,
      totals: summarizeEntries(entries),
      entries,
    };
  }

  /** Informe completo de un lanzamiento del usuario (dev, bundle, snipes y ventas programadas). */
  async getLaunchReport(userId: string, launchId: string, prefetchedTxs?: Map<string, RawTx>): Promise<LaunchExecutionReport> {
    const db = this.db();
    const l = db
      .prepare("SELECT id, mint, status, config, create_sig, error, created_at, updated_at FROM launch WHERE id = ? AND user_id = ?")
      .get(launchId, userId) as
      | { id: string; mint: string; status: string; config: string; create_sig: string | null; error: string | null; created_at: number; updated_at: number }
      | undefined;
    if (!l) throw notFound("Lanzamiento no encontrado.");

    const cfg = JSON.parse(l.config) as {
      name: string;
      symbol: string;
      mode: string;
      devWalletId: string;
      devBuyLamports: string;
      slippagePct: number;
    };
    const devWallet = db
      .prepare("SELECT id, label, address FROM wallet WHERE id = ? AND user_id = ?")
      .get(cfg.devWalletId, userId) as { id: string; label: string; address: string } | undefined;

    const landedRaw = Number(kvGet(db, `launch-landed:${launchId}`) ?? 0);
    const createTx = db
      .prepare("SELECT created_at, updated_at, tip_lamports FROM tx WHERE idempotency_key = ? AND user_id = ?")
      .get(`launch:${launchId}:create`, userId) as { created_at: number; updated_at: number; tip_lamports: number | null } | undefined;
    const landedAt = landedRaw > 0 ? landedRaw : createTx?.updated_at ?? null;

    const buys = db
      .prepare(
        `SELECT b.ord, b.role, b.wallet_id AS walletId, w.label, w.address, b.lamports, b.status, b.tokens, b.signature, b.reason,
                t.created_at AS sentAt, t.updated_at AS txUpdatedAt, t.tip_lamports AS txTip
         FROM launch_buy b
         LEFT JOIN wallet w ON w.id = b.wallet_id AND w.user_id = ?
         LEFT JOIN tx t ON t.idempotency_key = 'launch:' || b.launch_id || ':buy:' || b.wallet_id AND t.user_id = ?
         WHERE b.launch_id = ?
         ORDER BY b.ord`,
      )
      .all(userId, userId, launchId) as {
      ord: number;
      role: "bundle" | "snipe";
      walletId: string;
      label: string | null;
      address: string | null;
      lamports: number;
      status: string;
      tokens: string | null;
      signature: string | null;
      reason: string | null;
      sentAt: number | null;
      txUpdatedAt: number | null;
      txTip: number | null;
    }[];

    const sells = db
      .prepare(
        `SELECT s.wallet_id AS walletId, w.label, w.address, s.pct, s.status, s.order_id AS orderId, s.reason
         FROM launch_sell s
         LEFT JOIN wallet w ON w.id = s.wallet_id AND w.user_id = ?
         WHERE s.launch_id = ?
         ORDER BY s.rowid`,
      )
      .all(userId, launchId) as {
      walletId: string;
      label: string | null;
      address: string | null;
      pct: number;
      status: string;
      orderId: string | null;
      reason: string | null;
    }[];

    const bag = this.loadBag(launchKey(userId, launchId));
    const historyIncomplete = !bag && l.status !== "PREPARED";
    const devBuyZero = BigInt(cfg.devBuyLamports || "0") === 0n;

    // Recopilar firmas sin conciliar
    const needFetch: string[] = [];
    if (l.create_sig && devWallet?.address && bag?.items["dev"]?.fill?.reconciliation !== "reconciled") {
      needFetch.push(l.create_sig);
    }
    for (const b of buys) {
      const k = `${b.role}:${b.walletId}`;
      if (b.signature && b.address && bag?.items[k]?.fill?.reconciliation !== "reconciled") {
        needFetch.push(b.signature);
      }
    }
    const txMap = prefetchedTxs ?? (await this.fetchBatchTxs(needFetch));

    const entries: ReportEntry[] = [];

    // 1) Dev (creación + dev buy)
    const devStored = bag?.items["dev"] ?? null;
    const devStatus = l.create_sig ? "OK" : l.status === "FAILED" ? "FAILED" : l.status === "PREPARED" ? "PENDING" : "PENDING";
    let devFill: StoredFill;
    if (devStored?.fill?.reconciliation === "reconciled") {
      devFill = devStored.fill;
    } else if (l.create_sig && devWallet?.address) {
      const rawTx = txMap.get(l.create_sig);
      if (rawTx) {
        devFill = this.buildFillFromTx(rawTx, {
          mint: l.mint,
          walletAddress: devWallet.address,
          side: "buy",
          quote: devStored?.quote ?? null,
          expectedTipLamports: devStored?.expectedTipLamports ? BigInt(devStored.expectedTipLamports) : createTx?.tip_lamports ? BigInt(createTx.tip_lamports) : 0n,
          devBuyZero,
        });
        this.recordLaunchItem(userId, launchId, l.mint, "dev", {
          role: "dev",
          walletId: cfg.devWalletId,
          side: "buy",
          signature: l.create_sig,
          fill: devFill,
        }, { preserveExistingQuote: true });
      } else {
        devFill = emptyFill("pending");
      }
    } else {
      devFill = emptyFill(devStatus === "PENDING" ? "pending" : "unavailable");
    }

    const devReason = devStatus === "FAILED" ? l.error ?? devStored?.reason ?? null : devStored?.reason ?? null;
    entries.push({
      key: "dev",
      role: "dev",
      walletId: cfg.devWalletId,
      walletLabel: devWallet?.label ?? "Dev",
      walletAddress: devWallet?.address ?? null,
      side: "buy",
      status: devStatus,
      signature: l.create_sig ?? devStored?.signature ?? null,
      retries: devStored?.retries ?? 0,
      presigned: false,
      early: false,
      code: devStored?.code ?? (devStatus === "PENDING" ? "PENDING" : null),
      programCode: devStored?.programCode ?? null,
      errorCategory:
        devStatus === "OK"
          ? null
          : devStored?.errorCategory ?? (devReason ? classifyErrorCategory(devStored?.code, devStored?.programCode, devReason) : null),
      reason: devReason,
      quote: devStored?.quote ?? null,
      timings: devStored?.timings ?? null,
      fill: devFill,
    });

    // 2) Bundle y Snipe buys
    for (const b of buys) {
      const itemKey = `${b.role}:${b.walletId}`;
      const stored = bag?.items[itemKey] ?? null;
      let fill: StoredFill;
      if (stored?.fill?.reconciliation === "reconciled") {
        fill = stored.fill;
      } else if (b.signature && b.address) {
        const rawTx = txMap.get(b.signature);
        if (rawTx) {
          fill = this.buildFillFromTx(rawTx, {
            mint: l.mint,
            walletAddress: b.address,
            side: "buy",
            quote: stored?.quote ?? null,
            expectedTipLamports: stored?.expectedTipLamports ? BigInt(stored.expectedTipLamports) : b.txTip ? BigInt(b.txTip) : 0n,
          });
          this.recordLaunchItem(userId, launchId, l.mint, itemKey, {
            role: b.role,
            walletId: b.walletId,
            side: "buy",
            signature: b.signature,
            fill,
          }, { preserveExistingQuote: true });
          if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.grossOut !== null && fill.grossOut !== undefined && b.status === "OK" && b.tokens !== fill.grossOut) {
            // owner: lanzamiento comprobado arriba por user_id
            db.prepare("UPDATE launch_buy SET tokens = ? WHERE launch_id = ? AND ord = ? AND status = 'OK'").run(fill.grossOut, launchId, b.ord);
          }
        } else {
          fill = emptyFill("pending");
        }
      } else {
        fill = emptyFill(b.status === "PENDING" ? "pending" : "unavailable");
      }

      const fallbackTimings: StoredTimings | null =
        landedAt && b.sentAt !== null
          ? {
              sentAfterCreateMs: Math.max(0, b.sentAt - landedAt),
              confirmMs: b.txUpdatedAt !== null && b.sentAt !== null ? Math.max(0, b.txUpdatedAt - b.sentAt) : null,
            }
          : null;
      const timings = stored?.timings ? { ...(fallbackTimings ?? {}), ...stored.timings } : fallbackTimings;
      const reason = b.reason ?? stored?.reason ?? null;
      const code = stored?.code ?? (b.status === "PENDING" ? "PENDING" : null);
      const programCode = stored?.programCode ?? null;
      entries.push({
        key: itemKey,
        role: b.role,
        walletId: b.walletId,
        walletLabel: b.label ?? b.walletId.slice(0, 8),
        walletAddress: b.address ?? null,
        side: "buy",
        status: b.status,
        signature: b.signature ?? stored?.signature ?? null,
        retries: stored?.retries ?? 0,
        presigned: stored?.presigned ?? false,
        early: stored?.early ?? false,
        code,
        programCode,
        errorCategory:
          b.status === "OK"
            ? null
            : stored?.errorCategory ?? (code || programCode || reason ? classifyErrorCategory(code, programCode, reason) : null),
        reason,
        quote: stored?.quote ?? null,
        timings,
        fill,
      });
    }

    // 3) Ventas programadas del lanzamiento (enlazadas a su orden si ya salieron)
    for (const s of sells) {
      if (s.orderId) {
        try {
          const sellReport = await this.getOrderReport(userId, s.orderId, txMap);
          const first = sellReport.entries[0];
          if (first) {
            entries.push({ ...first, key: `sell:${s.walletId}`, role: "sell" });
            continue;
          }
        } catch {}
      }
      entries.push({
        key: `sell:${s.walletId}`,
        role: "sell",
        walletId: s.walletId,
        walletLabel: s.label ?? s.walletId.slice(0, 8),
        walletAddress: s.address ?? null,
        side: "sell",
        status: s.status,
        signature: null,
        retries: 0,
        presigned: false,
        early: false,
        code: s.status === "PENDING" ? "PENDING" : null,
        programCode: null,
        errorCategory: s.status === "OK" ? null : s.reason ? classifyErrorCategory(null, null, s.reason) : null,
        reason: s.reason ?? null,
        quote: null,
        timings: null,
        fill: emptyFill(s.status === "PENDING" ? "pending" : "unavailable"),
      });
    }

    return {
      id: l.id,
      mint: l.mint,
      name: cfg.name,
      symbol: cfg.symbol,
      mode: cfg.mode,
      status: l.status,
      createdAt: l.created_at,
      updatedAt: l.updated_at,
      landedAt,
      historyIncomplete,
      totals: summarizeEntries(entries),
      entries,
    };
  }

  /** Informe consolidado de un mint para el usuario actual (lanzamientos propios + órdenes recientes en ese mint). */
  async getMintReport(userId: string, mint: string) {
    const db = this.db();
    const launchIds = (
      db
        .prepare("SELECT id FROM launch WHERE user_id = ? AND mint = ? ORDER BY created_at DESC LIMIT 5")
        .all(userId, mint) as { id: string }[]
    ).map((r) => r.id);

    const orderIds = (
      db
        .prepare("SELECT id FROM trade_order WHERE user_id = ? AND mint = ? ORDER BY created_at DESC LIMIT 20")
        .all(userId, mint) as { id: string }[]
    ).map((r) => r.id);

    // Pre-cargar todas las firmas sin conciliar en un solo lote de RPC
    const missingSigs: string[] = [];
    for (const lid of launchIds) {
      const bag = this.loadBag(launchKey(userId, lid));
      const l = db.prepare("SELECT create_sig FROM launch WHERE id = ? AND user_id = ?").get(lid, userId) as { create_sig: string | null } | undefined;
      if (l?.create_sig && bag?.items["dev"]?.fill?.reconciliation !== "reconciled") missingSigs.push(l.create_sig);
      const bs = db.prepare("SELECT role, wallet_id, signature FROM launch_buy WHERE launch_id = ? AND signature IS NOT NULL").all(lid) as { role: string; wallet_id: string; signature: string }[];
      for (const b of bs) {
        if (bag?.items[`${b.role}:${b.wallet_id}`]?.fill?.reconciliation !== "reconciled") missingSigs.push(b.signature);
      }
    }
    for (const oid of orderIds) {
      const bag = this.loadBag(orderKey(userId, oid));
      const its = db.prepare("SELECT ord, signature FROM trade_order_item WHERE order_id = ? AND signature IS NOT NULL").all(oid) as { ord: number; signature: string }[];
      for (const it of its) {
        if (bag?.items[String(it.ord)]?.fill?.reconciliation !== "reconciled") missingSigs.push(it.signature);
      }
    }

    const txMap = await this.fetchBatchTxs(missingSigs);
    const launches: LaunchExecutionReport[] = [];
    for (const lid of launchIds) launches.push(await this.getLaunchReport(userId, lid, txMap));
    const orders: OrderExecutionReport[] = [];
    for (const oid of orderIds) orders.push(await this.getOrderReport(userId, oid, txMap));

    return {
      mint,
      generatedAt: Date.now(),
      launches,
      orders,
    };
  }
}
