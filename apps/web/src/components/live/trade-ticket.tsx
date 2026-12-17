"use client";

import { parsePlainDecimal, SlippagePct, SLIPPAGE_RANGE, solToLamportsExact } from "@nebula/shared";
import { useState } from "react";
import { ArrowDownRight, ArrowUpRight, Info, Loader2, RotateCcw } from "lucide-react";
import { lamToSol, useLive } from "@/lib/live";
import { runOrder, useTradeQuote, type Side } from "@/lib/trade";
import { useChain } from "@/lib/chain";
import { useLiveSlippage } from "@/lib/live-presets";
import { formatDecimalInput } from "@/lib/instant-trade-prefs";
import { exactSolText } from "@/lib/draft-bulk";
import { WalletChecklist, usePickedWallets } from "./wallet-checklist";
import { fmtSol } from "@/lib/format";

export function TradeTicket() {
  const [side, setSide] = useState<Side>("buy");
  const { selected } = usePickedWallets();
  const venue = useLive((s) => s.info?.venue ?? "curve");
  const liveSlip = useLiveSlippage();
  const settingsPending = useChain((s) => s.settingsPending);
  const [amount, setAmount] = useState("0,1");
  const [pct, setPct] = useState(25);
  /** Override manual explícito por lado; `null` significa que sigue las preferencias personales del servidor. */
  const [override, setOverride] = useState<{ buy: string | null; sell: string | null }>({ buy: null, sell: null });
  const [mode, setMode] = useState<"parallel" | "staggered">("parallel");
  const [busy, setBusy] = useState(false);

  const buy = side === "buy";
  const prefSlip = liveSlip ? liveSlip[side] : null;
  const isManualSlip = override[side] !== null;
  const slipText = override[side] ?? (prefSlip !== null ? formatDecimalInput(prefSlip) : "");

  const parsedLamports = buy ? solToLamportsExact(amount) : 0n;
  const lamports = parsedLamports ?? 0n;
  const slip = parsePlainDecimal(slipText, 1);
  const holding = selected.filter((w) => w.tokens > 0n);
  const targets = buy ? selected : holding;

  const syncBlocked = settingsPending || !liveSlip
    ? "Sincronizando preferencias de trading: espera confirmación antes de enviar."
    : null;
  const slipError = !syncBlocked && (!Number.isFinite(slip) || !SlippagePct.safeParse(slip).success) ? SLIPPAGE_RANGE : null;
  const quoteInput =
    !syncBlocked && targets.length && !slipError && (!buy || parsedLamports !== null)
      ? { side, walletIds: targets.map((w) => w.id), ...(buy ? { lamportsEach: lamports.toString() } : { pct }), slippagePct: slip }
      : null;
  const { quote, error: quoteError } = useTradeQuote(quoteInput);
  const max = quote ? BigInt(quote.maxBuyPerWallet) : null;
  const okCount = quote ? quote.items.filter((i) => i.ok).length : targets.length;

  const amountError =
    buy && parsedLamports === null
      ? "Indica un decimal simple mayor que 0 (hasta 9 decimales de SOL)."
      : buy && max !== null && lamports > max
        ? `Supera el máximo por wallet (${fmtSol(lamToSol(max), 4)}).`
        : null;
  const emptySel = targets.length === 0 ? (buy ? "Marca al menos una wallet en la lista." : "Ninguna wallet marcada tiene tokens.") : null;
  const migrating = venue === "migrating" ? "La curva está completa y la migración a PumpSwap aún no ha ocurrido." : null;
  const disabledReason =
    syncBlocked ??
    migrating ??
    emptySel ??
    amountError ??
    slipError ??
    (quote && okCount === 0 ? quote.items[0]?.reason ?? "Ninguna wallet puede operar." : null);

  async function submit() {
    if (disabledReason || syncBlocked) return;
    setBusy(true);
    await runOrder({ side, walletIds: targets.map((w) => w.id), ...(buy ? { lamportsEach: lamports.toString() } : { pct }), slippagePct: slip, mode }, "ticket");
    setBusy(false);
  }

  const c = quote?.costs;
  const skipped = quote?.items.filter((i) => !i.ok) ?? [];

  return (
    <section aria-label="Ticket de compra y venta" className="flex shrink-0 flex-col border-b border-line p-3.5">
      <div className="mb-3 flex items-center justify-between">
        <p className="telemetry">Ticket</p>
        <span className="chip h-5 px-2 text-[10.5px]">{venue === "pumpswap" ? "PumpSwap" : venue === "migrating" ? "migrando" : "bonding curve"}</span>
      </div>

      <div role="radiogroup" aria-label="Lado" className="grid grid-cols-2 gap-1 rounded-[var(--radius-sm)] border border-line bg-[var(--field)] p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button
            key={s}
            role="radio"
            aria-checked={side === s}
            onClick={() => setSide(s)}
            className={`flex h-9 items-center justify-center gap-1.5 rounded-[var(--radius-xs)] text-[13px] font-medium transition-colors ${
              side === s ? (s === "buy" ? "bg-[var(--buy-soft)] text-buy" : "bg-[var(--sell-soft)] text-sell") : "text-muted hover:text-fg"
            }`}
          >
            {s === "buy" ? <ArrowUpRight className="size-4" aria-hidden /> : <ArrowDownRight className="size-4" aria-hidden />}
            {s === "buy" ? "Comprar" : "Vender"}
          </button>
        ))}
      </div>

      <WalletChecklist side={side} />

      {buy ? (
        <>
          <label className="mt-4 mb-1.5 flex justify-between text-[12px] text-muted" htmlFor="ticket-amount">
            SOL por wallet <span className="num text-faint">máx. {max === null ? "N/D" : fmtSol(lamToSol(max), 4)}</span>
          </label>
          <div className="relative">
            <input id="ticket-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!!amountError} aria-describedby="ticket-amount-err" className="field num h-10 pr-14 text-[15px]" />
            <span className="num pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-faint">SOL</span>
          </div>
          <div className="mt-2 grid grid-cols-5 gap-1.5">
            {["0,05", "0,1", "0,25", "0,5"].map((v) => (
              <button key={v} onClick={() => setAmount(v)} className={`btn num h-8 px-0 text-[12px] ${amount === v ? "border-accent/40 text-fg" : ""}`}>
                {v}
              </button>
            ))}
            <button
              onClick={() => max !== null && max > 0n && setAmount(exactSolText(max))}
              disabled={max === null || max <= 0n}
              className="btn h-8 px-0 text-[11.5px]"
              title="Reserva fees, rent de las cuentas nuevas y un margen"
            >
              MAX
            </button>
          </div>
          {amountError && (
            <p id="ticket-amount-err" className="mt-1.5 text-[12px] text-sell">
              {amountError}
            </p>
          )}
        </>
      ) : (
        <>
          <p className="mt-4 mb-1.5 text-[12px] text-muted">Porcentaje de la posición de cada wallet</p>
          <div className="grid grid-cols-4 gap-1.5">
            {[25, 50, 75, 100].map((v) => (
              <button key={v} onClick={() => setPct(v)} aria-pressed={pct === v} className={`btn num h-9 ${pct === v ? "border-sell/40 bg-[var(--sell-soft)] text-sell" : ""}`}>
                {v} %
              </button>
            ))}
          </div>
        </>
      )}

      {!syncBlocked && slip === 100 && <p role="status" className="mt-2 text-xs text-warn">{buy ? "Al 100 % puedes gastar hasta el doble en la compra." : "Al 100 % puedes vender sin mínimo de SOL."}</p>}
      <div className="mt-4 grid grid-cols-2 gap-2">
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-1">
            <label htmlFor="ticket-slip" className="block text-[12px] text-muted">
              Slippage máx.
            </label>
            {isManualSlip && (
              <span className="chip h-4 border-accent/35 px-1.5 text-[9.5px] font-medium text-accent">
                Manual
              </span>
            )}
          </div>
          <div className="relative">
            <input
              id="ticket-slip"
              inputMode="decimal"
              value={slipText}
              placeholder={syncBlocked ? "…" : undefined}
              disabled={!!syncBlocked}
              onChange={(e) => setOverride((s) => ({ ...s, [side]: e.target.value }))}
              aria-invalid={!!slipError}
              className="field num h-9 pr-8 disabled:opacity-55"
            />
            <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-faint">%</span>
          </div>
          {isManualSlip && prefSlip !== null && (
            <button
              type="button"
              onClick={() => setOverride((s) => ({ ...s, [side]: null }))}
              className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-accent hover:underline"
            >
              <RotateCcw className="size-2.5" aria-hidden /> Usar preferencias ({formatDecimalInput(prefSlip)} %)
            </button>
          )}
        </div>
        <div>
          <span className="mb-1.5 block text-[12px] text-muted">Ejecución</span>
          <div role="radiogroup" aria-label="Ejecución" className="grid h-9 grid-cols-2 gap-0.5 rounded-[var(--radius-sm)] border border-line bg-surface-2 p-0.5">
            {(["parallel", "staggered"] as const).map((m) => (
              <button key={m} role="radio" aria-checked={mode === m} onClick={() => setMode(m)} title={m === "staggered" ? "Una wallet tras otra con un retardo fijo" : "Todas a la vez"} className={`rounded-[6px] text-[11.5px] ${mode === m ? "bg-surface-3 text-fg" : "text-muted hover:text-fg"}`}>
                {m === "parallel" ? "Paralelo" : "Escalonado"}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-4 rounded-[var(--radius-sm)] border border-line bg-surface-2/40 p-3 text-[12px]" aria-busy={!quote && !quoteError && !syncBlocked}>
        <dl className="space-y-1.5">
          <Row label={buy ? `Compras (${okCount} × ${fmtSol(lamToSol(lamports), 3)})` : `Recibes aprox. (${okCount} wallets)`} value={c ? fmtSol(lamToSol(c.volume), 4) : "N/D"} strong />
          {quote && okCount > 0 && <Row label={buy ? "Máximo de compra sin gastos" : "Mínimo de venta sin gastos"} value={fmtSol(lamToSol(quote.items.reduce((sum, i) => (i.ok ? sum + BigInt(i.limit) : sum), 0n)), 6)} />}
          <Row label="Fee de red" value={c ? fmtSol(lamToSol(c.network), 6) : "N/D"} />
          <Row label="Priority fee" value={c ? fmtSol(lamToSol(c.priority), 5) : "N/D"} />
          {c && BigInt(c.jito) > 0n && <Row label="Propina Jito" value={fmtSol(lamToSol(c.jito), 6)} hint="Una por transacción, dentro de la misma tx (si falla, no se paga). Sale también por el Block Engine de Jito. Se configura en Ajustes." />}
          {c && BigInt(c.rent) > 0n && <Row label="Rent de cuentas nuevas" value={fmtSol(lamToSol(c.rent), 5)} hint="Cuenta de token y cuentas del programa que crea la primera compra. La de token se recupera al cerrarla vacía." />}
          <Row label={`Fee del pad${quote ? ` (${(quote.padFeeBps / 100).toLocaleString("es-ES")} %)` : ""}`} value={c ? fmtSol(lamToSol(c.padFee), 5) : "N/D"} hint="La informa el adaptador con las fees reales del programa; ya va incluida en el precio." />
        </dl>
        <dl className="mt-2.5 border-t border-line pt-2.5">
          <Row label={buy ? "Total estimado" : "Coste de la operación"} value={c ? fmtSol(lamToSol(c.total), 4) : "N/D"} strong />
        </dl>
        {skipped.length > 0 && <p className="pt-1 text-[11.5px] text-warn">{skipped.length === 1 ? `${skipped[0].label} se omitirá: ${skipped[0].reason}` : `${skipped.length} wallets se omitirán (saldo o tokens insuficientes).`}</p>}
        {quoteError && <p className="pt-1 text-[11.5px] text-sell">{quoteError}</p>}
      </div>

      <button
        onClick={submit}
        disabled={!!disabledReason || busy}
        aria-describedby="ticket-reason"
        className={`mt-4 flex h-11 items-center justify-center gap-2 rounded-[var(--radius-md)] text-[14px] font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
          buy ? "bg-buy text-[#04130a] hover:brightness-110" : "bg-sell text-white hover:brightness-110"
        }`}
      >
        {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : buy ? <ArrowUpRight className="size-4" aria-hidden /> : <ArrowDownRight className="size-4" aria-hidden />}
        {busy ? "Enviando…" : buy ? `Comprar con ${okCount} wallets` : `Vender ${pct} % en ${okCount} wallets`}
      </button>
      <p id="ticket-reason" className="mt-2 min-h-4 text-center text-[11.5px] text-faint">
        {disabledReason ?? `Slippage ${slip.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %${isManualSlip ? " (manual)" : " (preferencias)"}: paso 0,1 %, exacto en curva y PumpSwap.`}
        {!disabledReason && targets.some((w) => w.role === "dev") && <span className="chip ml-1.5 h-5 border-warn/30 px-1.5 text-[10.5px] text-warn">incl. wallet dev</span>}
      </p>
    </section>
  );
}

function Row({ label, value, strong, hint }: { label: string; value: string; strong?: boolean; hint?: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="flex items-center gap-1 text-muted">
        {label}
        {hint && (
          <span title={hint} className="text-faint">
            <Info className="size-3" aria-label={hint} />
          </span>
        )}
      </dt>
      <dd className={`num ${strong ? "text-fg" : "text-muted"}`}>{value}</dd>
    </div>
  );
}
