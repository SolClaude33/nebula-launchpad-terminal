"use client";

// El plan como gráfico (Parámetros y Revisar): cómo se vería el gráfico del token en velas de 1 segundo si nadie más
// comprara (`POST /launches/simulate`). Cada segundo con operaciones es una vela (abre en el cierre del anterior), con
// su volumen debajo y una burbuja por papel y lado: DB (dev buy), B (bundle o snipe), S (venta), DS (venta de la dev).
// Los segundos sin operaciones quedan vacíos, así el eje es un reloj real. Lleva el rótulo «Simulación» para que no
// parezca un gráfico en vivo.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CandlestickSeries, HistogramSeries, createChart, createSeriesMarkers, type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp } from "lightweight-charts";
import { candleColors, chartOptions, css, volumeColor } from "@/lib/chart-theme";
import { fmtLamports, useChain } from "@/lib/chain";
import { fmtAfter, fmtMc, useDraft } from "@/lib/draft";
import { simulationOf, useSimulation, type SimActor, type SimPoint, type SimRole } from "@/lib/simulate";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";

const COLOR: Record<SimRole | "sell", string> = { dev: "var(--accent-a)", bundle: "var(--accent-b)", snipe: "var(--buy)", sell: "var(--sell)" };
const ROLE_NAME: Record<SimRole, string> = { dev: "Dev", bundle: "Bundle", snipe: "Snipe" };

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

type Candle = { time: UTCTimestamp; open: number; high: number; low: number; close: number } | { time: UTCTimestamp };
/** Lo que pasa en un segundo: su vela, su volumen y los eventos (para la leyenda al pasar el ratón). */
type Second = { sec: number; open: number; high: number; low: number; close: number; buy: number; sell: number; events: { p: SimPoint; a: SimActor | undefined }[] };

/** Base de tiempo arbitraria: lightweight-charts pide marcas de tiempo; el eje solo enseña T+N. */
const BASE = 1_700_000_000;
/** Segundos vacíos que se dejan antes de T+0 (para que no se corten las burbujas) y tras el último evento. */
const LEAD_S = 2;
const TAIL = 3;
const secLabel = (sec: number) => (sec < 0 ? "" : sec < 60 ? `T+${sec} s` : `T+${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`);
/** Cifra del eje con tres cifras significativas: con `fmtMc` (una decimal) varias rayas salían iguales. */
const sig3 = (v: number) => v.toLocaleString("es-ES", { maximumSignificantDigits: 3 });
const fmtAxis = (v: number, usd: boolean) => (!usd ? `${sig3(v)} SOL` : v >= 1e6 ? `$${sig3(v / 1e6)}M` : v >= 1000 ? `$${sig3(v / 1000)}K` : `$${sig3(v)}`);

/** Velas de 1 s a partir de los eventos: la primera abre en el market cap de partida y cada una en el cierre de la anterior. */
export function secondsOf(points: SimPoint[], start: number, val: (l: string) => number, actors: Map<string, SimActor>) {
  const out: Second[] = [];
  let last = start;
  for (const p of points) {
    const sec = Math.floor(p.at / 1000);
    let s = out[out.length - 1];
    if (!s || s.sec !== sec) {
      s = { sec, open: last, high: last, low: last, close: last, buy: 0, sell: 0, events: [] };
      out.push(s);
    }
    const v = val(p.mcLamports);
    s.high = Math.max(s.high, v);
    s.low = Math.min(s.low, v);
    s.close = v;
    last = v;
    if (p.kind === "buy") s.buy += Number(p.lamports) / 1e9;
    else s.sell += Number(p.lamports) / 1e9;
    s.events.push({ p, a: actors.get(p.id) });
  }
  return out;
}

const markText = (kind: "buy" | "sell", role: SimRole | undefined) => (role === "dev" ? (kind === "buy" ? "DB" : "DS") : kind === "buy" ? "B" : "S");

