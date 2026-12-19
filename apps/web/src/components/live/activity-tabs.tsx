"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { ArrowDownRight, ArrowUpRight, Star, Zap } from "lucide-react";
import { Address } from "@/components/address";
import { fmtMoney, lamToSol, toTokens, useLive } from "@/lib/live";
import { useSession } from "@/lib/session";
import { WalletsPanel } from "@/components/live/wallets-panel";
import { fmtPct, fmtTokens, timeAgo } from "@/lib/format";

// El informe (solo admin) se descarga al acercarse a su pestaña: el Live abre sin él
const importReport = () => import("@/components/live/execution-report-view");
const MintExecutionReportPanel = dynamic(() => importReport().then((m) => m.MintExecutionReportPanel), { ssr: false, loading: () => <div className="skeleton m-3 h-40" /> });

type Tab = "wallets" | "holders" | "trades" | "report";
type TradeFilter = "all" | "own" | "dev" | "ext";

const roleLabel = (r: string | null) => (r ? r.charAt(0).toUpperCase() + r.slice(1) : "N/D");

/** Pestañas bajo el gráfico: Mis wallets (por defecto) · Holders · Todos los trades. A la derecha, el Instant Trade. */
export function ActivityTabs({ instant, onInstant }: { instant: boolean; onInstant: () => void }) {
  const [tab, setTab] = useState<Tab>("wallets");
  const [filter, setFilter] = useState<TradeFilter>("all");
  const isAdmin = useSession((s) => s.status?.user.role === "admin");
  const mint = useLive((s) => s.mint);
  const holders = useLive((s) => s.holders);
  const walletsCount = useLive((s) => s.position?.items.length ?? 0);
  const tradesCount = useLive((s) => s.stats?.trades);

  const activeTab: Tab = tab === "report" && !isAdmin ? "wallets" : tab;

  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "wallets", label: "Mis wallets", count: walletsCount },
    { id: "holders", label: "Holders", count: holders?.count },
    { id: "trades", label: "Todos los trades", count: tradesCount },
    ...(isAdmin ? [{ id: "report" as const, label: "Informe" }] : []),
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line pr-1.5 pl-1">
        <div role="tablist" aria-label="Actividad del token" className="flex h-full">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              id={`tab-${t.id}`}
              aria-selected={activeTab === t.id}
              aria-controls={`panel-${t.id}`}
              onClick={() => setTab(t.id)}
              onPointerEnter={t.id === "report" ? () => void importReport().catch(() => {}) : undefined}
              className={`relative flex h-full items-center gap-1.5 px-2.5 text-[12.5px] whitespace-nowrap transition-colors ${activeTab === t.id ? "text-fg" : "text-muted hover:text-fg"}`}
            >
              {t.label}
              {t.count !== undefined && <span className="num text-[10.5px] text-faint">{t.count}</span>}
              {activeTab === t.id && <span className="absolute inset-x-2.5 -bottom-px h-[2px] bg-pick" />}
            </button>
          ))}
        </div>
        {activeTab === "trades" && (
          <div role="radiogroup" aria-label="Filtro de trades" className="seg ml-2 h-6 shrink-0">
            {(
              [
                ["all", "Todos"],
                ["own", "Míos"],
                ["dev", "Dev"],
                ["ext", "Externos"],
              ] as [TradeFilter, string][]
            ).map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={filter === id} onClick={() => setFilter(id)} className="h-5 px-2 text-[11px] font-medium">
                {label}
              </button>
            ))}
          </div>
        )}
        <button onClick={onInstant} aria-pressed={instant} title={instant ? "Ocultar el panel flotante" : "Mostrar el panel flotante"} className={`ml-auto flex h-6 items-center gap-1.5 rounded-[var(--radius-xs)] px-2 text-[12px] transition-colors ${instant ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-1 hover:text-fg"}`}>
          <Zap className={`size-3.5 ${instant ? "text-pick" : ""}`} aria-hidden /> Instant<span className="sr-only"> Trade flotante</span>
        </button>
      </div>
      <div role="tabpanel" id={`panel-${activeTab}`} aria-labelledby={`tab-${activeTab}`} tabIndex={0} className="scroll-thin relative min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-b">
        {activeTab === "wallets" && <WalletsPanel />}
        {activeTab === "holders" && <HoldersTable />}
        {activeTab === "trades" && <TradesTable filter={filter} />}
        {activeTab === "report" && isAdmin && mint && <MintExecutionReportPanel mint={mint} />}
      </div>
    </div>
  );
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const th = "telemetry sticky top-0 z-10 bg-surface-1 px-3 py-2 text-left font-normal";
const td = "px-3 py-[5px] whitespace-nowrap";

