// Informe persistente y consultable de ejecución por firma, wallet y orden/lanzamiento.
// Guarda en `kv` (aislado por user_id, sin migración SQLite) la cotización real que salió,
// los tiempos medidos (preparación, emisión, confirmación), intentos previos fallidos,
// clasificación de fallos y el resultado conciliado por firma desde metadatos + eventos confirmados.
// Incluye recuperación interna en segundo plano (sin permisos de admin y sin reenviar nunca órdenes)
// para que usuarios normales también recuperen sus fills exactos tras retrasos del RPC o reinicios.
import type { DB } from "./db";
import { kvGet, kvSet } from "./db";
import { notFound, ownAddresses } from "./owner";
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
  rentEstimated?: boolean;
  otherSolLamports?: string | null;
  padFeeLamports?: string | null;
  expectedLamportsPerToken?: number | null;
  effectiveLamportsPerToken?: number | null;
  deviationPct?: number | null;
  priceDirection?: "favorable" | "adverse" | "neutral" | null;
  priceUnit?: string;
};

export type StoredPriorAttempt = {
  signature: string | null;
  quote?: StoredQuote | null;
  timings?: StoredTimings | null;
  presigned?: boolean;
  early?: boolean;
  code?: string | null;
  programCode?: number | null;
  errorCategory?: ErrorCategory | null;
  reason?: string | null;
  fill?: StoredFill | null;
  at: number;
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
  priorAttempts?: StoredPriorAttempt[];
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
  priorAttempts: StoredPriorAttempt[];
};

export type ReportTotals = {
  ok: number;
  failed: number;
  skipped: number;
  pending: number;
  unreconciled: number;
  isPartial: boolean;
  grossBuySolLamports: string;
  grossBuyKnown: boolean;
  grossSellSolLamports: string;
  grossSellKnown: boolean;
  netSolDeltaLamports: string;
  netSolKnown: boolean;
  networkFeeLamports: string;
  networkFeeKnown: boolean;
  jitoTipLamports: string;
  jitoTipKnown: boolean;
  jitoTipHasEstimates: boolean;
  rentLamports: string;
  rentKnown: boolean;
  rentHasEstimates: boolean;
  otherSolLamports: string;
  otherSolKnown: boolean;
  padFeeLamports: string;
  padFeeKnown: boolean;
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

const RPC_CHUNK_SIZE = 20;
const ON_DEMAND_MAX_SIGS = 200;
const BG_MAX_SIGS = 60;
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
    rentEstimated: false,
    otherSolLamports: null,
    padFeeLamports: null,
    expectedLamportsPerToken: null,
    effectiveLamportsPerToken: null,
    deviationPct: null,
    priceDirection: null,
    priceUnit: PRICE_UNIT,
  };
}

function mergePriorAttempts(prev: StoredPriorAttempt[] | undefined, incoming: StoredPriorAttempt[] | undefined): StoredPriorAttempt[] {
  const list = [...(prev ?? [])];
  for (const cand of incoming ?? []) {
    const idx = list.findIndex((x) => (cand.signature ? x.signature === cand.signature : x.at === cand.at && x.reason === cand.reason));
    if (idx >= 0) {
      const existing = list[idx];
      // Nunca degradar una conciliación ya cerrada del mismo intento previo
      const fill =
        existing.fill?.reconciliation === "reconciled" && cand.fill?.reconciliation !== "reconciled"
          ? existing.fill
          : cand.fill ?? existing.fill ?? null;
      list[idx] = { ...existing, ...cand, fill };
    } else {
      list.push(cand);
    }
  }
  return list.slice(-5);
}

function summarizeEntries(entries: ReportEntry[]): ReportTotals {
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let pending = 0;
  let unreconciled = 0;
  let isPartial = false;
  let grossBuySol = 0n;
  let grossBuyKnown = false;
  let grossSellSol = 0n;
  let grossSellKnown = false;
  let netSol = 0n;
  let netSolKnown = false;
  let networkFee = 0n;
  let networkFeeKnown = false;
  let jitoTip = 0n;
  let jitoTipKnown = false;
  let jitoTipHasEstimates = false;
  let rent = 0n;
  let rentKnown = false;
  let rentHasEstimates = false;
  let otherSol = 0n;
  let otherSolKnown = false;
  let padFee = 0n;
  let padFeeKnown = false;

  const accountFill = (side: Side, f: StoredFill, isPriorFailed: boolean) => {
    if (f.reconciliation !== "reconciled") {
      if (!isPriorFailed || f.reconciliation === "pending") isPartial = true;
      return;
    }
    if (!isPriorFailed && !f.failedOnChain) {
      if (side === "buy" && f.grossIn !== null && f.grossIn !== undefined) {
        grossBuySol += BigInt(f.grossIn);
        grossBuyKnown = true;
      }
      if (side === "sell" && f.grossOut !== null && f.grossOut !== undefined) {
        grossSellSol += BigInt(f.grossOut);
        grossSellKnown = true;
      }
    }
    if (f.netSolDelta !== null && f.netSolDelta !== undefined) {
      netSol += BigInt(f.netSolDelta);
      netSolKnown = true;
    } else if (!isPriorFailed) {
      isPartial = true;
    }
    if (f.networkFeeLamports !== null && f.networkFeeLamports !== undefined) {
      networkFee += BigInt(f.networkFeeLamports);
      networkFeeKnown = true;
    } else if (!isPriorFailed) {
      isPartial = true;
    }
    // Nunca sumar propinas de transacciones fallidas en cadena
    if (!isPriorFailed && !f.failedOnChain && f.jitoTipLamports !== null && f.jitoTipLamports !== undefined) {
      jitoTip += BigInt(f.jitoTipLamports);
      jitoTipKnown = true;
      if (f.jitoTipEstimated) jitoTipHasEstimates = true;
    }
    if (!isPriorFailed && !f.failedOnChain) {
      if (f.rentLamports !== null && f.rentLamports !== undefined) {
        rent += BigInt(f.rentLamports);
        rentKnown = true;
        if (f.rentEstimated) rentHasEstimates = true;
      }
      if (f.otherSolLamports !== null && f.otherSolLamports !== undefined && BigInt(f.otherSolLamports) !== 0n) {
        otherSol += BigInt(f.otherSolLamports);
        otherSolKnown = true;
      }
      if (f.padFeeLamports !== null && f.padFeeLamports !== undefined) {
        padFee += BigInt(f.padFeeLamports);
        padFeeKnown = true;
      }
    }
  };

  for (const e of entries) {
    if (e.status === "OK") ok++;
    else if (e.status === "FAILED") failed++;
    else if (e.status === "SKIPPED" || e.status === "CANCELLED") skipped++;
    else pending++;

    if (e.fill.reconciliation === "pending") {
      unreconciled++;
      isPartial = true;
    } else if (e.status === "OK" && e.fill.reconciliation !== "reconciled") {
      isPartial = true;
    }

    accountFill(e.side, e.fill, false);

    // Sumar fees reales de intentos previos fallidos en cadena (sin duplicar ni sumar tips fallidos)
    for (const prior of e.priorAttempts ?? []) {
      if (prior.signature && prior.fill) {
        if (prior.fill.reconciliation === "pending") {
          unreconciled++;
          isPartial = true;
        } else if (prior.fill.reconciliation === "reconciled" && prior.fill.failedOnChain) {
          accountFill(e.side, prior.fill, true);
        }
      }
    }
  }

  return {
    ok,
    failed,
    skipped,
    pending,
    unreconciled,
    isPartial,
    grossBuySolLamports: grossBuySol.toString(),
    grossBuyKnown,
    grossSellSolLamports: grossSellSol.toString(),
    grossSellKnown,
    netSolDeltaLamports: netSol.toString(),
    netSolKnown,
    networkFeeLamports: networkFee.toString(),
    networkFeeKnown,
    jitoTipLamports: jitoTip.toString(),
    jitoTipKnown,
    jitoTipHasEstimates,
    rentLamports: rent.toString(),
    rentKnown,
    rentHasEstimates,
    otherSolLamports: otherSol.toString(),
    otherSolKnown,
    padFeeLamports: padFee.toString(),
    padFeeKnown,
  };
}