function Plot({ points, start, actors, label, mcText, usd, solUsd, stale }: { points: SimPoint[]; start: string; actors: Map<string, SimActor>; label: (a: SimActor | undefined) => string; mcText: (l: string | bigint) => string; usd: boolean; solUsd: number | null; stale: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const fmtRef = useRef<(v: number) => string>(() => "");
  const bySec = useRef(new Map<number, Second>());
  const [hover, setHover] = useState<Second | null>(null);
  const [themeTick, setThemeTick] = useState(0);

  const val = (l: string) => (usd ? (Number(l) / 1e9) * solUsd! : Number(l) / 1e9);
  const fmtY = (v: number) => fmtAxis(v, usd);
  const seconds = secondsOf(points, val(start), val, actors);
  const sig = JSON.stringify([points.map((p) => [p.id, p.at, p.mcLamports]), start, usd, solUsd]);

  // Crear el gráfico una vez
  useEffect(() => {
    const host = el.current;
    if (!host) return;
    const c = createChart(
      host,
      chartOptions({
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.24 } },
        timeScale: { borderVisible: false, timeVisible: true, secondsVisible: true, rightOffset: 2, minBarSpacing: 0.5, tickMarkFormatter: (t: Time) => secLabel((t as number) - BASE) },
        localization: { priceFormatter: (p: number) => fmtRef.current(p), locale: "es-ES", timeFormatter: (t: Time) => secLabel((t as number) - BASE) },
        // arrastrar mueve y arrastrar el eje acerca; la rueda sigue desplazando la página
        handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: { time: true, price: false }, axisDoubleClickReset: true },
      }),
    );
    const s = c.addSeries(CandlestickSeries, { ...candleColors(), priceLineVisible: false, lastValueVisible: true });
    const v = c.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.current = c;
    candles.current = s;
    volume.current = v;
    markers.current = createSeriesMarkers(s, []);
    c.subscribeCrosshairMove((p) => setHover(p.time === undefined ? null : (bySec.current.get((p.time as number) - BASE) ?? null)));
    const mo = new MutationObserver(() => {
      c.applyOptions(chartOptions());
      s.applyOptions(candleColors());
      setThemeTick((n) => n + 1);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      mo.disconnect();
      c.remove();
      chart.current = candles.current = volume.current = markers.current = null;
    };
  }, []);

  // Pintar la simulación
  useEffect(() => {
    const c = chart.current;
    const s = candles.current;
    const v = volume.current;
    if (!c || !s || !v) return;
    fmtRef.current = fmtY;
    bySec.current = new Map(seconds.map((x) => [x.sec, x]));
    const lastSec = seconds.length ? seconds[seconds.length - 1].sec : 0;
    const data: Candle[] = [];
    const vol: ({ time: UTCTimestamp; value: number; color: string } | { time: UTCTimestamp })[] = [];
    for (let sec = -LEAD_S; sec <= lastSec + TAIL; sec++) {
      const time = (BASE + sec) as UTCTimestamp;
      const x = bySec.current.get(sec);
      if (!x) {
        data.push({ time });
        vol.push({ time });
        continue;
      }
      data.push({ time, open: x.open, high: x.high, low: x.low, close: x.close });
      vol.push({ time, value: x.buy + x.sell, color: volumeColor(x.buy >= x.sell ? "buy" : "sell") });
    }
    s.setData(data);
    v.setData(vol);
    // Una burbuja por segundo, papel y lado (el bundle entra entero en T+0: «B×5», no cinco burbujas)
    const groups = new Map<string, { sec: number; kind: "buy" | "sell"; role: SimRole | undefined; n: number }>();
    for (const x of seconds)
      for (const e of x.events) {
        const k = `${x.sec}|${e.p.kind}|${e.a?.role}`;
        const g = groups.get(k) ?? { sec: x.sec, kind: e.p.kind, role: e.a?.role, n: 0 };
        g.n++;
        groups.set(k, g);
      }
    const m: SeriesMarker<Time>[] = [...groups.values()].map((g) => ({
      time: (BASE + g.sec) as UTCTimestamp,
      position: g.kind === "buy" ? "belowBar" : "aboveBar",
      shape: "circle",
      color: css(g.kind === "sell" ? "--sell" : g.role === "dev" ? "--accent-a" : g.role === "bundle" ? "--accent-b" : "--buy"),
      text: markText(g.kind, g.role) + (g.n > 1 ? `×${g.n}` : ""),
      size: 1.4,
    }));
    markers.current?.setMarkers(m.sort((a, b) => (a.time as number) - (b.time as number)));
    c.timeScale().fitContent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, themeTick]);

  const last = seconds[seconds.length - 1];
  const shown = hover ?? null;
  const summary = `Simulación del gráfico en velas de 1 segundo: ${points.length} operaciones en ${last ? last.sec + 1 : 0} s, de ${fmtY(val(start))} a ${last ? fmtY(last.close) : fmtY(val(start))}.`;

  return (
    <div className={`absolute inset-0 transition-opacity ${stale ? "opacity-60" : ""}`}>
      <div ref={el} role="img" aria-label={summary} className="absolute inset-0 [zoom:calc(1/var(--ui-zoom))]" />
      <div aria-hidden className="pointer-events-none absolute top-1 left-3 z-10 flex max-w-[70%] flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[12px] leading-snug">
        {shown ? (
          <>
            <span className="num font-semibold text-fg">{secLabel(shown.sec)}</span>
            <span className="num text-muted">
              A <span className="text-fg">{fmtY(shown.open)}</span> · Máx <span className="text-fg">{fmtY(shown.high)}</span> · Mín <span className="text-fg">{fmtY(shown.low)}</span> · C{" "}
              <span style={{ color: shown.close >= shown.open ? "var(--buy)" : "var(--sell)" }}>{fmtY(shown.close)}</span>
            </span>
            {shown.events.map(({ p, a }) => (
              <span key={p.id} className="num" style={{ color: p.kind === "sell" ? "var(--sell)" : COLOR[a?.role ?? "snipe"] }}>
                {label(a)} {a ? `(${a.badge})` : ""} {p.kind === "sell" ? `vende ${a?.pct ?? ""} % · ${fmtLamports(BigInt(p.lamports), 3)}` : `compra ${fmtLamports(BigInt(p.lamports), 3)}`}
                {a?.mcUsd ? ` · objetivo ${fmtMc(a.mcUsd)}` : ""}
              </span>
            ))}
          </>
        ) : (
          <span className="text-faint">Velas de 1 s · pasa el ratón por una vela; arrastra para moverte</span>
        )}
      </div>
      <ul className="sr-only">
        {points.map((p) => {
          const a = actors.get(p.id);
          return (
            <li key={p.id}>
              {label(a)} · {a ? ROLE_NAME[a.role] : ""} · {p.kind === "sell" ? `vende ${a?.pct ?? ""} % y recibe ${fmtLamports(BigInt(p.lamports), 3)}` : `compra ${fmtLamports(BigInt(p.lamports), 3)}`} · T+{fmtAfter(p.at)} · market cap {mcText(p.mcLamports)}
            </li>
          );
        })}
      </ul>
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
