"use client";

// El plan como gráfico (Parámetros y Revisar): la curva del market cap que dejaría el plan, en el tiempo, si nadie
// más comprara (`POST /launches/simulate`). Un escalón por compra o venta, con su marcador del color del papel (las
// ventas en rojo) y un tooltip. El eje de tiempo se parte como el de la línea de tiempo: las compras van en ms y las
// ventas, mucho después, en otra escala. SVG propio y sobrio, con el rótulo «Simulación» para que no parezca un
// gráfico real.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { fmtLamports, useChain } from "@/lib/chain";
import { fmtAfter, fmtMc, useDraft } from "@/lib/draft";
import { simulationOf, useSimulation, type SimActor, type SimPoint, type SimRole } from "@/lib/simulate";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";

const COLOR: Record<SimRole | "sell", string> = { dev: "var(--accent-a)", bundle: "var(--accent-b)", snipe: "var(--buy)", sell: "var(--sell)" };
const ROLE_NAME: Record<SimRole, string> = { dev: "Dev", bundle: "Bundle", snipe: "Snipe" };
/** Fracción del ancho para las compras cuando hay ventas más tarde (como `SPLIT` de la línea de tiempo). */
const SPLIT = 0.42;
/** Respiro a la izquierda de T+0 para que se vea el market cap de partida. */
const LEAD = 0.035;
/** Separación entre eventos de la misma hora (el bundle entra con la creación): un escalón cada uno. */
const SAME_AT_PX = 10;
const PAD = { l: 64, r: 18, t: 14, b: 26 };

const SKIP_REASON: Record<string, string> = { not_reached: "el plan no llega a ese market cap", nothing_to_sell: "no le quedan tokens", unknown_buy: "su compra no está en el plan" };

/**
 * `fill`: ocupa el alto que le da su contenedor (flex). `switcher`: el selector de vistas, en la cabecera (Revisar).
 * `bare`: sin la cabecera completa (debajo de la línea de tiempo, donde ya hay leyenda y título).
 */
