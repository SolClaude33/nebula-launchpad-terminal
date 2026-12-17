"use client";

// Vista compacta desplegable del informe persistente de ejecución (Live y Lanzamientos).
// Muestra por wallet/orden (dev, bundle, snipes, ventas programadas y órdenes manuales/auto):
// cotización real que salió, límites, resultado ejecutado bruto y neto, precio medio esperado vs efectivo
// con desviación y dirección, firma, tiempos medidos (prep/envío/confirmación), reintentos, motivo y estado.
import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, ClipboardList, Loader2, RefreshCw } from "lucide-react";
import { Address } from "@/components/address";
import { api, ApiError } from "@/lib/api";
import { createAdminReportGuard } from "@/lib/admin-report-guard";
import { fmtSol, fmtTokens, timeAgo } from "@/lib/format";
import { fmtMoney, toTokens, useLive } from "@/lib/live";
import { useSession } from "@/lib/session";

export type ReconciliationState = "reconciled" | "pending" | "unavailable";

export type StoredQuote = {
  amountIn: string;
  expectedOut: string;
  limit: string;
  slippagePct: number;
  venue?: string;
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
  errorCategory?: string | null;
  reason?: string | null;
  fill?: StoredFill | null;
  at: number;
};

export type ReportEntry = {
  key: string;
  role: "dev" | "bundle" | "snipe" | "sell" | "trade";
  walletId: string;
  walletLabel: string;
  walletAddress: string | null;
  side: "buy" | "sell";
  status: string;
  signature: string | null;
  retries: number;
  presigned: boolean;
  early: boolean;
  code: string | null;
  programCode: number | null;
  errorCategory: string | null;
  reason: string | null;
  quote: StoredQuote | null;
  timings: StoredTimings | null;
  fill: StoredFill;
  priorAttempts?: StoredPriorAttempt[];
};

export type ReportTotals = {
  ok: number;
  failed: number;
  skipped: number;
  pending: number;
  unreconciled: number;
  isPartial?: boolean;
  grossBuySolLamports: string;
  grossBuyKnown?: boolean;
  grossSellSolLamports: string;
  grossSellKnown?: boolean;
  netSolDeltaLamports: string;
  netSolKnown?: boolean;
  networkFeeLamports: string;
  networkFeeKnown?: boolean;
  jitoTipLamports: string;
  jitoTipKnown?: boolean;
  jitoTipHasEstimates: boolean;
  rentLamports: string;
  rentKnown: boolean;
  rentHasEstimates?: boolean;
  otherSolLamports?: string;
  otherSolKnown?: boolean;
  padFeeLamports: string;
  padFeeKnown?: boolean;
};

export type OrderExecutionReport = {
  id: string;
  mint: string;
  side: "buy" | "sell";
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

export type MintExecutionReport = {
  mint: string;
  generatedAt: number;
  launches: LaunchExecutionReport[];
  orders: OrderExecutionReport[];
};

const ROLE_LABEL: Record<ReportEntry["role"], string> = {
  dev: "Dev",
  bundle: "Bundle",
  snipe: "Snipe",
  sell: "Venta prog.",
  trade: "Orden",
};

const SOURCE_LABEL: Record<string, string> = {
  ticket: "Ticket",
  instant: "Instant",
  auto: "Automatización",
  launch: "Venta prog.",
};

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  OK: { label: "OK", cls: "border-buy/30 text-buy" },
  DONE: { label: "Completado", cls: "border-buy/30 text-buy" },
  COMPLETED: { label: "Completada", cls: "border-buy/30 text-buy" },
  PARTIAL: { label: "Parcial", cls: "border-warn/30 text-warn" },
  PENDING: { label: "Pendiente", cls: "border-warn/30 text-warn" },
  PAUSED: { label: "En pausa", cls: "border-warn/30 text-warn" },
  RUNNING: { label: "En curso", cls: "border-accent-b/30 text-accent-b" },
  FAILED: { label: "Fallida", cls: "border-sell/30 text-sell" },
  SKIPPED: { label: "Omitida", cls: "border-line text-muted" },
  CANCELLED: { label: "Cancelada", cls: "border-line text-muted" },
};

