"use client";

// El plan como gráfico (Parámetros y Revisar): simulación sobre la curva real sin compradores externos
// (`POST /launches/simulate`). Comparte estética, espaciado limitado y escala Y adaptativa con el gráfico Live.
// Dos vistas: «1 s» (reloj honesto con huecos en segundos sin eventos) y «Por operación» (separa eventos del mismo segundo).
// Reproducción 1x / 2x / 5x / 10x con pausa y reinicio, detalle de wallet y market cap tras cada operación, y maximizable.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2, Pause, Play, RotateCcw } from "lucide-react";
import {
  CandlestickSeries,
  HistogramSeries,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import {
  OBSERVED_APPEARANCE_ATTRS,
  candleColors,
  chartOptions,
  computeAdaptivePriceRange,
  computeLimitedRange,
  css,
  formatAxisValue,
  markText,
  volumeColor,
} from "@/lib/chart-theme";
import { fmtLamports, useChain } from "@/lib/chain";
import { fmtAfter, fmtMc, useDraft } from "@/lib/draft";
import { opsOf, secondsOf, simSecLabel, type SimBar } from "@/lib/plan-sim-bars";
import { simulationOf, useSimulation, type SimActor, type SimPoint, type SimRole } from "@/lib/simulate";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";

export { opsOf, secondsOf, type SimBar };

const COLOR: Record<SimRole | "sell", string> = { dev: "var(--accent-a)", bundle: "var(--accent-b)", snipe: "var(--candle-up)", sell: "var(--candle-down)" };
const ROLE_NAME: Record<SimRole, string> = { dev: "Dev", bundle: "Bundle", snipe: "Snipe" };
const SPEEDS = [1, 2, 5, 10] as const;
type Speed = (typeof SPEEDS)[number];
export type SimAxisMode = "time" | "op";

const SKIP_REASON: Record<string, string> = {
  not_reached: "el plan no llega a ese market cap",
  nothing_to_sell: "no le quedan tokens",
  unknown_buy: "su compra no está en el plan",
};

/** Base de tiempo arbitraria: lightweight-charts pide marcas de tiempo; el eje enseña T+N o #N. */
const BASE = 1_700_000_000;
const LEAD = 2;
const TAIL = 3;
const secLabel = simSecLabel;

export function PlanChart({ fill = false, switcher, bare = false }: { fill?: boolean; switcher?: ReactNode; bare?: boolean }) {
  const d = useDraft((s) => s.draft);
  const solUsd = useChain((s) => s.status?.solUsd?.usd ?? null);
  const { byId } = useLaunchData();
  const sim = simulationOf(d, solUsd);
  const state = useSimulation(sim.body, !sim.empty);
  const r = state.result;
  const usd = !!solUsd && solUsd > 0;
  const [axisMode, setAxisMode] = useState<SimAxisMode>("time");
  const [speed, setSpeed] = useState<Speed>(1);
  const [playing, setPlaying] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null); // null = completo; número = ms (en time) o índice 1..N (en op)
  const [maximized, setMaximized] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  const openModal = useCallback(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMaximized(true);
  }, []);

  const closeModal = useCallback(() => {
    setMaximized(false);
    const prev = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (prev && prev.isConnected) requestAnimationFrame(() => prev.focus());
  }, []);

  const mcText = useCallback((lamports: string | bigint) => (usd ? fmtMc((Number(lamports) / 1e9) * solUsd!) : fmtLamports(BigInt(lamports), 1)), [usd, solUsd]);
  const label = useCallback((a: SimActor | undefined) => (a ? (byId.get(a.walletId)?.label ?? a.badge) : "N/D"), [byId]);
  const skipped = (r?.skipped ?? []).map((s) => {
    const a = sim.actors.get(s.id);
    return `La venta de ${label(a)} (${a?.badge ?? s.id}) no sale: ${SKIP_REASON[s.reason] ?? s.reason}.`;
  });

  const pointsKey = r ? JSON.stringify(r.points.map((p) => [p.id, p.at, p.mcLamports])) : "";
  // Al cambiar el plan o el modo de eje, reiniciar la reproducción para mostrar el plan completo limpio
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reinicio de reproducción al cambiar datos o eje
    setPlaying(false);
    setCursor(null);
  }, [pointsKey, axisMode]);

  // Modal accesible de verdad (<dialog>.showModal() deja inert todo el fondo, incluido «Lanzar»),
  // captura y devuelve foco y cierra con Escape sin propagar al asistente.
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!maximized || !dlg) return;
    if (!dlg.open) dlg.showModal();
    const restoreBtn = dlg.querySelector<HTMLElement>('button[aria-label="Restaurar gráfico simulado"]');
    restoreBtn?.focus();

    const onCancel = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        return;
      }
      if (e.key !== "Tab") return;
      const focusables = [...dlg.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    dlg.addEventListener("cancel", onCancel);
    dlg.addEventListener("keydown", onKeyDown);
    return () => {
      dlg.removeEventListener("cancel", onCancel);
      dlg.removeEventListener("keydown", onKeyDown);
      if (dlg.open) dlg.close();
    };
  }, [maximized, closeModal]);

  const points = useMemo(() => r?.points ?? [], [r]);
  const lastMs = points.length ? points[points.length - 1].at : 0;
  // Si en modo temporal todos los eventos caen en el mismo ms (p. ej. solo T+0), reproducir paso a paso
  const useStepPlayback = axisMode === "op" || lastMs === 0;

  useEffect(() => {
    if (!playing || points.length === 0) return;
    if (useStepPlayback) {
      const stepMs = Math.max(60, Math.round(700 / speed));
      const id = setInterval(() => {
        setCursor((c) => {
          const next = (c ?? 0) + 1;
          if (next >= points.length) {
            setPlaying(false);
            return null;
          }
          return next;
        });
      }, stepMs);
      return () => clearInterval(id);
    }
    let prev = performance.now();
    const id = setInterval(() => {
      const now = performance.now();
      const dt = Math.min(200, now - prev) * speed;
      prev = now;
      setCursor((c) => {
        const next = (c ?? 0) + dt;
        if (next >= lastMs) {
          setPlaying(false);
          return null;
        }
        return next;
      });
    }, 50);
    return () => clearInterval(id);
  }, [playing, speed, points.length, useStepPlayback, lastMs]);

  const visiblePoints = useMemo(() => {
    if (cursor === null) return points;
    if (useStepPlayback) return points.slice(0, Math.max(1, Math.min(points.length, Math.floor(cursor))));
    return points.filter((p) => p.at <= cursor);
  }, [points, cursor, useStepPlayback]);

  const togglePlay = () => {
    if (!points.length) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (cursor === null) setCursor(useStepPlayback ? 1 : 0);
    setPlaying(true);
  };

  const resetPlayback = () => {
    setPlaying(false);
    setCursor(null);
  };

  const renderCard = (isModal: boolean) => (
    <section
      aria-labelledby={isModal ? "plan-chart-modal-title" : "plan-chart-title"}
      className={`isle flex min-h-0 flex-col ${isModal ? "h-[min(calc(var(--vh100)-32px),760px)] w-[min(calc(100vw/var(--ui-zoom)-32px),1380px)] shadow-[var(--shadow-float)]" : fill ? "flex-auto" : ""}`}
    >
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-3 ${bare && !isModal ? "py-1.5" : "py-2"}`}>
        <h3 id={isModal ? "plan-chart-modal-title" : "plan-chart-title"} className={bare && !isModal ? "text-[13px] font-semibold" : "text-[14.5px] font-semibold tracking-[-0.015em]"}>
          {bare && !isModal ? "Simulación del plan" : "Gráfico simulado"}
        </h3>
        <span className="chip h-6 px-2 text-[11px]">Simulación · sin otros compradores</span>
        {!isModal && switcher}

        {/* Vista 1 s vs Por operación */}
        <div role="radiogroup" aria-label="Eje de la simulación" className="seg h-6 shrink-0">
          {(
            [
              ["time", "1 s"],
              ["op", "Por operación"],
            ] as [SimAxisMode, string][]
          ).map(([id, name]) => (
            <button key={id} type="button" role="radio" aria-checked={axisMode === id} onClick={() => setAxisMode(id)} className="h-5 px-2 text-[11px] font-medium">
              {name}
            </button>
          ))}
        </div>

        {/* Controles de reproducción */}
        {points.length > 0 && (
          <div className="flex items-center gap-1" role="group" aria-label="Reproducción de la simulación">
            <button type="button" onClick={togglePlay} className="mtab h-6 px-2 text-[11px]" aria-label={playing ? "Pausar simulación" : "Reproducir simulación"}>
              {playing ? <Pause className="size-3" aria-hidden /> : <Play className="size-3" aria-hidden />}
              {playing ? "Pausa" : "Reproducir"}
            </button>
            <button type="button" onClick={resetPlayback} disabled={!playing && cursor === null} className="mtab h-6 px-1.5 text-[11px] disabled:opacity-40" aria-label="Reiniciar simulación" title="Reiniciar simulación">
              <RotateCcw className="size-3" aria-hidden />
            </button>
            <div role="radiogroup" aria-label="Velocidad de reproducción" className="seg h-6">
              {SPEEDS.map((sp) => (
                <button key={sp} type="button" role="radio" aria-checked={speed === sp} onClick={() => setSpeed(sp)} className="num h-5 px-1.5 text-[10.5px] font-medium">
                  {sp}x
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="ml-auto flex items-center gap-3 text-[11.5px] text-muted">
          <span className="hidden items-center gap-2.5 xl:flex">
            {(["dev", "bundle", "snipe"] as const).map((t) => (
              <span key={t} className="flex items-center gap-1">
                <span aria-hidden className="size-2 rounded-full" style={{ background: COLOR[t] }} /> {ROLE_NAME[t]}
              </span>
            ))}
            <span className="flex items-center gap-1">
              <span aria-hidden className="size-2 rounded-full" style={{ background: COLOR.sell }} /> Venta
            </span>
          </span>
          <button
            type="button"
            onClick={() => (isModal ? closeModal() : openModal())}
            aria-label={isModal ? "Restaurar gráfico simulado" : "Maximizar gráfico simulado"}
            title={isModal ? "Restaurar (Esc)" : "Maximizar gráfico simulado"}
            className="mtab h-6 px-2 text-[11px]"
          >
            {isModal ? <Minimize2 className="size-3.5" aria-hidden /> : <Maximize2 className="size-3.5" aria-hidden />}
            <span className="sr-only sm:not-sr-only">{isModal ? "Restaurar" : "Maximizar"}</span>
          </button>
        </div>
      </div>

      <div className={`relative px-2 ${isModal || fill ? "min-h-[180px] flex-auto" : "h-[270px]"}`}>
        {sim.empty ? (
          <p className="grid h-full place-items-center px-4 text-center text-[13px] text-muted">Pon la wallet dev y el dev buy en el paso Wallets para simular el gráfico.</p>
        ) : state.status === "error" ? (
          <p className="grid h-full place-items-center px-4 text-center text-[13px] text-sell">{state.error}</p>
        ) : !r ? (
          <div aria-label="Simulando el plan" className="h-full animate-pulse rounded-[var(--radius-md)] bg-fill" />
        ) : (
          <Plot
            points={visiblePoints}
            allPoints={points}
            start={r.start.mcLamports}
            actors={sim.actors}
            label={label}
            mcText={mcText}
            usd={usd}
            solUsd={solUsd}
            stale={state.status === "loading"}
            axisMode={axisMode}
            playing={playing || cursor !== null}
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line px-3 py-1.5 text-[12px] text-muted">
        {r && (
          <>
            <span>
              {cursor !== null ? "Market cap actual:" : "Market cap al final:"}{" "}
              <span className="num text-fg">
                {visiblePoints.length ? mcText(visiblePoints[visiblePoints.length - 1].mcLamports) : mcText(r.start.mcLamports)}
              </span>
            </span>
            <span>
              Operaciones: <span className="num text-fg">{visiblePoints.length}/{points.length}</span>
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
        {(!bare || isModal) && <span className="ml-auto text-faint">{usd ? "Market cap en USD con el precio de SOL actual." : "Market cap en SOL (sin precio de SOL)."}</span>}
      </div>
    </section>
  );

  return (
    <>
      {renderCard(false)}
      {maximized && (
        <dialog
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="plan-chart-modal-title"
          onClick={(e) => {
            if (e.target === dialogRef.current) closeModal();
          }}
          className="m-auto max-h-none max-w-none overflow-visible border-0 bg-transparent p-0 text-fg backdrop:bg-black/75 backdrop:backdrop-blur-sm"
        >
          {renderCard(true)}
        </dialog>
      )}
    </>
  );
}

type CandleDatum = { time: UTCTimestamp; open: number; high: number; low: number; close: number } | { time: UTCTimestamp };

function Plot({
  points,
  allPoints,
  start,
  actors,
  label,
  mcText,
  usd,
  solUsd,
  stale,
  axisMode,
  playing,
}: {
  points: SimPoint[];
  allPoints: SimPoint[];
  start: string;
  actors: Map<string, SimActor>;
  label: (a: SimActor | undefined) => string;
  mcText: (l: string | bigint) => string;
  usd: boolean;
  solUsd: number | null;
  stale: boolean;
  axisMode: SimAxisMode;
  playing: boolean;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const spanRef = useRef<number>(0);
  const usdRef = useRef<boolean>(usd);
  const axisRef = useRef<SimAxisMode>(axisMode);
  const bySlot = useRef(new Map<number, SimBar>());
  const [hover, setHover] = useState<SimBar | null>(null);
  const [themeTick, setThemeTick] = useState(0);

  const val = useCallback((l: string) => (usd ? (Number(l) / 1e9) * solUsd! : Number(l) / 1e9), [usd, solUsd]);

  useEffect(() => {
    usdRef.current = usd;
    axisRef.current = axisMode;
  }, [usd, axisMode]);

  const bars = useMemo(
    () => (axisMode === "op" ? opsOf(points, val(start), val, actors) : secondsOf(points, val(start), val, actors)),
    [points, start, val, actors, axisMode],
  );
  const allBars = useMemo(
    () => (axisMode === "op" ? opsOf(allPoints, val(start), val, actors) : secondsOf(allPoints, val(start), val, actors)),
    [allPoints, start, val, actors, axisMode],
  );
  const dataSpan = useMemo(() => {
    if (!bars.length) return 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of bars) {
      if (b.low < lo) lo = b.low;
      if (b.high > hi) hi = b.high;
    }
    const r = computeAdaptivePriceRange(lo, hi);
    return Math.max(0, r.maxValue - r.minValue);
  }, [bars]);
  const fmtY = useCallback((v: number) => formatAxisValue(v, { metric: "mc", usd, span: dataSpan }), [usd, dataSpan]);
  const sig = JSON.stringify([points.map((p) => [p.id, p.at, p.mcLamports]), allPoints.length, start, usd, solUsd, axisMode]);

  const tickLabel = useCallback((slot: number) => {
    if (slot < 0) return "";
    if (axisRef.current === "op") return `#${slot + 1}`;
    return secLabel(slot);
  }, []);

  useEffect(() => {
    const host = el.current;
    if (!host) return;
    const c = createChart(
      host,
      chartOptions({
        rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.22 } },
        timeScale: {
          borderVisible: false,
          timeVisible: true,
          secondsVisible: true,
          rightOffset: 2,
          tickMarkFormatter: (t: Time) => tickLabel((t as number) - BASE),
        },
        localization: {
          priceFormatter: (p: number) => formatAxisValue(p, { metric: "mc", usd: usdRef.current, span: spanRef.current }),
          locale: "es-ES",
          timeFormatter: (t: Time) => {
            const slot = (t as number) - BASE;
            const b = bySlot.current.get(slot);
            return b ? b.label : tickLabel(slot);
          },
        },
        handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: { time: true, price: false }, axisDoubleClickReset: true },
      }),
    );

    const s = c.addSeries(CandlestickSeries, {
      ...candleColors(),
      priceLineVisible: false,
      lastValueVisible: true,
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const r = original();
        if (!r?.priceRange) return r;
        const range = computeAdaptivePriceRange(r.priceRange.minValue, r.priceRange.maxValue);
        spanRef.current = Math.max(0, range.maxValue - range.minValue);
        return { ...r, priceRange: range };
      },
    });
    const v = c.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });

    chart.current = c;
    candles.current = s;
    volume.current = v;
    markers.current = createSeriesMarkers(s, []);
    c.subscribeCrosshairMove((p) => setHover(p.time === undefined ? null : (bySlot.current.get((p.time as number) - BASE) ?? null)));

    const mo = new MutationObserver(() => {
      c.applyOptions(chartOptions());
      s.applyOptions(candleColors());
      setThemeTick((n) => n + 1);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: OBSERVED_APPEARANCE_ATTRS });

    return () => {
      mo.disconnect();
      c.remove();
      chart.current = candles.current = volume.current = markers.current = null;
    };
  }, [tickLabel]);

  // Pintar la simulación con espaciado limitado (nunca fitContent() con bloques gigantes)
  useEffect(() => {
    const c = chart.current;
    const s = candles.current;
    const v = volume.current;
    if (!c || !s || !v) return;

    bySlot.current = new Map(bars.map((x) => [x.slot, x]));
    const fullLastSlot = allBars.length ? allBars[allBars.length - 1].slot : 0;
    const data: CandleDatum[] = [];
    const vol: ({ time: UTCTimestamp; value: number; color: string } | { time: UTCTimestamp })[] = [];

    let dMin = Infinity;
    let dMax = -Infinity;
    for (const x of bars) {
      if (x.low < dMin) dMin = x.low;
      if (x.high > dMax) dMax = x.high;
    }
    if (dMin < Infinity) {
      const range = computeAdaptivePriceRange(dMin, dMax);
      spanRef.current = Math.max(0, range.maxValue - range.minValue);
    }

    for (let slot = -LEAD; slot <= fullLastSlot + TAIL; slot++) {
      const time = (BASE + slot) as UTCTimestamp;
      const x = bySlot.current.get(slot);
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

    const groups = new Map<string, { slot: number; kind: "buy" | "sell"; role: SimRole | undefined; n: number }>();
    for (const x of bars) {
      for (const e of x.events) {
        const k = `${x.slot}|${e.p.kind}|${e.a?.role}`;
        const g = groups.get(k) ?? { slot: x.slot, kind: e.p.kind, role: e.a?.role, n: 0 };
        g.n++;
        groups.set(k, g);
      }
    }
    const m: SeriesMarker<Time>[] = [...groups.values()]
      .sort((a, b) => a.slot - b.slot)
      .map((g) => ({
        time: (BASE + g.slot) as UTCTimestamp,
        position: g.kind === "buy" ? "belowBar" : "aboveBar",
        shape: g.kind === "buy" ? "arrowUp" : "arrowDown",
        color: css(g.kind === "sell" ? "--candle-down" : g.role === "dev" ? "--accent-a" : g.role === "bundle" ? "--accent-b" : "--candle-up"),
        text: markText(g.kind, g.role === "dev") + (g.n > 1 ? `×${g.n}` : ""),
        size: 0.9,
      }));
    markers.current?.setMarkers(m);

    const widthPx = c.timeScale().width() || el.current?.clientWidth || 640;
    const range = computeLimitedRange({
      total: data.length,
      widthPx,
      mode: "whole",
      targetSpacingPx: 13,
    });
    c.timeScale().setVisibleLogicalRange(range);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `sig` y `themeTick` capturan todos los cambios de datos y tema
  }, [sig, themeTick]);

  const last = bars[bars.length - 1];
  const shown = hover ?? (playing ? last : null);
  const summary = `Simulación del gráfico (${axisMode === "op" ? "por operación" : "velas de 1 segundo"}): ${points.length} operaciones, de ${fmtY(val(start))} a ${last ? fmtY(last.close) : fmtY(val(start))}.`;

  return (
    <div className={`absolute inset-0 transition-opacity ${stale ? "opacity-60" : ""}`}>
      <div ref={el} role="img" aria-label={summary} className="absolute inset-0 [zoom:calc(1/var(--ui-zoom))]" />
      <div aria-hidden className="pointer-events-none absolute top-1.5 right-20 left-3 z-10 flex flex-col gap-1 text-[12px] leading-snug">
        {shown ? (
          <>
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <span className="num font-semibold text-fg">{shown.label}</span>
              <span className="num text-muted">
                A <span className="text-fg">{fmtY(shown.open)}</span> · Máx <span className="text-fg">{fmtY(shown.high)}</span> · Mín <span className="text-fg">{fmtY(shown.low)}</span> · C{" "}
                <span style={{ color: shown.close >= shown.open ? "var(--candle-up)" : "var(--candle-down)" }}>{fmtY(shown.close)}</span>
              </span>
            </div>
            <div className="flex w-fit flex-wrap items-center gap-x-3 gap-y-0.5 rounded-[var(--radius-xs)] bg-surface-1/90 px-2 py-1 text-[11.5px] shadow-[0_0_0_1px_var(--border)]">
              {shown.events.map(({ p, a, mcAfter }) => (
                <span key={p.id} className="num inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full" style={{ background: p.kind === "sell" ? "var(--candle-down)" : COLOR[a?.role ?? "snipe"] }} />
                  <span className="font-medium text-fg">
                    {label(a)} {a ? `(${a.badge})` : ""}
                  </span>
                  <span className="text-muted">
                    {p.kind === "sell" ? `vende ${a?.pct ?? ""} % · ${fmtLamports(BigInt(p.lamports), 3)}` : `compra ${fmtLamports(BigInt(p.lamports), 3)}`}
                    {a?.mcUsd ? ` · objetivo ${fmtMc(a.mcUsd)}` : ""}
                  </span>
                  <span className="font-medium text-fg">MCap {fmtY(mcAfter)}</span>
                </span>
              ))}
            </div>
          </>
        ) : (
          <span className="text-faint">
            {axisMode === "op" ? "Vista por operación · pasa el ratón por una vela para ver wallet y market cap tras cada operación" : "Velas de 1 s · pasa el ratón por una vela o cambia a Por operación"}
          </span>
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