function TradesTable({ filter }: { filter: TradeFilter }) {
  const trades = useLive((s) => s.trades);
  const creator = useLive((s) => s.token?.devAddress ?? s.info?.creator ?? "");
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const now = useNow();
  // Solo animan las filas que llegan después de abrir la tabla
  const [mountedAt] = useState(() => Date.now());
  const list = useMemo(() => {
    const filtered =
      filter === "all"
        ? trades
        : filter === "own"
          ? trades.filter((t) => !!t.own)
          : filter === "dev"
            ? trades.filter((t) => t.user === creator)
            : trades.filter((t) => !t.own && t.user !== creator);
    return filtered.slice(-80).reverse();
  }, [trades, filter, creator]);

  if (list.length === 0)
    return (
      <p className="p-8 text-center text-[13px] text-muted">
        {filter === "own"
          ? "Aún no hay operaciones de tus wallets en este token. Usa los botones de «Mis wallets», la venta rápida o el ticket."
          : filter === "dev"
            ? "Aún no hay operaciones de la wallet dev."
            : filter === "ext"
              ? "Sin trades externos todavía."
              : "Aún no hay trades indexados de este token."}
      </p>
    );

  return (
    <table className="w-full text-[12.5px]">
      <thead>
        <tr>
          <th className={th}>Hace</th>
          <th className={th}>Lado</th>
          <th className={`${th} text-right`}>SOL</th>
          <th className={`${th} hidden text-right xl:table-cell`}>Tokens</th>
          <th className={`${th} text-right`}>Market cap</th>
          <th className={th}>Wallet</th>
          <th className={`${th} hidden xl:table-cell`}>Tx</th>
        </tr>
      </thead>
      <tbody>
        {list.map((t) => {
          const fresh = t.ts > mountedAt;
          const buy = t.side === "buy";
          return (
            <tr key={`${t.signature}-${t.seq}`} className={`border-t border-line/60 ${fresh ? "row-in" : ""} ${t.own ? "shadow-[inset_2px_0_0_var(--accent)]" : ""} ${buy ? "bg-[color-mix(in_oklab,var(--buy)_6%,transparent)]" : "bg-[color-mix(in_oklab,var(--sell)_6%,transparent)]"}`}>
              <td className={`${td} num text-faint`}>{timeAgo(t.ts, now)}</td>
              <td className={td}>
                <span className={`inline-flex items-center gap-1 font-medium ${buy ? "text-buy" : "text-sell"}`}>
                  {buy ? <ArrowUpRight className="size-3.5" aria-hidden /> : <ArrowDownRight className="size-3.5" aria-hidden />}
                  {buy ? "Compra" : "Venta"}
                  {t.venue === "pumpswap" && <span className="chip ml-1 h-4 px-1 text-[9.5px]">PumpSwap</span>}
                </span>
              </td>
              <td className={`${td} num text-right`}>{lamToSol(t.lamports).toLocaleString("es-ES", { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</td>
              <td className={`${td} num hidden text-right text-muted xl:table-cell`}>{fmtTokens(toTokens(t.tokens, decimals))}</td>
              <td className={`${td} num text-right text-muted`}>{fmtMoney(t.mc, solUsd)}</td>
              <td className={td}>
                {t.own ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="chip h-5 border-accent/30 px-1.5 text-[10.5px] text-accent">propia</span>
                    <span className="text-fg">{t.own.label}</span>
                  </span>
                ) : (
                  <Address value={t.user} />
                )}
              </td>
              <td className={`${td} hidden xl:table-cell`}>
                <Address value={t.signature} kind="tx" head={3} tail={3} className="text-faint" />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function HoldersTable() {
  const holders = useLive((s) => s.holders);
  const info = useLive((s) => s.info);
  const position = useLive((s) => s.position);
  if (!holders || !info) return <div className="skeleton m-3 h-24" aria-busy="true" />;
  const supply = Number(info.supply);
  const ownPct = position ? (Number(position.total.tokens) / supply) * 100 : 0;
  let rank = 0;

  return (
    <>
      <div className="flex items-center gap-3 border-b border-line px-3 py-2 text-[12px] text-muted">
        <Star className="size-3.5 text-pick" aria-hidden />
        Tus wallets suman <span className="num text-fg">{fmtPct(ownPct)}</span> de la supply.
        {!holders.complete && <span className="ml-auto text-faint">El RPC solo da los 20 mayores; las tuyas se leen siempre.</span>}
      </div>
      <table className="w-full text-[12.5px]">
        <thead>
          <tr>
            <th className={th}>#</th>
            <th className={th}>Holder</th>
            <th className={`${th} text-right`}>Tokens</th>
            <th className={`${th} w-[38%]`}>% supply</th>
          </tr>
        </thead>
        <tbody>
          {holders.items.map((h) => {
            if (!h.system) rank++;
            const pct = (Number(h.amount) / supply) * 100;
            const tone = h.system ? "curve" : h.own ? "own" : "ext";
            return (
              <tr key={h.owner} className={`border-t border-line/60 ${h.own ? "bg-[color-mix(in_oklab,var(--accent-a)_6%,transparent)]" : ""}`}>
                <td className={`${td} num text-faint`}>{h.system ? "·" : rank}</td>
                <td className={td}>
                  {h.system ? (
                    <span className="chip h-5 px-1.5 text-[10.5px]">{h.system}</span>
                  ) : h.own ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="chip h-5 border-accent/30 px-1.5 text-[10.5px] text-accent">propia{h.own.role ? ` · ${roleLabel(h.own.role)}` : ""}</span>
                      <span>{h.own.label}</span>
                    </span>
                  ) : (
                    <Address value={h.owner} />
                  )}
                </td>
                <td className={`${td} num text-right text-muted`}>{fmtTokens(toTokens(h.amount, info.decimals))}</td>
                <td className={td}>
                  <Bar pct={pct} tone={tone} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function Bar({ pct, tone }: { pct: number; tone: "own" | "ext" | "curve" }) {
  const color = tone === "own" ? "var(--accent)" : tone === "curve" ? "var(--text-faint)" : "var(--accent-b)";
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${Math.min(100, pct * (tone === "curve" ? 1 : 12))}%`, background: color, opacity: tone === "ext" ? 0.7 : 1 }} />
      </div>
      <span className="num w-14 text-right text-[11.5px] text-muted">{fmtPct(pct)}</span>
    </div>
  );
}