const ERROR_CATEGORY_LABEL: Record<string, string> = {
  slippage_6002: "Slippage 6002 (compra)",
  slippage_6003: "Slippage 6003 (venta)",
  migrating: "Migración a PumpSwap",
  insufficient_funds: "Saldo insuficiente",
  blockhash_expired: "Blockhash caducado",
  rpc_error: "Error RPC",
  rent: "Rent mínimo",
  simulation: "Simulación fallida",
  pending: "Pendiente de confirmación",
  other: "Incidencia",
};

function fmtSignedSol(lamportsStr: string | null | undefined, digits = 5): string {
  if (!lamportsStr) return "N/D";
  const v = Number(lamportsStr) / 1e9;
  if (!Number.isFinite(v)) return "N/D";
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  return `${sign}${fmtSol(Math.abs(v), digits)}`;
}

function fmtUnsignedSol(lamportsStr: string | null | undefined, digits = 5): string {
  if (!lamportsStr) return "N/D";
  const v = Number(lamportsStr) / 1e9;
  if (!Number.isFinite(v)) return "N/D";
  return fmtSol(v, digits);
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "N/D";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: 2 })} s`;
}

function fmtAvgLamports(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "N/D";
  const maxFrac = v >= 100 ? 2 : v >= 1 ? 3 : 5;
  return `${v.toLocaleString("es-ES", { maximumFractionDigits: maxFrac })} lam/tok`;
}

function fmtDeviation(pct: number | null | undefined, dir: StoredFill["priceDirection"]): { text: string; cls: string } | null {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return null;
  const clean = Math.abs(pct) < 0.005 ? 0 : pct;
  const sign = clean > 0 ? "+" : "";
  const dirLabel = dir === "favorable" ? "favorable" : dir === "adverse" ? "adversa" : "neutra";
  const cls = dir === "favorable" ? "text-buy" : dir === "adverse" ? "text-sell" : "text-muted";
  return {
    text: `${sign}${clean.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} % (${dirLabel})`,
    cls,
  };
}

function ReconciliationBadge({ state, failedOnChain }: { state: ReconciliationState; failedOnChain?: boolean }) {
  if (state === "pending") {
    return <span className="chip h-4 border-warn/35 bg-[var(--warn-soft)] px-1.5 text-[10px] text-warn">Por conciliar</span>;
  }
  if (state === "unavailable") {
    return <span className="text-[10.5px] text-faint">Datos no disponibles</span>;
  }
  if (failedOnChain) {
    return <span className="chip h-4 border-sell/30 px-1.5 text-[10px] text-sell">Fallida en cadena</span>;
  }
  return <span className="text-[10.5px] text-buy">Conciliada</span>;
}

function EntryRow({
  entry,
  decimals,
  solUsd,
}: {
  entry: ReportEntry;
  decimals: number;
  solUsd: number | null;
}) {
  const [open, setOpen] = useState(false);
  const st = STATUS_STYLE[entry.status] ?? { label: entry.status, cls: "border-line text-muted" };
  const dev = fmtDeviation(entry.fill.deviationPct, entry.fill.priceDirection);
  const isBuy = entry.side === "buy";

  const hasPartialGross =
    entry.fill.reconciliation === "pending" && Boolean(entry.fill.grossIn || entry.fill.grossOut);

  const grossText =
    entry.fill.reconciliation === "reconciled"
      ? entry.fill.failedOnChain
        ? "Sin ejecución (fallida)"
        : isBuy
          ? `${fmtUnsignedSol(entry.fill.grossIn, 4)} -> ${entry.fill.grossOut ? fmtTokens(toTokens(entry.fill.grossOut, decimals)) : "N/D"}`
          : `${entry.fill.grossIn ? fmtTokens(toTokens(entry.fill.grossIn, decimals)) : "N/D"} -> ${fmtUnsignedSol(entry.fill.grossOut, 4)}`
      : hasPartialGross
        ? isBuy
          ? `${entry.fill.grossIn ? fmtUnsignedSol(entry.fill.grossIn, 4) : "N/D"} -> ${entry.fill.grossOut ? fmtTokens(toTokens(entry.fill.grossOut, decimals)) : "N/D"} (parc.)`
          : `${entry.fill.grossIn ? fmtTokens(toTokens(entry.fill.grossIn, decimals)) : "N/D"} -> ${entry.fill.grossOut ? fmtUnsignedSol(entry.fill.grossOut, 4) : "N/D"} (parc.)`
        : entry.fill.reconciliation === "pending"
          ? "Por conciliar"
          : "Datos no disponibles";

  const netText =
    entry.fill.netSolDelta
      ? `${fmtSignedSol(entry.fill.netSolDelta, 5)}${entry.fill.reconciliation === "pending" ? " (parc.)" : ""}`
      : entry.fill.reconciliation === "pending"
        ? "Por conciliar"
        : "N/D";

  const timingShort = entry.timings
    ? [
        entry.timings.prepareMs !== null && entry.timings.prepareMs !== undefined ? `prep ${fmtMs(entry.timings.prepareMs)}` : null,
        entry.timings.sendMs !== null && entry.timings.sendMs !== undefined ? `envío ${fmtMs(entry.timings.sendMs)}` : null,
        entry.timings.sentAfterCreateMs !== null && entry.timings.sentAfterCreateMs !== undefined ? `T+${fmtMs(entry.timings.sentAfterCreateMs)}` : null,
        entry.timings.confirmMs !== null && entry.timings.confirmMs !== undefined ? `conf ${fmtMs(entry.timings.confirmMs)}` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "N/D"
    : "N/D";

  return (
    <>
      <tr className="border-t border-line/60 hover:bg-surface-2/40">
        <td className="px-2 py-1.5 whitespace-nowrap">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-1 text-left text-[12px] font-medium text-fg hover:text-pick"
          >
            {open ? <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />}
            <span className="truncate max-w-[115px]">{entry.walletLabel}</span>
            <span className="chip h-4 px-1 text-[10px] text-muted">{ROLE_LABEL[entry.role]}</span>
            {entry.presigned && <span className="chip h-4 border-accent-b/30 px-1 text-[10px] text-accent-b">Prep.</span>}
            {entry.early && <span className="chip h-4 border-accent-b/30 px-1 text-[10px] text-accent-b">Antic.</span>}
          </button>
        </td>
        <td className="px-2 py-1.5 whitespace-nowrap">
          <div className="flex items-center gap-1.5">
            <span className={`chip h-4 px-1.5 text-[10px] ${st.cls}`}>{st.label}</span>
            {entry.retries > 0 && <span className="num text-[10.5px] text-warn">+{entry.retries} reint.</span>}
          </div>
        </td>
        <td className="num px-2 py-1.5 text-[11.5px] whitespace-nowrap">{grossText}</td>
        <td className="num px-2 py-1.5 text-[11.5px] whitespace-nowrap">{netText}</td>
        <td className="num px-2 py-1.5 text-[11.5px] whitespace-nowrap">
          {dev ? <span className={dev.cls}>{dev.text}</span> : <ReconciliationBadge state={entry.fill.reconciliation} failedOnChain={entry.fill.failedOnChain} />}
        </td>
        <td className="num px-2 py-1.5 text-[11px] text-muted whitespace-nowrap">{timingShort}</td>
        <td className="px-2 py-1.5 whitespace-nowrap">
          {entry.signature ? <Address value={entry.signature} kind="tx" /> : <span className="text-[11px] text-faint">Sin firma</span>}
        </td>
      </tr>
      {open && (
        <tr className="border-t border-line/40 bg-surface-2/30">
          <td colSpan={7} className="px-3 py-2 text-[11.5px]">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-[var(--radius-xs)] border border-line/70 bg-surface-1/70 p-2">
                <p className="telemetry text-[10px]">Cotización previa (intento enviado)</p>
                {entry.quote ? (
                  <dl className="num mt-1 space-y-0.5 text-[11px]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted">Entrada:</dt>
                      <dd>{isBuy ? fmtUnsignedSol(entry.quote.amountIn, 5) : fmtTokens(toTokens(entry.quote.amountIn, decimals))}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted">Salida esperada:</dt>
                      <dd>{isBuy ? fmtTokens(toTokens(entry.quote.expectedOut, decimals)) : fmtUnsignedSol(entry.quote.expectedOut, 5)}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted">{isBuy ? "Máximo autorizado:" : "Mínimo aceptado:"}</dt>
                      <dd>{fmtUnsignedSol(entry.quote.limit, 5)}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted">Slippage / venue:</dt>
                      <dd>
                        {entry.quote.slippagePct.toLocaleString("es-ES", { maximumFractionDigits: 1 })} % · {entry.quote.venue === "pumpswap" ? "PumpSwap" : entry.quote.venue === "curve" ? "Curva" : "N/D"}
                      </dd>
                    </div>
                    {entry.quote.projectedMarketCapLamports && (
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">MC proyectado al cotizar:</dt>
                        <dd>{fmtMoney(entry.quote.projectedMarketCapLamports, solUsd)}</dd>
                      </div>
                    )}
                  </dl>
                ) : (
                  <p className="mt-1 text-[11px] text-faint">Datos no disponibles para este intento.</p>
                )}
              </div>

              <div className="rounded-[var(--radius-xs)] border border-line/70 bg-surface-1/70 p-2">
                <p className="telemetry text-[10px]">Ejecución y costes por firma</p>
                {entry.fill.reconciliation === "reconciled" ||
                entry.fill.grossIn ||
                entry.fill.grossOut ||
                entry.fill.netSolDelta ||
                entry.fill.networkFeeLamports ? (
                  <>
                    {entry.fill.reconciliation === "pending" && (
                      <p className="mt-1 text-[10.5px] text-warn">
                        Evidencia parcial (por conciliar): se muestran solo los campos comprobados.
                      </p>
                    )}
                    <dl className="num mt-1 space-y-0.5 text-[11px]">
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Precio esperado:</dt>
                        <dd>{fmtAvgLamports(entry.fill.expectedLamportsPerToken)}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Precio efectivo:</dt>
                        <dd>{fmtAvgLamports(entry.fill.effectiveLamportsPerToken)}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Desviación:</dt>
                        <dd className={dev?.cls ?? "text-muted"}>{dev ? dev.text : "N/D"}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Fee de red (con prioridad):</dt>
                        <dd>{fmtUnsignedSol(entry.fill.networkFeeLamports, 6)}</dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Propina Jito:</dt>
                        <dd>
                          {entry.fill.failedOnChain
                            ? "0 SOL (tx fallida)"
                            : `${fmtUnsignedSol(entry.fill.jitoTipLamports, 6)}${entry.fill.jitoTipEstimated ? " (est.)" : ""}`}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-2">
                        <dt className="text-muted">Fee pad / rent:</dt>
                        <dd>
                          {fmtUnsignedSol(entry.fill.padFeeLamports, 6)} ·{" "}
                          {entry.fill.rentLamports !== null && entry.fill.rentLamports !== undefined
                            ? `${fmtSignedSol(entry.fill.rentLamports, 6)}${entry.fill.rentEstimated ? " (est.)" : ""}`
                            : "N/D"}
                        </dd>
                      </div>
                      {entry.fill.otherSolLamports && BigInt(entry.fill.otherSolLamports) !== 0n && (
                        <div className="flex justify-between gap-2">
                          <dt className="text-muted">Otros mov. SOL:</dt>
                          <dd>{fmtSignedSol(entry.fill.otherSolLamports, 6)}</dd>
                        </div>
                      )}
                    </dl>
                  </>
                ) : (
                  <p className="mt-1 text-[11px] text-warn">
                    {entry.fill.reconciliation === "pending"
                      ? "Por conciliar: todavía falta evidencia confirmada de esta firma. Pulsa Actualizar tras unos segundos; no se inventan valores ni se reenvía nada."
                      : "Datos de ejecución no disponibles."}
                  </p>
                )}
              </div>

              <div className="rounded-[var(--radius-xs)] border border-line/70 bg-surface-1/70 p-2">
                <p className="telemetry text-[10px]">Tiempos, reintentos y motivo</p>
                <dl className="num mt-1 space-y-0.5 text-[11px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Preparación:</dt>
                    <dd>{fmtMs(entry.timings?.prepareMs)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Emisión:</dt>
                    <dd>{fmtMs(entry.timings?.sendMs)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Salida tras creación:</dt>
                    <dd>{fmtMs(entry.timings?.sentAfterCreateMs)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Confirmación observada:</dt>
                    <dd>{fmtMs(entry.timings?.confirmMs)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted">Reintentos:</dt>
                    <dd>{entry.retries}</dd>
                  </div>
                  {entry.errorCategory && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted">Clasificación:</dt>
                      <dd className="text-sell">
                        {ERROR_CATEGORY_LABEL[entry.errorCategory] ?? entry.errorCategory}
                        {entry.programCode ? ` (#${entry.programCode})` : ""}
                      </dd>
                    </div>
                  )}
                </dl>
                {entry.reason && <p className="mt-1.5 break-words text-[11px] text-sell">{entry.reason}</p>}
              </div>
            </div>
            {entry.priorAttempts && entry.priorAttempts.length > 0 && (
              <div className="mt-2 rounded-[var(--radius-xs)] border border-line/70 bg-surface-1/70 p-2">
                <p className="telemetry text-[10px]">Intentos previos ({entry.priorAttempts.length})</p>
                <ul className="mt-1 space-y-1 text-[11px]">
                  {entry.priorAttempts.map((pa, idx) => (
                    <li key={`${pa.signature ?? "nosig"}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 border-t border-line/40 pt-1 first:border-t-0 first:pt-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="chip h-4 border-sell/30 px-1 text-[10px] text-sell">
                          Intento {idx + 1}
                        </span>
                        {pa.errorCategory && (
                          <span className="text-sell">
                            {ERROR_CATEGORY_LABEL[pa.errorCategory] ?? pa.errorCategory}
                            {pa.programCode ? ` (#${pa.programCode})` : ""}
                          </span>
                        )}
                        {pa.signature ? <Address value={pa.signature} kind="tx" /> : <span className="text-faint">Sin firma</span>}
                      </div>
                      <div className="num flex flex-wrap items-center gap-2 text-muted">
                        <span>
                          Fee red:{" "}
                          <strong className="font-medium text-fg">
                            {pa.fill?.networkFeeLamports ? fmtUnsignedSol(pa.fill.networkFeeLamports, 6) : pa.signature ? "Por conciliar" : "0 SOL"}
                          </strong>
                        </span>
                        <span>Jito: 0 SOL (fallida)</span>
                        {pa.timings?.sendMs !== null && pa.timings?.sendMs !== undefined && (
                          <span>envío {fmtMs(pa.timings.sendMs)}</span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function TotalsStrip({ totals }: { totals: ReportTotals }) {
  const grossBuyKnown = totals.grossBuyKnown ?? true;
  const grossSellKnown = totals.grossSellKnown ?? BigInt(totals.grossSellSolLamports || "0") > 0n;
  const netSolKnown = totals.netSolKnown ?? true;
  const networkFeeKnown = totals.networkFeeKnown ?? true;
  const jitoTipKnown = totals.jitoTipKnown ?? true;
  const otherSolNonZero = Boolean(totals.otherSolKnown && totals.otherSolLamports && BigInt(totals.otherSolLamports) !== 0n);

  return (
    <div className="num flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line/60 bg-surface-2/30 px-2.5 py-1.5 text-[11px]">
      <span>
        <span className="text-buy">{totals.ok} OK</span>
        {totals.failed > 0 && <span className="text-sell"> · {totals.failed} fall.</span>}
        {totals.skipped > 0 && <span className="text-muted"> · {totals.skipped} omit.</span>}
        {totals.pending > 0 && <span className="text-warn"> · {totals.pending} pend.</span>}
        {totals.unreconciled > 0 && <span className="text-warn"> · {totals.unreconciled} por conciliar</span>}
      </span>
      {totals.isPartial && (
        <span className="chip h-4 border-warn/35 bg-[var(--warn-soft)] px-1.5 text-[10px] text-warn">Totales parciales</span>
      )}
      {grossBuyKnown && (
        <span className="text-muted">
          Bruto compra: <strong className="font-medium text-fg">{fmtUnsignedSol(totals.grossBuySolLamports, 4)}</strong>
        </span>
      )}
      {grossSellKnown && (
        <span className="text-muted">
          Bruto venta: <strong className="font-medium text-fg">{fmtUnsignedSol(totals.grossSellSolLamports, 4)}</strong>
        </span>
      )}
      <span className="text-muted">
        Neto SOL: <strong className="font-medium text-fg">{netSolKnown ? fmtSignedSol(totals.netSolDeltaLamports, 5) : "N/D"}</strong>
      </span>
      <span className="text-muted">
        Fee red: <strong className="font-medium text-fg">{networkFeeKnown ? fmtUnsignedSol(totals.networkFeeLamports, 6) : "N/D"}</strong>
      </span>
      <span className="text-muted">
        Jito:{" "}
        <strong className="font-medium text-fg">
          {jitoTipKnown ? `${fmtUnsignedSol(totals.jitoTipLamports, 6)}${totals.jitoTipHasEstimates ? " (est.)" : ""}` : "N/D"}
        </strong>
      </span>
      <span className="text-muted">
        Rent:{" "}
        <strong className="font-medium text-fg">
          {totals.rentKnown ? `${fmtSignedSol(totals.rentLamports, 5)}${totals.rentHasEstimates ? " (est.)" : ""}` : "N/D"}
        </strong>
      </span>
      {otherSolNonZero && (
        <span className="text-muted">
          Otros mov.: <strong className="font-medium text-fg">{fmtSignedSol(totals.otherSolLamports, 5)}</strong>
        </span>
      )}
    </div>
  );
}

function ReportTable({ entries, decimals, solUsd }: { entries: ReportEntry[]; decimals: number; solUsd: number | null }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-[11.5px]" aria-label="Detalle de ejecución por wallet">
        <thead>
          <tr className="text-faint">
            <th className="telemetry px-2 py-1.5 font-normal">Wallet / rol</th>
            <th className="telemetry px-2 py-1.5 font-normal">Estado</th>
            <th className="telemetry px-2 py-1.5 font-normal">Ejecutado (bruto)</th>
            <th className="telemetry px-2 py-1.5 font-normal">Neto wallet</th>
            <th className="telemetry px-2 py-1.5 font-normal">Desv. precio / concil.</th>
            <th className="telemetry px-2 py-1.5 font-normal">Tiempos</th>
            <th className="telemetry px-2 py-1.5 font-normal">Firma</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <EntryRow key={entry.key} entry={entry} decimals={decimals} solUsd={solUsd} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CollapsibleReportSection({
  title,
  subtitle,
  status,
  historyIncomplete,
  totals,
  entries,
  decimals,
  solUsd,
  defaultOpen,
}: {
  title: string;
  subtitle: string;
  status: string;
  historyIncomplete: boolean;
  totals: ReportTotals;
  entries: ReportEntry[];
  decimals: number;
  solUsd: number | null;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const st = STATUS_STYLE[status] ?? { label: status, cls: "border-line text-muted" };

  return (
    <div className="rounded-[var(--radius-sm)] border border-line bg-surface-1/80">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-surface-2/40"
      >
        <div className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />}
          <span className="truncate text-[12.5px] font-medium text-fg">{title}</span>
          <span className={`chip h-4 px-1.5 text-[10px] ${st.cls}`}>{st.label}</span>
          {totals.unreconciled > 0 && <span className="chip h-4 border-warn/35 px-1.5 text-[10px] text-warn">{totals.unreconciled} por conciliar</span>}
        </div>
        <span className="num shrink-0 text-[11px] text-faint">{subtitle}</span>
      </button>
      {open && (
        <div className="border-t border-line/70">
          {historyIncomplete && (
            <p className="border-b border-line/60 bg-[var(--warn-soft)] px-2.5 py-1.5 text-[11px] text-warn">
              Historial anterior incompleto: la cotización previa o los tiempos no se registraron en esta operación (datos no disponibles).
            </p>
          )}
          <TotalsStrip totals={totals} />
          <ReportTable entries={entries} decimals={decimals} solUsd={solUsd} />
        </div>
      )}
    </div>
  );
}

/** Hook compartido para carga y refresco seguro del informe admin (aborta y descarta respuestas obsoletas). */
function useAdminReportFetch<T>(url: string | null, userId: string | null, contextKey: string, fallbackError: string) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(url));
  const [error, setError] = useState<string | null>(null);
  const [guard] = useState(() => createAdminReportGuard());

  const currentAdminUserId = () => {
    const u = useSession.getState().status?.user;
    return u && u.role === "admin" ? u.id : null;
  };

  const load = useCallback(
    async (showSpinner = true) => {
      if (!url || !userId) {
        guard.abort();
        setData(null);
        setError(null);
        setLoading(false);
        return;
      }
      const token = guard.begin(contextKey);
      if (showSpinner) setLoading(true);
      try {
        const r = await api<T>(url, { signal: token.signal });
        if (!guard.isCurrent(token, currentAdminUserId(), userId)) return;
        setData(r);
        setError(null);
      } catch (e) {
        if (!guard.isCurrent(token, currentAdminUserId(), userId)) return;
        const err = e as ApiError;
        if (err.status === 401 || err.status === 403) setData(null);
        setError(err.message || fallbackError);
      } finally {
        if (guard.isCurrent(token, currentAdminUserId(), userId)) {
          setLoading(false);
        }
      }
    },
    [guard, url, userId, contextKey, fallbackError],
  );

  useEffect(() => {
    guard.setContext(contextKey);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- limpiar datos de informe al cambiar cuenta, rol o recurso
    setData(null);
    setError(null);
    if (!url || !userId) {
      setLoading(false);
      return;
    }
    void load(true);
    return () => {
      guard.abort();
    };
  }, [guard, url, userId, contextKey, load]);

  return { data, loading, error, load };
}

/** Informe consultable dentro de la pestaña «Informe» del Live Workspace (solo admin). */
export function MintExecutionReportPanel({ mint }: { mint: string }) {
  const isAdmin = useSession((s) => s.status?.user.role === "admin");
  const userId = useSession((s) => s.status?.user.id ?? null);
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const url = isAdmin && userId ? `/live/${encodeURIComponent(mint)}/report` : null;
  const contextKey = `${isAdmin ? "1" : "0"}:${userId ?? ""}:mint:${mint}`;
  const { data, loading, error, load } = useAdminReportFetch<MintExecutionReport>(
    url,
    userId,
    contextKey,
    "No se pudo cargar el informe de ejecución.",
  );

  if (!isAdmin || !userId) return null;

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 p-6 text-[12.5px] text-muted">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Cargando informe de ejecución...
      </div>
    );
  }
  if (error && !data) {
    return (
      <div className="p-4">
        <p className="text-[12.5px] text-sell">{error}</p>
        <button type="button" onClick={() => void load()} className="btn mt-2 h-7 px-2.5 text-[11.5px]">
          <RefreshCw className="size-3" aria-hidden /> Reintentar
        </button>
      </div>
    );
  }
  if (!data || (data.launches.length === 0 && data.orders.length === 0)) {
    return (
      <div className="flex flex-col items-center justify-center gap-1.5 p-8 text-center">
        <ClipboardList className="size-5 text-faint" aria-hidden />
        <p className="text-[12.5px] text-muted">Aún no hay lanzamientos ni órdenes propias registradas en este token.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11.5px] text-muted">
          Auditoría persistente por firma: cotización previa, ejecución bruta/neta, desviación de precio, costes y tiempos.
        </p>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="btn h-6 shrink-0 px-2 text-[11px]"
        >
          {loading ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <RefreshCw className="size-3" aria-hidden />} Actualizar
        </button>
      </div>
      {data.launches.map((l, idx) => (
        <CollapsibleReportSection
          key={l.id}
          title={`Lanzamiento $${l.symbol} (${l.mode})`}
          subtitle={`${l.entries.length} filas · hace ${timeAgo(l.createdAt)}`}
          status={l.status}
          historyIncomplete={l.historyIncomplete}
          totals={l.totals}
          entries={l.entries}
          decimals={decimals}
          solUsd={solUsd}
          defaultOpen={idx === 0}
        />
      ))}
      {data.orders.map((o, idx) => (
        <CollapsibleReportSection
          key={o.id}
          title={`${o.side === "buy" ? "Compra" : "Venta"} · ${SOURCE_LABEL[o.source] ?? o.source} (${o.slippagePct.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %)`}
          subtitle={`${o.entries.length} wallet${o.entries.length === 1 ? "" : "s"} · hace ${timeAgo(o.createdAt)}`}
          status={o.status}
          historyIncomplete={o.historyIncomplete}
          totals={o.totals}
          entries={o.entries}
          decimals={decimals}
          solUsd={solUsd}
          defaultOpen={data.launches.length === 0 && idx === 0}
        />
      ))}
    </div>
  );
}

/** Informe compacto desplegable para una fila de `/launches` (solo admin). */
export function LaunchReportPanel({ launchId }: { launchId: string }) {
  const isAdmin = useSession((s) => s.status?.user.role === "admin");
  const userId = useSession((s) => s.status?.user.id ?? null);
  const url = isAdmin && userId ? `/launches/${encodeURIComponent(launchId)}/report` : null;
  const contextKey = `${isAdmin ? "1" : "0"}:${userId ?? ""}:launch:${launchId}`;
  const { data, loading, error, load } = useAdminReportFetch<LaunchExecutionReport>(
    url,
    userId,
    contextKey,
    "No se pudo cargar el informe del lanzamiento.",
  );

  if (!isAdmin || !userId) return null;

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2 border-t border-line/70 px-4 py-3 text-[12px] text-muted">
        <Loader2 className="size-3.5 animate-spin" aria-hidden /> Cargando informe del lanzamiento...
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="flex items-center justify-between border-t border-line/70 px-4 py-3 text-[12px] text-sell">
        <span>{error ?? "Sin datos de informe."}</span>
        <button type="button" onClick={() => void load()} className="btn h-7 px-2.5 text-[11px]">
          <RefreshCw className="size-3" aria-hidden /> Reintentar
        </button>
      </div>
    );
  }

  return (
    <div className="border-t border-line/70 bg-surface-1/60">
      <div className="flex items-center justify-between gap-2 border-b border-line/60 px-3 py-1.5">
        <span className="telemetry text-[10.5px]">Informe de ejecución por firma · ${data.symbol}</span>
        <button type="button" onClick={() => void load()} disabled={loading} className="btn h-6 px-2 text-[11px]">
          {loading ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <RefreshCw className="size-3" aria-hidden />} Actualizar
        </button>
      </div>
      {data.historyIncomplete && (
        <p className="border-b border-line/60 bg-[var(--warn-soft)] px-3 py-1.5 text-[11px] text-warn">
          Historial anterior incompleto: la cotización previa o los tiempos no están disponibles para este lanzamiento.
        </p>
      )}
      <TotalsStrip totals={data.totals} />
      <ReportTable entries={data.entries} decimals={6} solUsd={null} />
    </div>
  );
}
