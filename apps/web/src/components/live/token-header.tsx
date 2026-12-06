"use client";

import { useEffect, useMemo, useState } from "react";
import { Globe, Send, Star } from "lucide-react";
import { trackToken, untrackToken, useTracked } from "@/lib/tracker";
import { Address } from "@/components/address";
import { LiveNumber } from "@/components/live-number";
import { GraduationOrbit } from "./graduation-orbit";
import { useTokenImage } from "@/lib/token-image";
import { fmtMoney, lamToSol, useLive } from "@/lib/live";
import { fmtNum, fmtSol, timeAgo } from "@/lib/format";
import { BRAND } from "@/lib/brand";

export function TokenGlyph({ symbol, size = 52, mint }: { symbol: string; size?: number; mint?: string | null }) {
  const src = useTokenImage(mint);
  return (
    <span
      aria-hidden
      className="relative grid shrink-0 place-items-center overflow-hidden rounded-[var(--radius-md)] border border-line-strong"
      style={{ width: size, height: size, background: "radial-gradient(circle at 30% 25%, #c4b5fd, var(--accent-a) 45%, #0b1030 100%)" }}
    >
      <span className="absolute inset-[18%] rounded-full border border-white/25" />
      <span className="absolute size-[28%] translate-x-[38%] -translate-y-[30%] rounded-full bg-accent-b/80 blur-[1px]" />
      <span className="font-display relative text-[22px] text-white" style={{ fontSize: size * 0.42 }}>
        {(symbol[0] ?? "?").toUpperCase()}
      </span>
      {/* la foto del token, encima de la inicial cuando ya está descargada */}
      {/* eslint-disable-next-line @next/next/no-img-element -- blob: local, no pasa por el optimizador */}
      {src && <img src={src} alt="" className="absolute inset-0 size-full object-cover" />}
    </span>
  );
}

function XIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.2h1.7L7.42 4.7H5.6l11.07 14.5Z" />
    </svg>
  );
}

const VENUE = {
  curve: { label: "Bonding curve", hint: "Destino: PumpSwap" },
  migrating: { label: "Curva completa", hint: "Migrando a PumpSwap" },
  pumpswap: { label: "PumpSwap", hint: "Graduado" },
} as const;

/** REQ-LIVE-006: seguir o dejar de seguir el token en el tracker. */
export function TrackStar({ mint }: { mint: string }) {
  const items = useTracked((s) => s.items);
  const refresh = useTracked((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (items === null) void refresh();
  }, [items, refresh]);
  const on = !!items?.some((t) => t.mint === mint);
  return (
    <button
      onClick={async () => {
        setBusy(true);
        if (on) await untrackToken(mint);
        else await trackToken(mint);
        setBusy(false);
      }}
      disabled={busy || items === null}
      aria-pressed={on}
      aria-label={on ? "Dejar de seguir en el tracker" : "Seguir en el tracker"}
      title={on ? "En tu tracker · pulsa para quitarlo" : "Seguir en el tracker"}
      className="btn btn-ghost grid size-7 shrink-0 place-items-center p-0"
    >
      <Star className={`size-4 ${on ? "fill-warn text-warn" : "text-muted"}`} aria-hidden />
    </button>
  );
}

/**
 * Bloque compacto del token, arriba de la columna derecha del Live: nombre, CA, market cap grande con su variación,
 * la órbita de la curva y lo que tus wallets han comprado y vendido (suma de los trades propios indexados).
 */
