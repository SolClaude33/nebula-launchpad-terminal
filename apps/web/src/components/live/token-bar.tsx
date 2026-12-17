"use client";

// Barra superior del Live, a todo el ancho (como los terminales de referencia): el token (foto, símbolo, nombre, CA,
// enlaces y edad), el market cap en grande con su variación de la última hora, las cifras del token (precio,
// supply, ATH, Top 10, holders, volumen, curva) y, a la derecha, compras y ventas indexadas. Cada cifra sale una sola
// vez en la pantalla: el gráfico ya no repite el market cap y el feed ya no lleva el reparto de compras y ventas.
import { useMemo } from "react";
import { Globe, Send } from "lucide-react";
import { Address } from "@/components/address";
import { LiveNumber } from "@/components/live-number";
import { fmtMoney, lamToSol, useHourChange, useLive } from "@/lib/live";
import { fmtNum, fmtSol, fmtUsd, timeAgo } from "@/lib/format";
import { BRAND } from "@/lib/brand";
import { GraduationOrbit } from "./graduation-orbit";
import { TokenGlyph, TrackStar, XIcon } from "./token-header";

const VENUE = {
  curve: { label: "Bonding curve", hint: "Destino: PumpSwap" },
  migrating: { label: "Curva completa", hint: "Migrando a PumpSwap" },
  pumpswap: { label: "PumpSwap", hint: "Graduado" },
} as const;

const SUB = "₀₁₂₃₄₅₆₇₈₉";
/** Precio diminuto como en los terminales: $0,0₅16 (cinco ceros tras la coma y luego las cifras). */
export function fmtTiny(v: number, prefix = "$") {
  if (!(v > 0)) return `${prefix}0`;
  if (v >= 0.01) return `${prefix}${v.toLocaleString("es-ES", { maximumSignificantDigits: 3 })}`;
  const zeros = Math.floor(-Math.log10(v)) - 1;
  const digits = Math.round(v * 10 ** (zeros + 3)).toString().slice(0, 3).replace(/0+$/, "") || "0";
  if (zeros < 3) return `${prefix}0,${"0".repeat(zeros)}${digits}`;
  return `${prefix}0,0${String(zeros).split("").map((d) => SUB[Number(d)]).join("")}${digits}`;
}

/** Supply en unidades enteras, abreviada: 1.000 M, 950 K. */
// es-ES no agrupa los números de cuatro cifras («1000»): el punto de miles se pone a mano
const group = (v: number, digits = 0) => v.toLocaleString("es-ES", { maximumFractionDigits: digits }).replace(/^(\d)(\d{3})(?=$|,)/, "$1.$2");
const fmtSupply = (n: number) => (n >= 1e6 ? `${group(n / 1e6, n >= 1e8 ? 0 : 1)} M` : n >= 1e3 ? `${group(n / 1e3, 1)} K` : fmtNum(n));