export class ExecutionReports {
  private inflight = new Map<string, Promise<void>>();
  /** Backoff por firma para evitar inanición y bucles RPC con firmas ausentes o fills parciales. */
  private sigBackoff = new Map<string, { attempts: number; nextAt: number }>();
  /** Cursores rotativos de paginación justa en recuperación de fondo (trade_order_item y launch_buy). */
  private orderScanOffset = 0;
  private launchScanOffset = 0;
  private timer: NodeJS.Timeout | null = null;
  private bgRunning: Promise<number> | null = null;

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private log: (m: string) => void,
    private clock: () => number = Date.now,
  ) {}

  /** Arranca la recuperación periódica en segundo plano (sin permisos de admin; nunca reenvía nada). */
  start(intervalMs = 15_000, isUnlocked?: () => boolean) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (isUnlocked && !isUnlocked()) return;
      void this.reconcilePendingDb().catch((e) => this.log(`Conciliación periódica: ${(e as Error).message}`));
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private loadBag(key: string): StoredBag | null {
    return parseBag(kvGet(this.db(), key) ?? null);
  }

  private saveBag(key: string, bag: StoredBag) {
    bag.updatedAt = this.clock();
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
    const bag = this.loadBag(k) ?? { v: 1, mint, updatedAt: this.clock(), items: {} };
    const itemKey = String(ord);
    const prev = bag.items[itemKey];
    const nextSignature = patch.signature !== undefined ? patch.signature : prev?.signature ?? null;
    const sameSig = Boolean(prev?.signature && nextSignature && prev.signature === nextSignature);

    // Nunca sobrescribir la cotización original si preserveExistingQuote o si es la misma firma ya registrada
    const keepQuote = (opts.preserveExistingQuote || sameSig) && Boolean(prev?.quote);
    const nextQuote = keepQuote ? prev!.quote : patch.quote !== undefined ? patch.quote : prev?.quote;

    const nextTimings: StoredTimings | null =
      prev?.timings || patch.timings ? { ...(prev?.timings ?? {}), ...(patch.timings ?? {}) } : null;

    // Guarda de estado: nunca degradar una conciliación ya cerrada para la misma firma
    let nextFill = patch.fill !== undefined ? patch.fill : prev?.fill;
    if (
      prev?.fill?.reconciliation === "reconciled" &&
      (sameSig || (!patch.signature && prev.signature)) &&
      nextFill?.reconciliation !== "reconciled"
    ) {
      nextFill = prev.fill;
    }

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
      signature: nextSignature,
      expectedTipLamports: patch.expectedTipLamports !== undefined ? patch.expectedTipLamports : prev?.expectedTipLamports ?? null,
      fill: nextFill ?? null,
      priorAttempts: mergePriorAttempts(prev?.priorAttempts, patch.priorAttempts),
      updatedAt: this.clock(),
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
    const bag = this.loadBag(k) ?? { v: 1, mint, updatedAt: this.clock(), items: {} };
    const prev = bag.items[itemKey];
    const nextSignature = patch.signature !== undefined ? patch.signature : prev?.signature ?? null;
    const sameSig = Boolean(prev?.signature && nextSignature && prev.signature === nextSignature);

    const keepQuote = (opts.preserveExistingQuote || sameSig) && Boolean(prev?.quote);
    const nextQuote = keepQuote ? prev!.quote : patch.quote !== undefined ? patch.quote : prev?.quote;

    const nextTimings: StoredTimings | null =
      prev?.timings || patch.timings ? { ...(prev?.timings ?? {}), ...(patch.timings ?? {}) } : null;

    // Guarda de estado: nunca degradar una conciliación ya cerrada para la misma firma
    let nextFill = patch.fill !== undefined ? patch.fill : prev?.fill;
    if (
      prev?.fill?.reconciliation === "reconciled" &&
      (sameSig || (!patch.signature && prev.signature)) &&
      nextFill?.reconciliation !== "reconciled"
    ) {
      nextFill = prev.fill;
    }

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
      signature: nextSignature,
      expectedTipLamports: patch.expectedTipLamports !== undefined ? patch.expectedTipLamports : prev?.expectedTipLamports ?? null,
      fill: nextFill ?? null,
      priorAttempts: mergePriorAttempts(prev?.priorAttempts, patch.priorAttempts),
      updatedAt: this.clock(),
    };
    this.saveBag(k, bag);
  }

  /** Devuelve el diagnóstico persistido de un item de orden (para `Trading.show` tras reinicio). */
  storedOrderItem(userId: string, orderId: string, ord: number): StoredAttemptMeta | null {
    return this.loadBag(orderKey(userId, orderId))?.items[String(ord)] ?? null;
  }

  /** Devuelve los metadatos persistidos de un elemento de lanzamiento (dev/bundle/snipe). */
  storedLaunchItem(userId: string, launchId: string, itemKey: string): StoredAttemptMeta | null {
    return this.loadBag(launchKey(userId, launchId))?.items[itemKey] ?? null;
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
    const taskKey = `order:${params.orderId}:${params.ord}:${params.signature}`;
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
    priorOnly?: boolean;
  }) {
    const taskKey = `launch:${params.launchId}:${params.itemKey}:${params.signature}`;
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

  private bumpBackoff(sig: string, now: number) {
    const prev = this.sigBackoff.get(sig) ?? { attempts: 0, nextAt: 0 };
    const attempts = Math.min(10, prev.attempts + 1);
    const delay = Math.min(1_800_000, 15_000 * 2 ** (attempts - 1));
    this.sigBackoff.set(sig, { attempts, nextAt: now + delay });
  }

  /**
   * Sincroniza metadatos confirmados en `tx` para el dueño y firma exactos si aún estaban sin indexar,
   * de modo que el P&L y los informes converjan inmediatamente al recuperar una firma (incluso un intento fallido).
   */
  private syncTxTableFromRawTx(userId: string, rawTx: RawTx) {
    if (rawTx.fee === undefined || !rawTx.deltas) return;
    const db = this.db();
    const own = ownAddresses(db, userId);
    let delta = 0n;
    for (const [a, d] of Object.entries(rawTx.deltas)) if (own.has(a)) delta += d;
    const now = this.clock();
    if (rawTx.err) {
      db.prepare(
        "UPDATE tx SET chain_fee = ?, own_delta = ?, block_time = COALESCE(?, block_time), tip_lamports = 0, indexed_at = ? WHERE user_id = ? AND signature = ? AND indexed_at IS NULL",
      ).run(Number(rawTx.fee), Number(delta), rawTx.blockTime, now, userId, rawTx.signature);
    } else {
      const verifiedTip = rawTx.jitoTipLamports !== undefined ? Number(rawTx.jitoTipLamports) : null;
      db.prepare(
        "UPDATE tx SET chain_fee = ?, own_delta = ?, block_time = COALESCE(?, block_time), tip_lamports = COALESCE(?, tip_lamports), indexed_at = ? WHERE user_id = ? AND signature = ? AND status = 'CONFIRMED' AND indexed_at IS NULL",
      ).run(Number(rawTx.fee), Number(delta), rawTx.blockTime, verifiedTip, now, userId, rawTx.signature);
    }
  }

  private buildFillFromTx(
    rawTx: RawTx,
    params: {
      userId?: string;
      mint: string;
      walletAddress: string;
      side: Side;
      quote?: StoredQuote | null;
      expectedTipLamports?: bigint;
      devBuyZero?: boolean;
      decimals?: number;
    },
  ): StoredFill {
    if (params.userId) this.syncTxTableFromRawTx(params.userId, rawTx);
    const chain = this.chain.get();
    if (params.devBuyZero && !rawTx.err) {
      const solDelta = rawTx.deltas ? (rawTx.deltas[params.walletAddress] ?? 0n) : null;
      const networkFee = rawTx.fee ?? null;
      const jitoTip = rawTx.jitoTipLamports ?? 0n;
      const residual = solDelta !== null && networkFee !== null ? -(networkFee + jitoTip) - solDelta : null;
      const plausibleRent = residual !== null && residual >= 0n && residual <= 30_000_000n;
      return {
        reconciliation: solDelta !== null && networkFee !== null ? "reconciled" : "pending",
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
        rentLamports: plausibleRent && residual !== null ? residual.toString() : null,
        rentEstimated: plausibleRent && residual !== null && residual > 0n,
        otherSolLamports: !plausibleRent && residual !== null ? residual.toString() : "0",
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
    const cmp =
      rec.failedOnChain || !rec.reconciled
        ? { expectedLamportsPerToken: null, effectiveLamportsPerToken: null, deviationPct: null, direction: null }
        : computePriceComparison({
            side: params.side,
            quote: params.quote ?? null,
            grossIn: rec.grossIn,
            grossOut: rec.grossOut,
            tokenDecimals: params.decimals ?? DEFAULT_DECIMALS,
          });
    return {
      reconciliation: rec.reconciled ? "reconciled" : "pending",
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
      rentEstimated: rec.rentEstimated,
      otherSolLamports: rec.otherSolLamports !== null ? rec.otherSolLamports.toString() : null,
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

    // Guarda por firma: comprobar que la orden sigue apuntando a ESTA firma antes de escribir
    const db = this.db();
    const row = db
      .prepare("SELECT status, signature FROM trade_order_item WHERE order_id = ? AND ord = ?")
      .get(params.orderId, params.ord) as { status: string; signature: string | null } | undefined;
    if (row?.signature && row.signature !== params.signature) return;

    const existing = this.storedOrderItem(params.userId, params.orderId, params.ord);
    if (existing?.signature && existing.signature !== params.signature) return;

    if (!rawTx) {
      // Nunca degradar una conciliación ya cerrada para la misma firma
      if (existing?.fill?.reconciliation === "reconciled") return;
      this.recordOrderItem(
        params.userId,
        params.orderId,
        params.mint,
        params.ord,
        {
          walletId: params.walletId,
          side: params.side,
          signature: params.signature,
          fill: emptyFill("pending"),
        },
        { preserveExistingQuote: true },
      );
      return;
    }

    const fill = this.buildFillFromTx(rawTx, {
      userId: params.userId,
      mint: params.mint,
      walletAddress: params.walletAddress,
      side: params.side,
      quote: existing?.quote ?? null,
      expectedTipLamports: params.expectedTipLamports ?? (existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : 0n),
    });
    this.recordOrderItem(
      params.userId,
      params.orderId,
      params.mint,
      params.ord,
      {
        walletId: params.walletId,
        side: params.side,
        signature: params.signature,
        fill,
      },
      { preserveExistingQuote: true },
    );

    if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.resultValue !== null && fill.resultValue !== undefined) {
      // owner: order_id validado por pertenencia del usuario; guarda exacta por signature y status='OK'
      db.prepare("UPDATE trade_order_item SET result = ? WHERE order_id = ? AND ord = ? AND signature = ? AND status = 'OK'").run(
        fill.resultValue,
        params.orderId,
        params.ord,
        params.signature,
      );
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
    priorOnly?: boolean;
  }) {
    const chain = this.chain.get();
    const txs = await chain.reader.transactions([params.signature]).catch(() => [] as RawTx[]);
    const rawTx = txs.find((t) => t.signature === params.signature);
    const bag = this.loadBag(launchKey(params.userId, params.launchId));
    const existing = bag?.items[params.itemKey];

    // Conciliación de un intento previo fallido (no toca la firma activa ni `launch_buy`)
    if (params.priorOnly) {
      if (!rawTx || !existing) return;
      const prior = existing.priorAttempts?.find((p) => p.signature === params.signature);
      if (!prior || prior.fill?.reconciliation === "reconciled") return;
      const priorFill = this.buildFillFromTx(rawTx, {
        userId: params.userId,
        mint: params.mint,
        walletAddress: params.walletAddress,
        side: "buy",
        quote: prior.quote ?? null,
        expectedTipLamports: 0n,
      });
      this.recordLaunchItem(
        params.userId,
        params.launchId,
        params.mint,
        params.itemKey,
        {
          role: params.role,
          walletId: params.walletId,
          side: "buy",
          priorAttempts: [{ ...prior, fill: priorFill }],
        },
        { preserveExistingQuote: true },
      );
      return;
    }

    // Guarda por firma: comprobar que la fila actual sigue con ESTA firma
    const db = this.db();
    if (params.ord !== undefined) {
      const row = db
        .prepare("SELECT status, signature FROM launch_buy WHERE launch_id = ? AND ord = ?")
        .get(params.launchId, params.ord) as { status: string; signature: string | null } | undefined;
      if (row?.signature && row.signature !== params.signature) return;
    }
    if (existing?.signature && existing.signature !== params.signature) return;

    if (!rawTx) {
      if (existing?.fill?.reconciliation === "reconciled") return;
      this.recordLaunchItem(
        params.userId,
        params.launchId,
        params.mint,
        params.itemKey,
        {
          role: params.role,
          walletId: params.walletId,
          side: "buy",
          signature: params.signature,
          fill: emptyFill("pending"),
        },
        { preserveExistingQuote: true },
      );
      return;
    }

    const fill = this.buildFillFromTx(rawTx, {
      userId: params.userId,
      mint: params.mint,
      walletAddress: params.walletAddress,
      side: "buy",
      quote: existing?.quote ?? null,
      expectedTipLamports: params.expectedTipLamports ?? (existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : 0n),
      devBuyZero: params.devBuyZero,
    });
    this.recordLaunchItem(
      params.userId,
      params.launchId,
      params.mint,
      params.itemKey,
      {
        role: params.role,
        walletId: params.walletId,
        side: "buy",
        signature: params.signature,
        fill,
      },
      { preserveExistingQuote: true },
    );

    if (params.ord !== undefined && fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.grossOut !== null && fill.grossOut !== undefined) {
      // owner: launch_id validado por pertenencia del usuario; guarda exacta por signature y status='OK'
      db.prepare("UPDATE launch_buy SET tokens = ? WHERE launch_id = ? AND ord = ? AND signature = ? AND status = 'OK'").run(
        fill.grossOut,
        params.launchId,
        params.ord,
        params.signature,
      );
    }
  }

  /**
   * Concilia en lotes acotados de 20 firmas sin inanición:
   * - En modo bajo demanda (`ignoreBackoff: true`), ordena primero las firmas con menos fallos previos
   *   para que los cortes de `maxSignatures` (200) no dejen firmas sin probar entre consultas sucesivas.
   * - En segundo plano (`ignoreBackoff: false`), respeta backoff por firma para no quedar atascado.
   */
  private async fetchBatchTxs(
    signatures: string[],
    opts: { ignoreBackoff?: boolean; maxSignatures?: number; clearBackoffOnFound?: boolean; outAttempted?: Set<string> } = {},
  ): Promise<Map<string, RawTx>> {
    const now = this.clock();
    const maxSigs = opts.maxSignatures ?? (opts.ignoreBackoff ? ON_DEMAND_MAX_SIGS : BG_MAX_SIGS);
    const clearOnFound = opts.clearBackoffOnFound ?? true;
    const unique = [...new Set(signatures.filter(Boolean))];
    const due = opts.ignoreBackoff
      ? [...unique]
          .sort((a, b) => (this.sigBackoff.get(a)?.attempts ?? 0) - (this.sigBackoff.get(b)?.attempts ?? 0))
          .slice(0, maxSigs)
      : unique
          .filter((sig) => {
            const b = this.sigBackoff.get(sig);
            return !b || b.nextAt <= now;
          })
          .slice(0, maxSigs);

    const out = new Map<string, RawTx>();
    const reader = this.chain.get().reader;
    for (let i = 0; i < due.length; i += RPC_CHUNK_SIZE) {
      const chunk = due.slice(i, i + RPC_CHUNK_SIZE);
      for (const sig of chunk) opts.outAttempted?.add(sig);
      const txs = await reader.transactions(chunk).catch(() => [] as RawTx[]);
      const found = new Set<string>();
      for (const tx of txs) {
        out.set(tx.signature, tx);
        found.add(tx.signature);
        if (clearOnFound) this.sigBackoff.delete(tx.signature);
      }
      for (const sig of chunk) {
        if (found.has(sig)) continue;
        this.bumpBackoff(sig, now);
      }
    }
    return out;
  }

  /**
   * Paginación justa con cursor rotativo sobre una consulta SQLite con `LIMIT ? OFFSET ?`:
   * recorre páginas acotadas saltando firmas en backoff, progresando de forma determinista aunque haya
   * más de un lote bloqueado al frente, y devuelve hasta `cap` filas elegibles.
   */
  private selectDuePendingRows<T extends { signature: string }>(
    stmt: { all: (...params: unknown[]) => unknown[] },
    cap: number,
    startOffset: number,
    now: number,
    ignoreBackoff: boolean,
    keyOf: (row: T) => string,
  ): { rows: T[]; nextOffset: number } {
    const pageSize = 100;
    const maxScan = Math.max(500, cap * 10);
    const picked: T[] = [];
    const seen = new Set<string>();
    let offset = startOffset;
    let scanned = 0;
    let wrapped = false;
    let nextOffset = startOffset;

    while (picked.length < cap && scanned < maxScan) {
      const page = stmt.all(pageSize, offset) as T[];
      if (page.length === 0) {
        if (offset === 0 || wrapped) {
          nextOffset = 0;
          break;
        }
        offset = 0;
        wrapped = true;
        nextOffset = 0;
        continue;
      }
      let consumedInPage = 0;
      for (const r of page) {
        consumedInPage++;
        scanned++;
        if (wrapped && offset + consumedInPage > startOffset) {
          nextOffset = 0;
          scanned = maxScan;
          break;
        }
        const k = keyOf(r);
        if (seen.has(k)) continue;
        seen.add(k);
        const b = this.sigBackoff.get(r.signature);
        if (ignoreBackoff || !b || b.nextAt <= now) {
          picked.push(r);
          if (picked.length >= cap) {
            nextOffset = offset + consumedInPage;
            break;
          }
        }
        if (scanned >= maxScan) {
          nextOffset = offset + consumedInPage;
          break;
        }
      }
      if (picked.length >= cap || scanned >= maxScan) break;
      if (page.length < pageSize) {
        if (startOffset > 0 && !wrapped) {
          offset = 0;
          wrapped = true;
          nextOffset = 0;
        } else {
          nextOffset = 0;
          break;
        }
      } else {
        offset += page.length;
        nextOffset = offset;
      }
    }
    return { rows: picked, nextOffset };
  }

  /**
   * Recuperación interna independiente de permisos de admin (para TODOS los usuarios, incluidos normales):
   * busca compras/ventas confirmadas sin `result`/`tokens` conciliados (p. ej. por retraso del RPC o reinicio)
   * usando paginación justa con rotación determinista, y rellena SQLite + `kv` por firma exacta sin reenviar nada.
   */
  reconcilePendingDb(maxItems = 50, opts: { ignoreBackoff?: boolean } = {}): Promise<number> {
    if (this.bgRunning) return this.bgRunning;
    this.bgRunning = this.doReconcilePendingDb(maxItems, opts).finally(() => {
      this.bgRunning = null;
    });
    return this.bgRunning;
  }

  private async doReconcilePendingDb(maxItems: number, opts: { ignoreBackoff?: boolean }): Promise<number> {
    const db = this.db();
    const now = this.clock();
    const ignoreBackoff = opts.ignoreBackoff ?? false;
    type OrderPendingRow = {
      orderId: string;
      userId: string;
      mint: string;
      side: Side;
      ord: number;
      walletId: string;
      signature: string;
      address: string;
      txTip: number | null;
    };
    type LaunchPendingRow = {
      launchId: string;
      userId: string;
      mint: string;
      ord: number;
      role: "bundle" | "snipe";
      walletId: string;
      signature: string;
      address: string;
      txTip: number | null;
    };

    // owner: recuperación interna de conciliación sobre filas confirmadas de todas las cuentas;
    // JOIN wallet con address NOT NULL evita atascos por filas sin dirección; cada fila escribe solo en su user_id.
    const orderStmt = db.prepare(
      `SELECT o.id AS orderId, o.user_id AS userId, o.mint, o.side, i.ord, i.wallet_id AS walletId, i.signature, w.address, t.tip_lamports AS txTip
       FROM trade_order_item i
       JOIN trade_order o ON o.id = i.order_id
       JOIN wallet w ON w.id = i.wallet_id AND w.user_id = o.user_id AND w.address IS NOT NULL
       LEFT JOIN tx t ON t.idempotency_key = 'trade:' || i.order_id || ':' || i.wallet_id AND t.user_id = o.user_id
       WHERE i.status = 'OK' AND i.signature IS NOT NULL AND i.result IS NULL
       ORDER BY o.updated_at DESC, o.id DESC, i.ord ASC
       LIMIT ? OFFSET ?`,
    );
    const launchStmt = db.prepare(
      `SELECT l.id AS launchId, l.user_id AS userId, l.mint, b.ord, b.role, b.wallet_id AS walletId, b.signature, w.address, t.tip_lamports AS txTip
       FROM launch_buy b
       JOIN launch l ON l.id = b.launch_id
       JOIN wallet w ON w.id = b.wallet_id AND w.user_id = l.user_id AND w.address IS NOT NULL
       LEFT JOIN tx t ON t.idempotency_key = 'launch:' || b.launch_id || ':buy:' || b.wallet_id AND t.user_id = l.user_id
       WHERE b.status = 'OK' AND b.signature IS NOT NULL AND b.tokens IS NULL
       ORDER BY l.updated_at DESC, l.id DESC, b.ord ASC
       LIMIT ? OFFSET ?`,
    );

    const orderPick = this.selectDuePendingRows<OrderPendingRow>(
      orderStmt,
      maxItems,
      this.orderScanOffset,
      now,
      ignoreBackoff,
      (r) => `${r.orderId}:${r.ord}`,
    );
    this.orderScanOffset = orderPick.nextOffset;

    const launchPick = this.selectDuePendingRows<LaunchPendingRow>(
      launchStmt,
      maxItems,
      this.launchScanOffset,
      now,
      ignoreBackoff,
      (r) => `${r.launchId}:${r.ord}`,
    );
    this.launchScanOffset = launchPick.nextOffset;

    const orderRows = orderPick.rows;
    const launchRows = launchPick.rows;
    const sigs = [...orderRows.map((r) => r.signature), ...launchRows.map((r) => r.signature)];
    if (!sigs.length) return 0;

    // Lote acotado para cubrir ambas colas (órdenes y lanzamientos) sin que una bloquee a la otra;
    // clearBackoffOnFound: false para gestionar explícitamente el backoff si la tx existe pero el fill sigue parcial.
    const txMap = await this.fetchBatchTxs(sigs, {
      ignoreBackoff,
      maxSignatures: Math.min(ON_DEMAND_MAX_SIGS, Math.max(BG_MAX_SIGS, sigs.length)),
      clearBackoffOnFound: false,
    });
    let resolved = 0;

    for (const r of orderRows) {
      const rawTx = txMap.get(r.signature);
      if (!rawTx) continue;
      const existing = this.storedOrderItem(r.userId, r.orderId, r.ord);
      if (existing?.signature && existing.signature !== r.signature) continue;
      const fill = this.buildFillFromTx(rawTx, {
        userId: r.userId,
        mint: r.mint,
        walletAddress: r.address,
        side: r.side,
        quote: existing?.quote ?? null,
        expectedTipLamports: existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : r.txTip ? BigInt(r.txTip) : 0n,
      });
      this.recordOrderItem(
        r.userId,
        r.orderId,
        r.mint,
        r.ord,
        { walletId: r.walletId, side: r.side, signature: r.signature, fill },
        { preserveExistingQuote: true },
      );
      if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.resultValue !== null && fill.resultValue !== undefined) {
        this.sigBackoff.delete(r.signature);
        // owner: actualiza exclusivamente la fila confirmada con esa firma exacta
        const changed = db
          .prepare("UPDATE trade_order_item SET result = ? WHERE order_id = ? AND ord = ? AND signature = ? AND status = 'OK'")
          .run(fill.resultValue, r.orderId, r.ord, r.signature).changes;
        if (changed) resolved++;
      } else {
        // Fill parcial o sin evidencia completa: respetar backoff exponencial para no pedir RPC cada 15 s indefinidamente
        this.bumpBackoff(r.signature, now);
      }
    }

    for (const r of launchRows) {
      const rawTx = txMap.get(r.signature);
      if (!rawTx) continue;
      const itemKey = `${r.role}:${r.walletId}`;
      const existing = this.storedLaunchItem(r.userId, r.launchId, itemKey);
      if (existing?.signature && existing.signature !== r.signature) continue;
      const fill = this.buildFillFromTx(rawTx, {
        userId: r.userId,
        mint: r.mint,
        walletAddress: r.address,
        side: "buy",
        quote: existing?.quote ?? null,
        expectedTipLamports: existing?.expectedTipLamports ? BigInt(existing.expectedTipLamports) : r.txTip ? BigInt(r.txTip) : 0n,
      });
      this.recordLaunchItem(
        r.userId,
        r.launchId,
        r.mint,
        itemKey,
        { role: r.role, walletId: r.walletId, side: "buy", signature: r.signature, fill },
        { preserveExistingQuote: true },
      );
      if (fill.reconciliation === "reconciled" && !fill.failedOnChain && fill.grossOut !== null && fill.grossOut !== undefined) {
        this.sigBackoff.delete(r.signature);
        // owner: actualiza exclusivamente la compra confirmada con esa firma exacta
        const changed = db
          .prepare("UPDATE launch_buy SET tokens = ? WHERE launch_id = ? AND ord = ? AND signature = ? AND status = 'OK'")
          .run(fill.grossOut, r.launchId, r.ord, r.signature).changes;
        if (changed) resolved++;
      } else {
        // Fill parcial o incompleto: aplicar backoff exponencial
        this.bumpBackoff(r.signature, now);
      }
    }

    return resolved;
  }

  /** Reconcilia las firmas de intentos previos fallidos usando un `txMap` ya cargado. */
  private reconcilePriorList(
    priors: StoredPriorAttempt[] | undefined,
    txMap: Map<string, RawTx>,
    params: { userId: string; mint: string; walletAddress: string | null; side: Side },
  ): { list: StoredPriorAttempt[]; changed: boolean } {
    if (!priors?.length) return { list: [], changed: false };
    let changed = false;
    const list = priors.map((p) => {
      if (!p.signature || !params.walletAddress || p.fill?.reconciliation === "reconciled") return p;
      const rawTx = txMap.get(p.signature);
      if (!rawTx) return p;
      const fill = this.buildFillFromTx(rawTx, {
        userId: params.userId,
        mint: params.mint,
        walletAddress: params.walletAddress,
        side: params.side,
        quote: p.quote ?? null,
        expectedTipLamports: 0n,
      });
      changed = true;
      return { ...p, fill };
    });
    return { list, changed };
  }

  /** Informe completo de una orden del usuario (404 si no es suya). */
  async getOrderReport(
    userId: string,
    orderId: string,
    prefetchedTxs?: Map<string, RawTx>,
    attemptedSigs?: Set<string>,
  ): Promise<OrderExecutionReport> {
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

    // Identificar TODAS las firmas aún sin conciliar (activas y de intentos previos) que no estén en `prefetchedTxs`
    const needFetch: string[] = [];
    for (const r of rows) {
      const stored = bag?.items[String(r.ord)];
      const sigMatches = stored?.signature === r.signature;
      if (r.signature && r.address && !(sigMatches && stored?.fill?.reconciliation === "reconciled")) {
        if (!prefetchedTxs?.has(r.signature) && !attemptedSigs?.has(r.signature)) needFetch.push(r.signature);
      }
      for (const p of stored?.priorAttempts ?? []) {
        if (p.signature && r.address && p.fill?.reconciliation !== "reconciled" && !prefetchedTxs?.has(p.signature) && !attemptedSigs?.has(p.signature)) {
          needFetch.push(p.signature);
        }
      }
    }
    const txMap = new Map<string, RawTx>(prefetchedTxs ?? []);
    if (needFetch.length) {
      const fetched = await this.fetchBatchTxs(needFetch, { ignoreBackoff: true, outAttempted: attemptedSigs });
      for (const [sig, tx] of fetched) txMap.set(sig, tx);
    }

    const entries: ReportEntry[] = [];
    for (const r of rows) {
      const itemKey = String(r.ord);
      const stored = bag?.items[itemKey] ?? null;
      const sigMatches = !r.signature || !stored?.signature || stored.signature === r.signature;
      const priorRes = this.reconcilePriorList(stored?.priorAttempts, txMap, {
        userId,
        mint: o.mint,
        walletAddress: r.address,
        side: o.side,
      });

      let fill: StoredFill;
      if (sigMatches && stored?.fill?.reconciliation === "reconciled") {
        fill = stored.fill;
      } else if (r.signature && r.address) {
        const rawTx = txMap.get(r.signature);
        if (rawTx) {
          fill = this.buildFillFromTx(rawTx, {
            userId,
            mint: o.mint,
            walletAddress: r.address,
            side: o.side,
            quote: sigMatches ? stored?.quote ?? null : null,
            expectedTipLamports:
              sigMatches && stored?.expectedTipLamports ? BigInt(stored.expectedTipLamports) : r.txTip ? BigInt(r.txTip) : 0n,
          });
          this.recordOrderItem(
            userId,
            orderId,
            o.mint,
            r.ord,
            {
              walletId: r.walletId,
              side: o.side,
              signature: r.signature,
              fill,
              ...(priorRes.changed ? { priorAttempts: priorRes.list } : {}),
            },
            { preserveExistingQuote: true },
          );
          if (
            fill.reconciliation === "reconciled" &&
            !fill.failedOnChain &&
            fill.resultValue !== null &&
            fill.resultValue !== undefined &&
            r.status === "OK" &&
            r.result !== fill.resultValue
          ) {
            // owner: orden comprobada arriba por user_id; guarda exacta por signature
            db.prepare("UPDATE trade_order_item SET result = ? WHERE order_id = ? AND ord = ? AND signature = ? AND status = 'OK'").run(
              fill.resultValue,
              orderId,
              r.ord,
              r.signature,
            );
          }
        } else {
          fill = sigMatches && stored?.fill ? stored.fill : emptyFill("pending");
        }
      } else {
        fill = emptyFill(r.status === "PENDING" ? "pending" : "unavailable");
      }

      if (priorRes.changed && (!r.signature || !txMap.has(r.signature))) {
        this.recordOrderItem(
          userId,
          orderId,
          o.mint,
          r.ord,
          { walletId: r.walletId, side: o.side, priorAttempts: priorRes.list },
          { preserveExistingQuote: true },
        );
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
        retries: Math.max(r.retries, stored?.retries ?? 0, priorRes.list.length),
        presigned: stored?.presigned ?? false,
        early: stored?.early ?? false,
        code,
        programCode,
        errorCategory,
        reason,
        quote: sigMatches ? stored?.quote ?? null : null,
        timings: sigMatches ? stored?.timings ?? null : null,
        fill,
        priorAttempts: priorRes.list,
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
  async getLaunchReport(
    userId: string,
    launchId: string,
    prefetchedTxs?: Map<string, RawTx>,
    attemptedSigs?: Set<string>,
  ): Promise<LaunchExecutionReport> {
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

    // Recopilar TODAS las firmas sin conciliar: dev, buys, priorAttempts Y ventas programadas (`s.orderId`)
    const needFetch: string[] = [];
    const wantSig = (sig: string) => !prefetchedTxs?.has(sig) && !attemptedSigs?.has(sig);
    if (l.create_sig && devWallet?.address && !(bag?.items["dev"]?.signature === l.create_sig && bag?.items["dev"]?.fill?.reconciliation === "reconciled")) {
      if (wantSig(l.create_sig)) needFetch.push(l.create_sig);
    }
    for (const p of bag?.items["dev"]?.priorAttempts ?? []) {
      if (p.signature && devWallet?.address && p.fill?.reconciliation !== "reconciled" && wantSig(p.signature)) {
        needFetch.push(p.signature);
      }
    }
    for (const b of buys) {
      const k = `${b.role}:${b.walletId}`;
      const st = bag?.items[k];
      if (b.signature && b.address && !(st?.signature === b.signature && st?.fill?.reconciliation === "reconciled")) {
        if (wantSig(b.signature)) needFetch.push(b.signature);
      }
      for (const p of st?.priorAttempts ?? []) {
        if (p.signature && b.address && p.fill?.reconciliation !== "reconciled" && wantSig(p.signature)) {
          needFetch.push(p.signature);
        }
      }
    }
    for (const s of sells) {
      if (!s.orderId) continue;
      const sellBag = this.loadBag(orderKey(userId, s.orderId));
      const sellItems = db
        .prepare("SELECT ord, signature FROM trade_order_item WHERE order_id = ? AND signature IS NOT NULL")
        .all(s.orderId) as { ord: number; signature: string }[];
      for (const it of sellItems) {
        const st = sellBag?.items[String(it.ord)];
        if (!(st?.signature === it.signature && st?.fill?.reconciliation === "reconciled") && wantSig(it.signature)) {
          needFetch.push(it.signature);
        }
        for (const p of st?.priorAttempts ?? []) {
          if (p.signature && p.fill?.reconciliation !== "reconciled" && wantSig(p.signature)) {
            needFetch.push(p.signature);
          }
        }
      }
    }

    const txMap = new Map<string, RawTx>(prefetchedTxs ?? []);
    const attempted = attemptedSigs ?? new Set<string>();
    if (needFetch.length) {
      const fetched = await this.fetchBatchTxs(needFetch, { ignoreBackoff: true, outAttempted: attempted });
      for (const [sig, tx] of fetched) txMap.set(sig, tx);
    }

    const entries: ReportEntry[] = [];

    // 1) Dev (creación + dev buy)
    const devStored = bag?.items["dev"] ?? null;
    const devSigMatches = !l.create_sig || !devStored?.signature || devStored.signature === l.create_sig;
    const devStatus = l.create_sig ? "OK" : l.status === "FAILED" ? "FAILED" : "PENDING";
    const devPriors = this.reconcilePriorList(devStored?.priorAttempts, txMap, {
      userId,
      mint: l.mint,
      walletAddress: devWallet?.address ?? null,
      side: "buy",
    });

    let devFill: StoredFill;
    if (devSigMatches && devStored?.fill?.reconciliation === "reconciled") {
      devFill = devStored.fill;
    } else if (l.create_sig && devWallet?.address) {
      const rawTx = txMap.get(l.create_sig);
      if (rawTx) {
        devFill = this.buildFillFromTx(rawTx, {
          userId,
          mint: l.mint,
          walletAddress: devWallet.address,
          side: "buy",
          quote: devSigMatches ? devStored?.quote ?? null : null,
          expectedTipLamports:
            devSigMatches && devStored?.expectedTipLamports
              ? BigInt(devStored.expectedTipLamports)
              : createTx?.tip_lamports
                ? BigInt(createTx.tip_lamports)
                : 0n,
          devBuyZero,
        });
        this.recordLaunchItem(
          userId,
          launchId,
          l.mint,
          "dev",
          {
            role: "dev",
            walletId: cfg.devWalletId,
            side: "buy",
            signature: l.create_sig,
            fill: devFill,
            ...(devPriors.changed ? { priorAttempts: devPriors.list } : {}),
          },
          { preserveExistingQuote: true },
        );
      } else {
        devFill = devSigMatches && devStored?.fill ? devStored.fill : emptyFill("pending");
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
      retries: Math.max(devStored?.retries ?? 0, devPriors.list.length),
      presigned: false,
      early: false,
      code: devStored?.code ?? (devStatus === "PENDING" ? "PENDING" : null),
      programCode: devStored?.programCode ?? null,
      errorCategory:
        devStatus === "OK"
          ? null
          : devStored?.errorCategory ?? (devReason ? classifyErrorCategory(devStored?.code, devStored?.programCode, devReason) : null),
      reason: devReason,
      quote: devSigMatches ? devStored?.quote ?? null : null,
      timings: devSigMatches ? devStored?.timings ?? null : null,
      fill: devFill,
      priorAttempts: devPriors.list,
    });

    // 2) Bundle y Snipe buys
    for (const b of buys) {
      const itemKey = `${b.role}:${b.walletId}`;
      const stored = bag?.items[itemKey] ?? null;
      const sigMatches = !b.signature || !stored?.signature || stored.signature === b.signature;
      const priorRes = this.reconcilePriorList(stored?.priorAttempts, txMap, {
        userId,
        mint: l.mint,
        walletAddress: b.address,
        side: "buy",
      });

      let fill: StoredFill;
      if (sigMatches && stored?.fill?.reconciliation === "reconciled") {
        fill = stored.fill;
      } else if (b.signature && b.address) {
        const rawTx = txMap.get(b.signature);
        if (rawTx) {
          fill = this.buildFillFromTx(rawTx, {
            userId,
            mint: l.mint,
            walletAddress: b.address,
            side: "buy",
            quote: sigMatches ? stored?.quote ?? null : null,
            expectedTipLamports:
              sigMatches && stored?.expectedTipLamports ? BigInt(stored.expectedTipLamports) : b.txTip ? BigInt(b.txTip) : 0n,
          });
          this.recordLaunchItem(
            userId,
            launchId,
            l.mint,
            itemKey,
            {
              role: b.role,
              walletId: b.walletId,
              side: "buy",
              signature: b.signature,
              fill,
              ...(priorRes.changed ? { priorAttempts: priorRes.list } : {}),
            },
            { preserveExistingQuote: true },
          );
          if (
            fill.reconciliation === "reconciled" &&
            !fill.failedOnChain &&
            fill.grossOut !== null &&
            fill.grossOut !== undefined &&
            b.status === "OK" &&
            b.tokens !== fill.grossOut
          ) {
            // owner: lanzamiento comprobado arriba por user_id; guarda exacta por signature
            db.prepare("UPDATE launch_buy SET tokens = ? WHERE launch_id = ? AND ord = ? AND signature = ? AND status = 'OK'").run(
              fill.grossOut,
              launchId,
              b.ord,
              b.signature,
            );
          }
        } else {
          fill = sigMatches && stored?.fill ? stored.fill : emptyFill("pending");
        }
      } else {
        fill = emptyFill(b.status === "PENDING" ? "pending" : "unavailable");
      }

      if (priorRes.changed && (!b.signature || !txMap.has(b.signature))) {
        this.recordLaunchItem(
          userId,
          launchId,
          l.mint,
          itemKey,
          { role: b.role, walletId: b.walletId, side: "buy", priorAttempts: priorRes.list },
          { preserveExistingQuote: true },
        );
      }

      // Solo usar tiempos de respaldo de la tabla `tx` si no hay timings medidos y nunca inventar confirmMs si no está confirmada
      const fallbackTimings: StoredTimings | null =
        landedAt && b.sentAt !== null
          ? {
              sentAfterCreateMs: Math.max(0, b.sentAt - landedAt),
              ...(b.status === "OK" && b.txUpdatedAt !== null ? { confirmMs: Math.max(0, b.txUpdatedAt - b.sentAt) } : {}),
            }
          : null;
      const timings = sigMatches && stored?.timings ? { ...(fallbackTimings ?? {}), ...stored.timings } : fallbackTimings;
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
        retries: Math.max(stored?.retries ?? 0, priorRes.list.length),
        presigned: stored?.presigned ?? false,
        early: stored?.early ?? false,
        code,
        programCode,
        errorCategory:
          b.status === "OK"
            ? null
            : stored?.errorCategory ?? (code || programCode || reason ? classifyErrorCategory(code, programCode, reason) : null),
        reason,
        quote: sigMatches ? stored?.quote ?? null : null,
        timings,
        fill,
        priorAttempts: priorRes.list,
      });
    }

    // 3) Ventas programadas del lanzamiento (enlazadas a su orden si ya salieron)
    for (const s of sells) {
      if (s.orderId) {
        try {
          const sellReport = await this.getOrderReport(userId, s.orderId, txMap, attempted);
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
        priorAttempts: [],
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

    // Pre-cargar todas las firmas sin conciliar (lanzamientos, compras, ventas programadas, intentos previos y órdenes) en lotes de 20
    const missingSigs: string[] = [];
    const seenOrderIds = new Set<string>(orderIds);

    for (const lid of launchIds) {
      const bag = this.loadBag(launchKey(userId, lid));
      const l = db.prepare("SELECT create_sig FROM launch WHERE id = ? AND user_id = ?").get(lid, userId) as { create_sig: string | null } | undefined;
      if (l?.create_sig && !(bag?.items["dev"]?.signature === l.create_sig && bag?.items["dev"]?.fill?.reconciliation === "reconciled")) {
        missingSigs.push(l.create_sig);
      }
      for (const p of bag?.items["dev"]?.priorAttempts ?? []) {
        if (p.signature && p.fill?.reconciliation !== "reconciled") missingSigs.push(p.signature);
      }
      const bs = db.prepare("SELECT role, wallet_id, signature FROM launch_buy WHERE launch_id = ? AND signature IS NOT NULL").all(lid) as { role: string; wallet_id: string; signature: string }[];
      for (const b of bs) {
        const st = bag?.items[`${b.role}:${b.wallet_id}`];
        if (!(st?.signature === b.signature && st?.fill?.reconciliation === "reconciled")) missingSigs.push(b.signature);
        for (const p of st?.priorAttempts ?? []) {
          if (p.signature && p.fill?.reconciliation !== "reconciled") missingSigs.push(p.signature);
        }
      }
      // Incluir siempre órdenes de ventas programadas del lanzamiento aunque estén fuera de las 20 últimas órdenes
      const sellOrders = db
        .prepare("SELECT order_id FROM launch_sell WHERE launch_id = ? AND order_id IS NOT NULL")
        .all(lid) as { order_id: string }[];
      for (const so of sellOrders) seenOrderIds.add(so.order_id);
    }

    for (const oid of seenOrderIds) {
      const bag = this.loadBag(orderKey(userId, oid));
      const its = db.prepare("SELECT ord, signature FROM trade_order_item WHERE order_id = ? AND signature IS NOT NULL").all(oid) as { ord: number; signature: string }[];
      for (const it of its) {
        const st = bag?.items[String(it.ord)];
        if (!(st?.signature === it.signature && st?.fill?.reconciliation === "reconciled")) missingSigs.push(it.signature);
        for (const p of st?.priorAttempts ?? []) {
          if (p.signature && p.fill?.reconciliation !== "reconciled") missingSigs.push(p.signature);
        }
      }
    }

    const attempted = new Set<string>();
    const txMap = await this.fetchBatchTxs(missingSigs, { ignoreBackoff: true, outAttempted: attempted });
    const launches: LaunchExecutionReport[] = [];
    for (const lid of launchIds) launches.push(await this.getLaunchReport(userId, lid, txMap, attempted));
    const orders: OrderExecutionReport[] = [];
    for (const oid of orderIds) orders.push(await this.getOrderReport(userId, oid, txMap, attempted));

    return {
      mint,
      generatedAt: this.clock(),
      launches,
      orders,
    };
  }
}
