"use client";

// Panel accionable de errores y estados pendientes de operaciones (Nox v0.8.0, Req 6).
// Especial atención a 6002 (TooMuchSolRequired) y 6003 (TooLittleSolReceived):
// muestra wallet, qué falló, código, estimación, límite, slippage, cotización al ejecutar (solo si documentada)
// y enlace a transacción si existe. «Nueva cotización» es estrictamente manual y de solo lectura: nunca reenvía ni ejecuta.
import { useState } from "react";
import { ArrowRight, Loader2, PauseCircle, RefreshCw, X, XCircle } from "lucide-react";
import { Address } from "@/components/address";
import { api, ApiError } from "@/lib/api";
import { fmtSol, fmtTokens } from "@/lib/format";
import { fmtMoney, lamToSol, toTokens, useLive } from "@/lib/live";
import { useTradeReport, type TradeQuote } from "@/lib/trade";
import { extractCodeFromReason, parseTradeIssue, type ParsedTradeIssue } from "@/lib/trade-errors";

export { extractCodeFromReason, parseTradeIssue, type ParsedTradeIssue };

export function TradeErrorPanel({ onOpenTicket }: { onOpenTicket?: () => void }) {
  const mint = useLive((s) => s.mint);
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const report = useTradeReport((s) => s.report);
  const clear = useTradeReport((s) => s.clear);

  const [freshQuote, setFreshQuote] = useState<TradeQuote | null>(null);
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  if (!report || report.mint !== mint) return null;
  const issues = report.order.items
    .filter((i) => i.status === "FAILED" || i.status === "PENDING")
    .map((i) => parseTradeIssue(i, report.order));

  if (issues.length === 0) return null;

  const failedIds = issues.filter((i) => !i.isPending).map((i) => i.walletId);
  const hasPending = issues.some((i) => i.isPending);
  const buy = report.order.side === "buy";

  // Solo lectura: pide una cotización manual nueva; nunca ejecuta ni reenvía transacciones.
  const requestFreshQuote = async () => {
    if (quoteBusy || failedIds.length === 0) return;
    setQuoteBusy(true);
    setQuoteError(null);
    try {
      const body = {
        mint: report.mint,
        side: report.order.side,
        walletIds: failedIds,
        ...(buy ? { lamportsEach: report.req.lamportsEach } : { pct: report.req.pct }),
        slippagePct: report.req.slippagePct,
      };
      const q = await api<TradeQuote>("/trade/quote", { method: "POST", body });
      setFreshQuote(q);
    } catch (e) {
      setQuoteError((e as ApiError).message);
    } finally {
      setQuoteBusy(false);
    }
  };

  return (
    <section
      aria-label="Incidencias de la última operación"
      className={`shrink-0 border-b border-line p-3 text-[12px] ${hasPending && failedIds.length === 0 ? "bg-[var(--warn-soft)]/50" : "bg-[var(--sell-soft)]/45"}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold">
          {failedIds.length > 0 ? (
            <XCircle className="size-4 shrink-0 text-sell" aria-hidden />
          ) : (
            <PauseCircle className="size-4 shrink-0 text-warn" aria-hidden />
          )}
          <span>
            {failedIds.length > 0
              ? `${buy ? "Compra" : "Venta"} con ${failedIds.length} fallo${failedIds.length === 1 ? "" : "s"}`
              : "Confirmación pendiente"}
          </span>
        </div>
        <button type="button" onClick={clear} aria-label="Cerrar detalle de incidencias" className="btn-ghost -m-1 grid size-6 place-items-center rounded">
          <X className="size-3.5" />
        </button>
      </div>

      <ul className="mt-2 space-y-2">
        {issues.map((it) => (
          <li key={it.walletId} className="rounded-[var(--radius-sm)] border border-line bg-surface-1/90 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-semibold text-fg">{it.label}</span>
              <span className={`chip h-5 px-1.5 text-[10px] ${it.isPending ? "chip-warn" : "chip-sell"}`}>
                {it.codeLabel ?? (it.isPending ? "Pendiente" : "Falló")}
              </span>
            </div>
            <p className="mt-1 leading-snug text-fg">{it.summary}</p>
            {it.detail && <p className="mt-0.5 text-[11px] leading-snug text-muted">{it.detail}</p>}

            <dl className="num mt-2 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-line/70 pt-1.5 text-[11.5px]">
              {it.slippagePct !== null && (
                <div>
                  <dt className="text-[10.5px] text-faint">Slippage</dt>
                  <dd className="text-fg">{it.slippagePct.toLocaleString("es-ES")} %</dd>
                </div>
              )}
              {it.expectedOut && (
                <div>
                  <dt className="text-[10.5px] text-faint">Estimación</dt>
                  <dd className="text-fg">
                    {buy ? `${fmtTokens(toTokens(it.expectedOut, decimals))} tokens` : fmtSol(lamToSol(it.expectedOut), 4)}
                  </dd>
                </div>
              )}
              {it.limit && (
                <div>
                  <dt className="text-[10.5px] text-faint">{buy ? "Límite máximo" : "Límite mínimo"}</dt>
                  <dd className="text-fg">{fmtSol(lamToSol(it.limit), 4)}</dd>
                </div>
              )}
              {it.marketCapLamports && (
                <div>
                  <dt className="text-[10.5px] text-faint">Cotización al ejecutar</dt>
                  <dd className="text-fg">
                    {fmtMoney(it.marketCapLamports, solUsd)}
                    {it.venue ? ` · ${it.venue === "pumpswap" ? "PumpSwap" : "curva"}` : ""}
                  </dd>
                </div>
              )}
            </dl>

            {it.signature && (
              <div className="mt-1.5 flex items-center justify-between border-t border-line/70 pt-1.5 text-[11px]">
                <span className="text-faint">Transacción</span>
                <Address value={it.signature} kind="tx" head={5} tail={4} className="text-accent" />
              </div>
            )}
          </li>
        ))}
      </ul>

      {failedIds.length > 0 && (
        <div className="mt-2.5 space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={requestFreshQuote} disabled={quoteBusy} className="btn h-8 px-3 text-[12px]">
              {quoteBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <RefreshCw className="size-3.5" aria-hidden />}
              Nueva cotización
            </button>
            {onOpenTicket && (
              <button type="button" onClick={onOpenTicket} className="btn btn-ghost h-8 px-2.5 text-[12px] text-accent">
                Ajustar en Ticket <ArrowRight className="size-3.5" aria-hidden />
              </button>
            )}
          </div>
          <p className="text-[11px] text-faint">Solo consulta nueva cotización manual. No reenvía ni ejecuta órdenes automáticamente.</p>
          {quoteError && <p className="text-[11.5px] text-sell">{quoteError}</p>}
          {freshQuote && (
            <div className="rounded-[var(--radius-sm)] border border-accent/30 bg-surface-1 p-2.5 text-[11.5px]">
              <p className="font-semibold text-fg">Nueva cotización (solo vista previa)</p>
              <ul className="num mt-1 space-y-1 text-muted">
                {freshQuote.items.map((qi) => (
                  <li key={qi.walletId} className="flex items-center justify-between gap-2">
                    <span className="truncate text-fg">{qi.label}</span>
                    {qi.ok ? (
                      <span>
                        {buy ? `${fmtTokens(toTokens(qi.expectedOut, decimals))} tok` : fmtSol(lamToSol(qi.expectedOut), 4)} · lím. {fmtSol(lamToSol(qi.limit), 4)}
                      </span>
                    ) : (
                      <span className="text-warn">{qi.reason ?? "No disponible"}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
