"use client";

// Feed compacto de trades de la columna derecha del Live: una línea por trade, teñida de verde (compra) o rojo
// (venta), con filtros Todos · Míos · Dev · Externos. «Dev» son los del creador del token. La tabla completa
// (tokens, firma) sigue en la pestaña «Todos los trades».
import { useEffect, useMemo, useState } from "react";
import { fmtMoney, lamToSol, useLive, type Trade } from "@/lib/live";
import { shortAddr, timeAgo } from "@/lib/format";

type Filter = "all" | "own" | "dev" | "ext";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "Todos" },
  { id: "own", label: "Míos" },
  { id: "dev", label: "Dev" },
  { id: "ext", label: "Externos" },
];
const sol = (lamports: number | string, digits = 3) => lamToSol(lamports).toLocaleString("es-ES", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const COLS = "grid-cols-[72px_58px_minmax(0,1fr)_40px]";

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export function TradeFeed() {
  const trades = useLive((s) => s.trades);
  const creator = useLive((s) => s.info?.creator ?? "");
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const feed = useLive((s) => s.feed);
  const [filter, setFilter] = useState<Filter>("all");
  const now = useNow();
  // Solo animan las filas que llegan después de abrir el feed
  const [mountedAt] = useState(() => Date.now());

  const match = useMemo(() => {
    const is: Record<Filter, (t: Trade) => boolean> = { all: () => true, own: (t) => !!t.own, dev: (t) => t.user === creator, ext: (t) => !t.own && t.user !== creator };
    return is[filter];
  }, [filter, creator]);
  const list = useMemo(() => trades.filter(match).slice(-120).reverse(), [trades, match]);
  const sums = useMemo(() => {
    let buys = 0;
    let sells = 0;
    let buySol = 0;
    let sellSol = 0;
    for (const t of trades) {
      if (!match(t)) continue;
      if (t.side === "buy") {
        buys++;
        buySol += Number(t.lamports);
      } else {
        sells++;
        sellSol += Number(t.lamports);
      }
    }
    return { buys, sells, buySol, sellSol };
  }, [trades, match]);
  const total = sums.buySol + sums.sellSol;

  return (
    <section aria-label="Trades en vivo" className="flex min-h-[120px] flex-1 flex-col">
      <div className="px-3 pt-2">
        <p className="num flex items-baseline justify-between text-[11.5px]">
          <span className="text-buy">
            Compras {sums.buys} / {sol(sums.buySol, 2)}
          </span>
          <span className="text-sell">
            {sol(sums.sellSol, 2)} / {sums.sells} Ventas
          </span>
        </p>
        <div aria-hidden className="mt-1 flex h-[3px] overflow-hidden rounded-full bg-surface-2">
          {total > 0 && (
            <>
              <span className="h-full bg-buy transition-[width] duration-300" style={{ width: `${(sums.buySol / total) * 100}%` }} />
              <span className="h-full flex-1 bg-sell" />
            </>
          )}
        </div>
      </div>
      <div className="flex items-center border-b border-line px-2 py-1">
        <div role="radiogroup" aria-label="Filtro de trades" className="flex">
          {FILTERS.map((f) => (
            <button key={f.id} role="radio" aria-checked={filter === f.id} onClick={() => setFilter(f.id)} className="mtab px-2 py-1 text-[11px] aria-checked:bg-primary aria-checked:text-white">
              {f.label}
            </button>
          ))}
        </div>
        <span className="telemetry ml-auto flex items-center gap-1.5 pr-1.5 text-[9.5px] whitespace-nowrap" title={feed?.error ? `Último error del indexer: ${feed.error}` : feed?.ws ? "WebSocket de logs del RPC + sondeo cada 2 s" : "Sondeo de firmas cada 2 s"}>
          <span className={`size-1.5 rounded-full ${feed?.error ? "bg-warn" : "animate-pulse bg-buy"}`} /> {feed?.error ? "reintentando" : "en vivo"}
        </span>
      </div>
      <div aria-hidden className={`telemetry grid ${COLS} gap-2 px-3 py-1 text-[9px]`}>
        <span>SOL</span>
        <span className="text-right">MCap</span>
        <span>Wallet</span>
        <span className="text-right">Hace</span>
      </div>
      <ul className="scroll-thin relative min-h-0 flex-1 overflow-y-auto" tabIndex={0} aria-label="Últimos trades">
        {list.length === 0 && <li className="px-4 py-6 text-center text-[12px] text-muted">{filter === "all" ? "Aquí aparecerán las primeras operaciones." : filter === "own" ? "Tus wallets aún no han operado aquí." : filter === "dev" ? "Aún no hay operaciones de la dev." : "Sin trades de terceros todavía."}</li>}
        {list.map((t) => {
          const buy = t.side === "buy";
          const isDev = t.user === creator;
          return (
            <li
              key={`${t.signature}-${t.seq}`}
              title={`${buy ? "Compra" : "Venta"} · ${t.venue === "pumpswap" ? "PumpSwap" : "curva"} · ${t.signature.slice(0, 8)}…`}
              className={`num grid h-[22px] ${COLS} items-center gap-2 border-b border-surface-1 px-3 text-[11.5px] ${t.ts > mountedAt ? "row-in" : ""} ${buy ? "bg-[color-mix(in_oklab,var(--buy)_5%,transparent)]" : "bg-[color-mix(in_oklab,var(--sell)_5%,transparent)]"} ${t.own ? "shadow-[inset_2px_0_0_var(--accent)]" : ""}`}
            >
              <span className={buy ? "text-buy" : "text-sell"}>
                {buy ? "+" : "−"}
                {sol(t.lamports)}
                <span className="sr-only">{buy ? " SOL, compra" : " SOL, venta"}</span>
              </span>
              <span className="text-right text-muted">{fmtMoney(t.mc, solUsd)}</span>
              <span className="flex min-w-0 items-center gap-1">
                {isDev && <span className="chip chip-warn h-4 shrink-0 px-1 font-sans text-[9px]">dev</span>}
                <span className={`truncate ${t.own ? "font-sans text-fg" : "text-faint"}`}>{t.own ? t.own.label : shortAddr(t.user, 4, 4)}</span>
              </span>
              <span className="text-right text-faint">{timeAgo(t.ts, now).replace(" ", "")}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