export function PlanChart({ fill = false, switcher, bare = false }: { fill?: boolean; switcher?: ReactNode; bare?: boolean }) {
  const d = useDraft((s) => s.draft);
  const solUsd = useChain((s) => s.status?.solUsd?.usd ?? null);
  const { byId } = useLaunchData();
  const sim = simulationOf(d, solUsd);
  const state = useSimulation(sim.body, !sim.empty);
  const r = state.result;
  const usd = !!solUsd && solUsd > 0;
  const mcText = (lamports: string | bigint) => (usd ? fmtMc((Number(lamports) / 1e9) * solUsd!) : fmtLamports(BigInt(lamports), 1));
  const label = (a: SimActor | undefined) => (a ? (byId.get(a.walletId)?.label ?? a.badge) : "N/D");
  const skipped = (r?.skipped ?? []).map((s) => {
    const a = sim.actors.get(s.id);
    return `La venta de ${label(a)} (${a?.badge ?? s.id}) no sale: ${SKIP_REASON[s.reason] ?? s.reason}.`;
  });

  return (
    <section aria-labelledby="plan-chart-title" className={`isle ${fill ? "flex min-h-0 flex-auto flex-col" : ""}`}>
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 ${bare ? "pt-2" : "py-2.5"}`}>
        <h3 id="plan-chart-title" className={bare ? "text-[13px] font-semibold" : "text-[15px] font-semibold tracking-[-0.015em]"}>
          {bare ? "Cómo quedaría el gráfico" : "Gráfico"}
        </h3>
        <span className="chip h-6 px-2.5 text-[11.5px]">Simulación · sin otros compradores</span>
        {switcher}
        <span className="ml-auto flex items-center gap-3 text-[12px] text-muted">
          {(["dev", "bundle", "snipe"] as const).map((t) => (
            <span key={t} className="flex items-center gap-1.5">
              <span aria-hidden className="size-2.5 rounded-full" style={{ background: COLOR[t] }} /> {ROLE_NAME[t]}
            </span>
          ))}
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="size-2.5 rounded-full" style={{ background: COLOR.sell }} /> Venta
          </span>
        </span>
      </div>

      <div className={`relative px-2 ${fill ? "min-h-[160px] flex-auto" : "h-[260px]"}`}>
        {sim.empty ? (
          <p className="grid h-full place-items-center px-4 text-center text-[13px] text-muted">Pon la wallet dev y el dev buy en el paso Wallets para simular el gráfico.</p>
        ) : state.status === "error" ? (
          <p className="grid h-full place-items-center px-4 text-center text-[13px] text-sell">{state.error}</p>
        ) : !r ? (
          <div aria-label="Simulando el plan" className="h-full animate-pulse rounded-[var(--radius-md)] bg-fill" />
        ) : (
          <Plot points={r.points} start={r.start.mcLamports} actors={sim.actors} label={label} mcText={mcText} usd={usd} solUsd={solUsd} stale={state.status === "loading"} />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2 text-[12px] text-muted">
        {r && (
          <>
            <span>
              Market cap al final: <span className="num text-fg">{mcText(r.final.mcLamports)}</span>
            </span>
            <span>
              Hacia la graduación: <span className="num text-fg">{r.final.graduationPct.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %</span>
            </span>
          </>
        )}
        {[...sim.notes, ...skipped].map((n) => (
          <span key={n} className="text-warn">
            {n}
          </span>
        ))}
        {!bare && <span className="ml-auto text-faint">{usd ? "Market cap en USD con el precio de SOL de ahora." : "Market cap en SOL (sin precio de SOL)."}</span>}
      </div>
    </section>
  );
}

function Plot({ points, start, actors, label, mcText, usd, solUsd, stale }: { points: SimPoint[]; start: string; actors: Map<string, SimActor>; label: (a: SimActor | undefined) => string; mcText: (l: string | bigint) => string; usd: boolean; solUsd: number | null; stale: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [hover, setHover] = useState<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.offsetWidth, h: el.offsetHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { w, h } = size;
  const iw = Math.max(1, w - PAD.l - PAD.r);
  const ih = Math.max(1, h - PAD.t - PAD.b);
  const val = (l: string) => (usd ? (Number(l) / 1e9) * solUsd! : Number(l) / 1e9);

  // Tiempo: compras en ms; si hay algo bastante más tarde (las ventas), otra escala a la derecha
  const maxBuy = Math.max(0, ...points.filter((p) => p.kind === "buy").map((p) => p.at));
  const maxAt = Math.max(0, ...points.map((p) => p.at));
  const buyEnd = Math.max(1000, maxBuy) * 1.15;
  const split = maxAt > buyEnd;
  const sellEnd = maxAt * 1.06;
  const frac = (t: number) => (!split ? t / buyEnd : t <= buyEnd ? (t / buyEnd) * SPLIT : SPLIT + ((t - buyEnd) / (sellEnd - buyEnd)) * (1 - SPLIT));
  const xAt = (t: number) => PAD.l + iw * (LEAD + (1 - LEAD) * Math.min(1, frac(t)));

  const values = [val(start), ...points.map((p) => val(p.mcLamports))];
  const lo = Math.min(...values) * 0.9;
  const hi = Math.max(...values) * 1.08 || 1;
  const y = (v: number) => PAD.t + ih * (1 - (v - lo) / (hi - lo || 1));

  // Escalones: cada evento a su hora; los de la misma hora, uno tras otro unos píxeles a la derecha
  const seen = new Map<number, number>();
  const marks = points.map((p) => {
    const k = seen.get(p.at) ?? 0;
    seen.set(p.at, k + 1);
    const a = actors.get(p.id);
    return { p, a, x: xAt(p.at) + k * SAME_AT_PX, y: y(val(p.mcLamports)) };
  });
  let path = `M ${PAD.l} ${y(val(start))}`;
  for (const m of marks) path += ` H ${m.x} V ${m.y}`;
  path += ` H ${PAD.l + iw}`;
  const area = `${path} V ${PAD.t + ih} H ${PAD.l} Z`;

  const yTicks = [0, 1, 2, 3].map((i) => lo + ((hi - lo) * i) / 3);
  const fmtY = (v: number) => (usd ? fmtMc(v) : `${v.toLocaleString("es-ES", { maximumFractionDigits: v >= 100 ? 0 : 1 })} SOL`);
  const xTicks = [0, ...(maxBuy > 0 ? [maxBuy] : []), ...(split ? [buyEnd + (sellEnd - buyEnd) / 2, maxAt] : [])];
  const hovered = marks.find((m) => m.p.id === hover);

  return (
    <div ref={box} className={`absolute inset-0 transition-opacity ${stale ? "opacity-60" : ""}`}>
      {w > 0 && (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden className="block">
          {split && <rect x={PAD.l + iw * (LEAD + (1 - LEAD) * SPLIT)} y={PAD.t} width={iw * (1 - LEAD) * (1 - SPLIT)} height={ih} style={{ fill: "color-mix(in oklab, var(--sell) 3%, transparent)" }} />}
          {yTicks.map((v) => (
            <g key={v}>
              <line x1={PAD.l} x2={PAD.l + iw} y1={y(v)} y2={y(v)} stroke="var(--text)" strokeOpacity={0.06} />
              <text x={PAD.l - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--text-faint)" className="num">
                {fmtY(v)}
              </text>
            </g>
          ))}
          {split && <line x1={PAD.l + iw * (LEAD + (1 - LEAD) * SPLIT)} x2={PAD.l + iw * (LEAD + (1 - LEAD) * SPLIT)} y1={PAD.t} y2={PAD.t + ih} stroke="var(--border-strong)" strokeDasharray="4 4" />}
          {xTicks.map((t, i) => (
            <text key={`${t}-${i}`} x={xAt(t)} y={h - 8} textAnchor={i === 0 ? "start" : t === maxAt && split ? "end" : "middle"} fontSize={11} fill={split && t > buyEnd ? "var(--sell)" : "var(--text-faint)"} className="num">
              {t === 0 ? "T+0" : `T+${fmtAfter(Math.round(t))}`}
            </text>
          ))}
          {split && (
            <text x={PAD.l + iw * (LEAD + (1 - LEAD) * SPLIT) + 8} y={PAD.t + 12} fontSize={11} fontWeight={600} fill="var(--sell)">
              Ventas · otra escala
            </text>
          )}
          <path d={area} fill="var(--text)" fillOpacity={0.045} />
          <path d={path} fill="none" stroke="var(--text)" strokeOpacity={0.78} strokeWidth={1.75} strokeLinejoin="round" />
        </svg>
      )}
      {w > 0 &&
        marks.map((m) => {
          const sell = m.p.kind === "sell";
          const what = sell ? `vende ${m.a?.pct ?? ""} % y recibe ${fmtLamports(BigInt(m.p.lamports), 3)}` : `compra ${fmtLamports(BigInt(m.p.lamports), 3)}`;
          return (
            <button
              key={m.p.id}
              type="button"
              aria-label={`${label(m.a)} · ${m.a ? ROLE_NAME[m.a.role] : ""} · ${what} · T+${fmtAfter(m.p.at)} · market cap ${mcText(m.p.mcLamports)}`}
              onMouseEnter={() => setHover(m.p.id)}
              onMouseLeave={() => setHover((h) => (h === m.p.id ? null : h))}
              onFocus={() => setHover(m.p.id)}
              onBlur={() => setHover((h) => (h === m.p.id ? null : h))}
              className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-[var(--surface-1)] outline-offset-2 transition-transform hover:scale-125 focus-visible:scale-125"
              style={{ left: m.x, top: m.y, background: sell ? COLOR.sell : COLOR[m.a?.role ?? "snipe"] }}
            />
          );
        })}
      {hovered && (
        <div role="tooltip" className="glass pointer-events-none absolute z-10 w-max max-w-[240px] rounded-[var(--radius-md)] px-3 py-2 text-[12px] leading-snug" style={{ left: hovered.x > w - 220 ? hovered.x - 12 : hovered.x + 12, top: Math.max(4, hovered.y - 64), transform: hovered.x > w - 220 ? "translateX(-100%)" : undefined }}>
          <p className="font-semibold">
            {label(hovered.a)} <span className="font-normal text-muted">· {hovered.a ? `${ROLE_NAME[hovered.a.role]} ${hovered.a.badge}` : ""}</span>
          </p>
          <p className="num" style={{ color: hovered.p.kind === "sell" ? "var(--sell)" : undefined }}>
            {hovered.p.kind === "sell" ? `Vende ${hovered.a?.pct ?? ""} % · recibe ${fmtLamports(BigInt(hovered.p.lamports), 3)}` : `Compra ${fmtLamports(BigInt(hovered.p.lamports), 3)}`}
          </p>
          <p className="num text-muted">
            T+{fmtAfter(hovered.p.at)} · market cap {mcText(hovered.p.mcLamports)}
            {hovered.a?.mcUsd ? ` (objetivo ${fmtMc(hovered.a.mcUsd)})` : ""}
          </p>
        </div>
      )}
    </div>
  );
}

export type PlanView = "timeline" | "chart" | "table";

/** Selector de vistas del plan: Línea de tiempo · Gráfico (· Tabla en Parámetros). */
export function PlanViewSwitch({ view, onChange, table = false }: { view: PlanView; onChange: (v: PlanView) => void; table?: boolean }) {
  const opts: [PlanView, string][] = [["timeline", "Línea de tiempo"], ["chart", "Gráfico"], ...(table ? [["table", "Tabla"] as [PlanView, string]] : [])];
  return (
    <div role="radiogroup" aria-label="Vista del plan" className="seg tracking-normal normal-case">
      {opts.map(([v, name]) => (
        <button key={v} type="button" role="radio" aria-checked={view === v} onClick={() => onChange(v)} className="h-6 px-2.5 font-sans text-[11.5px]">
          {name}
        </button>
      ))}
    </div>
  );
}

/**
 * La línea de tiempo a su alto natural (con scroll propio si no cabe) y, en lo que sobra debajo, el gráfico del
 * plan; si sobra poco, el gráfico no se pinta (`.plan-sim-fill`, consulta de contenedor).
 */
export function PlanStack({ readOnly = false, switcher }: { readOnly?: boolean; switcher?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-auto flex-col gap-2">
      <LaunchTimeline fill readOnly={readOnly} switcher={switcher} />
      <div className="plan-sim-fill">
        <div className="plan-sim-inner">
          <PlanChart fill bare />
        </div>
      </div>
    </div>
  );
}