export function TokenBar({ mint }: { mint: string }) {
  const info = useLive((s) => s.info)!;
  const token = useLive((s) => s.token);
  const stats = useLive((s) => s.stats);
  const holders = useLive((s) => s.holders);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const { mc, chg } = useHourChange();
  const name = token?.name ?? info.metadata?.name ?? "Token sin nombre";
  const symbol = token?.symbol ?? info.metadata?.symbol ?? "";
  const links = token?.links;
  const venue = VENUE[info.venue];
  const tags = [info.mayhem ? "Mayhem" : "Classic", token?.feeMode ? (token.feeMode === "shared" ? "Reparto" : token.feeMode === "holders" ? "Holder rewards" : "Creator fees") : null, token?.own ? BRAND : null].filter(Boolean);
  const supply = Number(info.supply) / 10 ** info.decimals;
  const seconds = useLive((s) => s.seconds);
  const ath = useMemo(() => seconds.reduce((a, t) => Math.max(a, t.high), 0), [seconds]);
  // Top 10: los mayores holders sin la curva ni el pool (cuentas del sistema), sobre la supply
  const top10 = useMemo(() => {
    if (!holders) return null;
    const sum = holders.items
      .filter((h) => h.system === null)
      .map((h) => Number(h.amount))
      .sort((a, b) => b - a)
      .slice(0, 10)
      .reduce((a, b) => a + b, 0);
    return (sum / Number(info.supply)) * 100;
  }, [holders, info.supply]);
  const flowTotal = Number(stats?.volumeLamports ?? 0);
  const buys = stats?.buys ?? 0;
  const buySol = Number(stats?.buyLamports ?? 0);
  const flow = { buys, sells: (stats?.trades ?? 0) - buys, buySol, sellSol: flowTotal - buySol };
  const priceSol = info.priceLamports / 1e9;

  const cells: { k: string; v: React.ReactNode; t: string; cls?: string }[] = [
    { k: "Precio", v: solUsd ? fmtTiny(priceSol * solUsd) : fmtTiny(priceSol, ""), t: solUsd ? `Precio por token en USD (${(info.priceLamports / 1e3).toLocaleString("es-ES", { maximumFractionDigits: 3 })} µSOL)` : "Precio por token en SOL" },
    { k: "Supply", v: fmtSupply(supply), t: "Supply total del token", cls: "hidden min-[94rem]:flex" },
    { k: "ATH", v: ath > 0 ? fmtMoney(ath, solUsd) : "N/D", t: "Máximo indexado del market cap" },
    { k: "Top 10", v: top10 === null ? "N/D" : `${top10.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %`, t: "Supply en los 10 mayores holders, sin la curva ni el pool" },
    { k: holders && !holders.complete ? "Holders*" : "Holders", v: holders ? fmtNum(holders.count) : "N/D", t: holders && !holders.complete ? "El RPC solo da los mayores holders: la cifra es un mínimo" : "Holders con saldo" },
    { k: "Volumen", v: <LiveNumber value={lamToSol(stats?.volumeLamports ?? 0)} format={(x) => (solUsd ? fmtUsd(x * solUsd, true) : fmtSol(x, 1))} />, t: "Volumen de los trades indexados", cls: "hidden min-[82rem]:flex" },
  ];

  return (
    <section aria-label="Resumen del token" className="isle isle-lit flex h-[62px] shrink-0 items-center gap-4 overflow-hidden px-3">
      {/* El token */}
      <div className="flex min-w-0 shrink-0 items-center gap-2.5">
        <TokenGlyph symbol={symbol || name} size={40} mint={mint} />
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <h1 className="max-w-[150px] truncate text-[16px] leading-tight font-semibold tracking-[-0.02em]" title={name}>
              {symbol ? `$${symbol}` : name}
            </h1>
            <span className="hidden max-w-[140px] truncate text-[12.5px] text-muted min-[94rem]:inline" title={`${name} · ${tags.join(" · ")}`}>
              {name !== symbol ? name : tags.join(" · ")}
            </span>
            <TrackStar mint={mint} />
          </div>
          <div className="flex items-center gap-1.5 text-[11.5px] whitespace-nowrap text-muted">
            <Address value={mint} kind="token" head={4} tail={4} className="text-faint" />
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
            {token?.createdAt ? <span className="text-faint">· {timeAgo(token.createdAt)}</span> : null}
          </div>
        </div>
      </div>

      {/* Market cap */}
      <div className="shrink-0 border-l border-line pl-4" title={`Market cap en ${solUsd ? "USD" : "SOL"}`}>
        <p className="flex items-baseline gap-2 leading-none">
          <span className="font-display num text-[22px] leading-none">
            <LiveNumber value={mc} format={(x) => (solUsd ? fmtUsd(lamToSol(x) * solUsd, true) : fmtSol(lamToSol(x), 2))} />
          </span>
          {chg !== null && (
            <span className={`num text-[12px] font-semibold ${chg >= 0 ? "text-buy" : "text-sell"}`}>
              {chg >= 0 ? "+" : "−"}
              {Math.abs(chg).toFixed(1).replace(".", ",")} %<span className="font-normal text-faint"> 1 h</span>
            </span>
          )}
        </p>
        <p className="mt-1 text-[11px] leading-none text-faint">Market cap</p>
      </div>

      {/* Cifras */}
      <dl className="flex min-w-0 items-center">
        {cells.map((c) => (
          <div key={c.k} title={c.t} className={`shrink-0 flex-col-reverse border-l border-line px-3.5 ${c.cls ?? "flex"}`}>
            <dt className="mt-1 text-[11px] leading-none text-faint">{c.k}</dt>
            <dd className="num text-[14px] leading-none font-medium whitespace-nowrap">{c.v}</dd>
          </div>
        ))}
        <div className="grid shrink-0 grid-cols-[auto_auto] items-center gap-x-2 border-l border-line px-3.5" title={`${venue.label} · ${venue.hint} · fee del pad ${(info.padFeeBps / 100).toLocaleString("es-ES")} %`}>
          <dt className="sr-only">Curva</dt>
          <dd className="row-span-2">
            <GraduationOrbit pct={info.graduationPct} target={info.venue === "curve" ? fmtMoney(info.graduationMcLamports, solUsd) : info.venue === "pumpswap" ? "PumpSwap" : "migrando"} size={42} />
          </dd>
          <dd className="flex items-baseline gap-1.5 text-[13px] leading-none font-medium whitespace-nowrap">
            <b className="num text-[14px] font-semibold">{Math.max(0, Math.min(100, info.graduationPct)).toLocaleString("es-ES", { maximumFractionDigits: 1 })} %</b>
            {info.venue === "curve" ? "Curva" : venue.label}
          </dd>
          <dd className="mt-1 text-[11px] leading-none text-faint">{info.venue === "curve" ? `Graduación a ${fmtMoney(info.graduationMcLamports, solUsd)}` : venue.hint}</dd>
        </div>
      </dl>

      {/* Compras y ventas indexadas */}
      <div className="ml-auto hidden w-[210px] shrink-0 xl:block" title="Compras y ventas de los trades indexados de este token">
        <p className="num flex items-baseline justify-between text-[11.5px] leading-none">
          <span className="text-buy">
            {flow.buys} compras
          </span>
          <span className="text-sell">{flow.sells} ventas</span>
        </p>
        <div aria-hidden className="mt-1.5 flex h-[4px] overflow-hidden rounded-full bg-surface-2">
          {flowTotal > 0 && (
            <>
              <span className="h-full bg-buy transition-[width] duration-300" style={{ width: `${(flow.buySol / flowTotal) * 100}%` }} />
              <span className="h-full flex-1 bg-sell" />
            </>
          )}
        </div>
        <p className="num mt-1.5 flex justify-between text-[11px] leading-none text-faint">
          <span>{fmtSol(lamToSol(flow.buySol), 2)}</span>
          <span>{fmtSol(lamToSol(flow.sellSol), 2)}</span>
        </p>
      </div>
    </section>
  );
}