export function TokenBlock({ mint }: { mint: string }) {
  const info = useLive((s) => s.info)!;
  const token = useLive((s) => s.token);
  const stats = useLive((s) => s.stats);
  const holders = useLive((s) => s.holders);
  const trades = useLive((s) => s.trades);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const mc = Number(info.marketCapLamports);
  // P&L de las wallets propias en este token: realizado + lo que vale lo que queda − su coste
  const total = useLive((s) => s.position?.total ?? null);
  const pnl = total ? total.realizedLamports + total.valueLamports - total.costLamports : 0;
  const traded = !!total && (total.costLamports > 0 || total.realizedLamports !== 0);
  const ath = trades.reduce((a, t) => Math.max(a, Number(t.mc)), mc);
  const own = useMemo(() => {
    let bought = 0;
    let sold = 0;
    for (const t of trades) {
      if (!t.own) continue;
      if (t.side === "buy") bought += Number(t.lamports);
      else sold += Number(t.lamports);
    }
    return { bought, sold };
  }, [trades]);
  const name = token?.name ?? info.metadata?.name ?? "Token sin nombre";
  const symbol = token?.symbol ?? info.metadata?.symbol ?? "";
  const links = token?.links;
  const venue = VENUE[info.venue];
  const tags = [info.mayhem ? "Mayhem" : "Classic", token?.feeMode ? (token.feeMode === "holders" ? "Holder rewards" : "Creator fees") : null, token?.own ? BRAND : null].filter(Boolean);

  const mini = [
    { k: "Precio", v: <LiveNumber value={info.priceLamports} format={(x) => `${(x / 1e3).toLocaleString("es-ES", { maximumFractionDigits: 2 })} µ`} />, t: "Precio por token, en µSOL" },
    { k: "Volumen", v: <LiveNumber value={lamToSol(stats?.volumeLamports ?? 0)} format={(x) => fmtSol(x, 1)} />, t: "Volumen indexado" },
    { k: holders && !holders.complete ? "Top" : "Holders", v: <span className="num">{holders ? fmtNum(holders.count) : "—"}</span>, t: holders && !holders.complete ? "El RPC solo da los mayores holders" : "Holders" },
    { k: "ATH", v: <span className="num">{fmtMoney(ath, solUsd)}</span>, t: "Máximo indexado del market cap" },
  ];

  return (
    <section aria-label="Resumen del token" className="isle isle-lit shrink-0">
      <div className="flex items-center gap-3 px-3 pt-2.5 pb-1.5">
        <TokenGlyph symbol={symbol || name} size={44} mint={mint} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <h1 className="truncate text-[16.5px] leading-tight font-semibold tracking-[-0.02em]">{symbol || name}</h1>
            <TrackStar mint={mint} />
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] whitespace-nowrap text-muted">
            <Address value={mint} kind="token" head={5} tail={4} className="text-faint" />
            {links?.x && (
              <a href={links.x} target="_blank" rel="noreferrer" aria-label="X del token" className="text-faint hover:text-fg">
                <XIcon className="size-3" />
              </a>
            )}
            {links?.telegram && (
              <a href={links.telegram} target="_blank" rel="noreferrer" aria-label="Telegram del token" className="text-faint hover:text-fg">
                <Send className="size-3" />
              </a>
            )}
            {links?.web && (
              <a href={links.web} target="_blank" rel="noreferrer" aria-label="Web del token" className="text-faint hover:text-fg">
                <Globe className="size-3" />
              </a>
            )}
          </div>
        </div>
        <div className="shrink-0" title={`${venue.label} · ${venue.hint} · fee del pad ${(info.padFeeBps / 100).toLocaleString("es-ES")} %`}>
          <GraduationOrbit pct={info.graduationPct} target={info.venue === "curve" ? fmtMoney(info.graduationMcLamports, solUsd) : info.venue === "pumpswap" ? "PumpSwap" : "migrando"} size={52} />
        </div>
      </div>
      <p className="telemetry truncate px-3 pb-1.5 text-[9.5px]" title={name}>
        {name !== symbol && <span className="tracking-normal text-muted normal-case">{name} · </span>}
        {tags.join(" · ")} · {venue.label}
        {token?.createdAt ? ` · hace ${timeAgo(token.createdAt)}` : ""}
      </p>

      <dl className="grid grid-cols-[1.3fr_1fr_1fr] border-t border-line text-center">
        <div className="px-1 py-1.5" title="P&L de tus wallets en este token: realizado (ventas) + lo que vale lo que queda − su coste">
          <dt className="telemetry text-[9px]">Tu P&L</dt>
          <dd className={`num text-[19px] leading-tight font-semibold tracking-[-0.02em] ${!traded ? "text-faint" : pnl >= 0 ? "text-buy" : "text-sell"}`}>{traded ? `${pnl >= 0 ? "+" : "−"}${fmtSol(lamToSol(Math.abs(pnl)), 3)}` : "—"}</dd>
          <dd className="num text-[10.5px] leading-tight text-faint">{traded && total && total.costLamports > 0 ? `${pnl >= 0 ? "+" : "−"}${Math.abs((pnl / total.costLamports) * 100).toFixed(1).replace(".", ",")} % sobre el coste` : "aún sin operar"}</dd>
        </div>
        <div className="flex flex-col justify-center border-l border-line px-1 py-1.5" title="Suma de las compras de tus wallets en este token (trades indexados)">
          <dt className="telemetry text-[9px]">Comprado</dt>
          <dd className="num text-[13px] text-buy">{fmtSol(lamToSol(own.bought), 2)}</dd>
        </div>
        <div className="flex flex-col justify-center border-l border-line px-1 py-1.5" title="Suma de las ventas de tus wallets en este token (trades indexados)">
          <dt className="telemetry text-[9px]">Vendido</dt>
          <dd className="num text-[13px] text-sell">{fmtSol(lamToSol(own.sold), 2)}</dd>
        </div>
      </dl>

      <dl className="grid grid-cols-4 border-t border-line [@media(max-height:800px)]:hidden">
        {mini.map((m, i) => (
          <div key={m.k} title={m.t} className={`min-w-0 px-1 py-1.5 text-center ${i ? "border-l border-line" : ""}`}>
            <dt className="telemetry text-[9px]">{m.k}</dt>
            <dd className="truncate text-[11.5px]">{m.v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
