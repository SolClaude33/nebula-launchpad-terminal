"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleDot, LocateFixed } from "lucide-react";
import {
  CandlestickSeries,
  HistogramSeries,
  createChart,
  createSeriesMarkers,
  LineStyle,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { lamToSol, useLive } from "@/lib/live";
import { fmtSol, fmtUsd } from "@/lib/format";
import { candleColors, chartOptions, css, markText, volumeColor } from "@/lib/chart-theme";

import { candlesOf, type Candle } from "@/lib/live-candles";

const FRAMES = [
  { id: "Todo", sec: 0 },
  { id: "1s", sec: 1 },
  { id: "5s", sec: 5 },
  { id: "15s", sec: 15 },
  { id: "1m", sec: 60 },
  { id: "5m", sec: 300 },
] as const;
type FrameId = (typeof FRAMES)[number]["id"];
/** Un token es «recién lanzado» mientras toda su historia quepa en estas posiciones: la escala llega hasta ahora. */
const FRESH_BARS = 90;
/** En el marco de 1 s, 90 posiciones serían minuto y medio: ahí el reloj real se mantiene 3 minutos. */
const freshBarsOf = (sec: number) => (sec === 1 ? 180 : FRESH_BARS);
/** Posiciones mínimas a la vista: con pocas velas, estas no se estiran hasta parecer bloques. */
const MIN_SLOTS = 44;
/**
 * Alto mínimo de la escala de precios, como fracción del valor: sin esto, con poco movimiento (compras de céntimos
 * recién lanzado) la escala automática estira un 0,1 % hasta llenar el gráfico y las velas parecen saltos enormes.
 */
const MIN_SPAN = 0.1;
/** Una línea (entrada, objetivo de venta) entra en la escala si está como mucho a esta distancia de lo que se ve. */
const NEAR_UP = 1.6;
const NEAR_DOWN = 0.6;
/** Por debajo de este ancho de vela (px), las letras de las burbujas se pisan: solo la lleva la última. */
const LABEL_SPACING = 14;
/** El eje y la cruz en la hora local del equipo (lightweight-charts usa UTC por defecto). */
const clock = (t: Time, seconds: boolean) => new Date((t as number) * 1000).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });

/** «Todo» conserva el detalle disponible y agrupa la historia larga en velas legibles. */
function wholeFrame(start: number, end: number, count: number) {
  if (count <= 180) return 1;
  const step = (end - start) / 180;
  return [1, 5, 15, 60, 300, 900, 3600, 14400, 86400].find((v) => v >= step) ?? Math.ceil(step / 86400) * 86400;
}

const intervalLabel = (s: number) => s < 60 ? s + "s" : s < 3600 ? s / 60 + "m" : s < 86400 ? s / 3600 + "h" : s / 86400 + "d";

/** Venta programada del lanzamiento, tal como llega en su vista (`lib/launch-run.ts`). */
type PlannedSell = { mcUsd?: number | null; pct: number; status: string };

/**
 * `sells`: las ventas programadas del lanzamiento propio; las pendientes por market cap se dibujan como líneas en su
 * objetivo (solo con el eje en USD).
 */
export function PriceChart({ sells }: { sells?: PlannedSell[] }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const [bubbles, setBubbles] = useState(true);
  const creator = useLive((s) => s.token?.devAddress ?? s.info?.creator ?? null);
  const mint = useLive((s) => s.mint);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const [frame, setFrame] = useState<FrameId>("Todo");
  const seconds = useLive((s) => s.seconds);
  const history = useLive((s) => s.history ? "loading" : s.feed?.history);
  const symbol = useLive((s) => s.token?.symbol ?? s.info?.metadata?.symbol ?? "");
  const [lockedSec, lockSec] = useState<number | null>(null);
  const [hover, setHover] = useState<Candle | null>(null);
  const trades = useLive((s) => s.trades);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const sec = lockedSec ?? (FRAMES.find((f) => f.id === frame)!.sec || wholeFrame(seconds[0]?.time ?? 0, seconds.at(-1)?.time ?? 0, seconds.length));
  // En USD si hay precio de SOL; si no, en SOL
  const toValue = useMemo(() => (solUsd ? (mc: number) => lamToSol(mc) * solUsd : (mc: number) => lamToSol(mc)), [solUsd]);
  const fmtValue = useMemo(() => (solUsd ? (v: number) => fmtUsd(v) : (v: number) => fmtSol(v, 1)), [solUsd]);
  const data = useMemo(() => candlesOf(seconds, sec, toValue), [seconds, sec, toValue]);
  const ownTrades = useMemo(() => trades.filter((t) => t.own), [trades]);
  // Entrada media de las wallets propias (market cap de sus compras, ponderado por SOL), mientras quede posición
  const holding = useLive((s) => !!s.position?.items.some((w) => w.tokens !== "0"));
  const entry = useMemo(() => {
    if (!holding) return null;
    let sum = 0;
    let weight = 0;
    for (const t of ownTrades) {
      if (t.side !== "buy") continue;
      const l = Number(t.lamports);
      sum += Number(t.mc) * l;
      weight += l;
    }
    return weight > 0 ? toValue(sum / weight) : null;
  }, [holding, ownTrades, toValue]);
  // Venta media propia (market cap de las ventas, ponderado por SOL) y el máximo histórico indexado
  const exit = useMemo(() => {
    let sum = 0;
    let weight = 0;
    for (const t of ownTrades) {
      if (t.side !== "sell") continue;
      const l = Number(t.lamports);
      sum += Number(t.mc) * l;
      weight += l;
    }
    return weight > 0 ? toValue(sum / weight) : null;
  }, [ownTrades, toValue]);
  const ath = useMemo(() => {
    let m = 0;
    for (const bar of seconds) m = Math.max(m, bar.high);
    return m > 0 ? toValue(m) : null;
  }, [seconds, toValue]);
  // Objetivos de las ventas por market cap aún pendientes, agrupados por valor
  const targets = useMemo(() => {
    const by = new Map<number, { n: number; pct: number }>();
    for (const s of sells ?? []) {
      if (s.status !== "PENDING" || !s.mcUsd) continue;
      const g = by.get(s.mcUsd) ?? { n: 0, pct: s.pct };
      g.n += 1;
      by.set(s.mcUsd, g);
    }
    return [...by.entries()].map(([mcUsd, g]) => ({ mcUsd, title: g.n > 1 ? `Venta · ${g.n} wallets` : `Venta ${g.pct} %` }));
  }, [sells]);
  const lines = useRef<IPriceLine[]>([]);
  // valores de las líneas dibujadas, para la escala automática
  const near = useRef<number[]>([]);
  const fmtRef = useRef(fmtValue);
  // el eje enseña los segundos en los marcos de menos de un minuto (si no, varias marcas dicen la misma hora)
  const secRef = useRef(sec);
  useEffect(() => {
    fmtRef.current = fmtValue;
    secRef.current = sec;
  }, [fmtValue, sec]);

  // La vista (qué tramo se ve) la coloca el gráfico SOLO al abrir, al cambiar de marco o al pulsar «Recentrar».
  // En cuanto el operador arrastra o hace zoom, manda él: nada la recoloca ni aunque entren trades, cambie SOL/USD o cargue historial.
  const follow = useRef(true);
  const [moved, setMoved] = useState(false);
  // lo último pintado: para no repetir setData cuando el sondeo trae los mismos trades ni recentrar sin motivo
  const painted = useRef<{ mint: string | null; data: Candle[]; frame: FrameId; fresh: boolean; now: number; sec: number; total: number; lastTime: number } | null>(null);
  // ¿caben las etiquetas de las operaciones propias junto a las flechas?
  const [roomy, setRoomy] = useState(true);

  /** Coloca la vista inicial: `total` posiciones pintadas (velas + huecos). */
  const place = useCallback((total: number, isFresh: boolean, isWhole: boolean) => {
    const ts = chart.current?.timeScale();
    if (!ts) return;
    if (isFresh) ts.setVisibleLogicalRange({ from: -2.5, to: Math.max(MIN_SLOTS, total) + 1.5 });
    else if (isWhole) ts.setVisibleLogicalRange({ from: -2.5, to: Math.max(MIN_SLOTS, total) + 3.5 });
    else {
      const span = Math.max(MIN_SLOTS, Math.min(total, 90));
      ts.setVisibleLogicalRange({ from: total - span - 1.5, to: total + 3.5 });
    }
  }, []);

  // Al cambiar de token, volver a vista automática limpia
  useEffect(() => {
    follow.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reinicio de estado visual al cambiar de mint
    setMoved(false);
    lockSec(null);
    painted.current = null;
  }, [mint]);

  // Crear el gráfico una vez
  useEffect(() => {
    const host = el.current;
    if (!host) return;
    const c = createChart(
      host,
      chartOptions({
        timeScale: { borderVisible: false, timeVisible: true, secondsVisible: true, rightOffset: 4, barSpacing: 10, maxBarSpacing: 34, minBarSpacing: 0.001, tickMarkFormatter: (t: Time, kind: number) => kind <= 2 || secRef.current >= 86400 ? new Date(Number(t) * 1000).toLocaleDateString("es-ES", { day: "numeric", month: "short" }) : clock(t, secRef.current < 60) },
        localization: { priceFormatter: (p: number) => fmtRef.current(p), locale: "es-ES", timeFormatter: (t: Time) => new Date(Number(t) * 1000).toLocaleDateString("es-ES") + " " + clock(t, true) },
      }),
    );
    const s = c.addSeries(CandlestickSeries, {
      ...candleColors(),
      priceLineColor: css("--pick"),
      priceLineStyle: 2,
      // escala automática con un alto mínimo (MIN_SPAN) centrado en lo que se ve
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const r = original();
        if (!r?.priceRange) return r;
        const { minValue, maxValue } = r.priceRange;
        const mid = (minValue + maxValue) / 2;
        const half = Math.max((maxValue - minValue) / 2, (Math.abs(mid) * MIN_SPAN) / 2);
        let lo = mid - half;
        let hi = mid + half;
        // las líneas (entrada, ventas por market cap) que quedan cerca entran en la escala: se ve cuánto falta
        for (const v of near.current) {
          if (v > hi && v <= hi * NEAR_UP) hi = v * 1.02;
          else if (v < lo && v >= lo * NEAR_DOWN) lo = v * 0.98;
        }
        return { ...r, priceRange: { minValue: lo, maxValue: hi } };
      },
    });
    // volumen en el pie, en su propia escala
    const vol = c.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    chart.current = c;
    series.current = s;
    volume.current = vol;
    painted.current = null; // fuerza setData completo tras (re)montar
    lines.current = [];
    markers.current = createSeriesMarkers(s, []);
    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(s) as { open: number; high: number; low: number; close: number; time: number } | undefined;
      const v = p.seriesData.get(vol) as { value?: number } | undefined;
      setHover(d ? { time: d.time, open: d.open, high: d.high, low: d.low, close: d.close, vol: v?.value ?? 0 } : null);
    });
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.to > r.from) {
        setRoomy(c.timeScale().width() / (r.to - r.from) >= LABEL_SPACING);
        host.dataset.range = `${r.from.toFixed(2)},${r.to.toFixed(2)}`;
      }
    });

    // El operador movió la vista: rueda (zoom), arrastre con botón pulsado o gesto táctil (capture: true para no perder eventos del lienzo)
    const take = () => {
      if (!follow.current) return;
      follow.current = false;
      lockSec(secRef.current);
      setMoved(true);
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons !== 0) take();
    };
    host.addEventListener("wheel", take, { passive: true, capture: true });
    host.addEventListener("pointermove", onMove, { capture: true });
    host.addEventListener("touchmove", take, { passive: true, capture: true });

    // Re-tematizar cuando cambia data-theme
    const mo = new MutationObserver(() => {
      c.applyOptions(chartOptions());
      s.applyOptions(candleColors());
      painted.current = null; // repinta el volumen con los colores nuevos
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    return () => {
      mo.disconnect();
      host.removeEventListener("wheel", take, { capture: true });
      host.removeEventListener("pointermove", onMove, { capture: true });
      host.removeEventListener("touchmove", take, { capture: true });
      c.remove();
      chart.current = null;
      series.current = null;
      volume.current = null;
    };
  }, []);

  // El reloj de la escala: la posición de «ahora» en el marco elegido. Solo cambia cuando empieza una vela nueva.
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  const nowSlot = Math.floor(nowSec / sec) * sec;
  // Token recién lanzado: toda su historia cabe en FRESH_BARS posiciones. La escala llega hasta «ahora» con huecos
  // en blanco y avanza sola, así las velas salen en su momento real y el gráfico se llena de izquierda a derecha.
  // Un token viejo con pocos trades NO es reciente: sus velas van seguidas, pegadas a la derecha.
  const freshBars = freshBarsOf(sec);
  const fresh = data.length > 0 && (nowSlot - data[0].time) / sec < freshBars;

  // Al cambiar de marco, la vista vuelve a ser automática
  const onFrame = (id: FrameId) => {
    follow.current = true;
    setMoved(false);
    lockSec(null);
    setFrame(id);
  };

  // Datos: setData solo al abrir/cambiar marco/unidad/historial y update incremental en vivo.
  // Nunca recentra automáticamente tras la colocación inicial: preserva el rango lógico del usuario en cualquier setData.
  useEffect(() => {
    const s = series.current;
    if (!s || data.length === 0) return;
    const v = volume.current;
    const scale = chart.current?.timeScale();
    const toBar = (c: Candle) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close });
    const [up, down] = [volumeColor("buy"), volumeColor("sell")];
    const toVol = (c: Candle) => ({ time: c.time as UTCTimestamp, value: c.vol, color: c.close >= c.open ? up : down });
    const last = data[data.length - 1];
    const was = painted.current;
    const reframed = !was || was.mint !== mint || was.frame !== frame || was.sec !== sec;
    if (!reframed && was.data === data) {
      // Solo avanzó el reloj (nowSlot) en un token recién lanzado: si el usuario movió el gráfico no tocar nada;
      // si sigue en automático, añadir el hueco nuevo con update() incremental (sin setData ni recentrar).
      if (!fresh || !follow.current || nowSlot <= was.now) return;
      let added = 0;
      let lastTime = was.lastTime;
      for (let t = Math.max(last.time, was.lastTime) + sec; t <= nowSlot && was.total + added < data.length + freshBars; t += sec) {
        s.update({ time: t as UTCTimestamp });
        v?.update({ time: t as UTCTimestamp });
        lastTime = t;
        added++;
      }
      if (added > 0) painted.current = { ...was, now: nowSlot, total: was.total + added, lastTime };
      return;
    }

    const previous = was?.data ?? [];
    const canAppend =
      !reframed &&
      data.length >= previous.length &&
      data.length <= previous.length + 1 &&
      last.time >= (was?.lastTime ?? 0) &&
      previous.every((b, i) => {
        const next = data[i];
        return (
          b.time === next.time &&
          (i === data.length - 1 ||
            (b.open === next.open && b.high === next.high && b.low === next.low && b.close === next.close && b.vol === next.vol))
        );
      });

    if (canAppend) {
      s.update(toBar(last));
      v?.update(toVol(last));
      const newTotal = last.time > was!.lastTime ? was!.total + 1 : was!.total;
      painted.current = { mint, data, frame, fresh, now: nowSlot, sec, total: newTotal, lastTime: Math.max(was!.lastTime, last.time) };
      return;
    }

    const prevLogical = scale ? scale.getVisibleLogicalRange() : null;
    const gaps: { time: UTCTimestamp }[] = [];
    if (fresh) for (let t = last.time + sec; t <= nowSlot && gaps.length < freshBars; t += sec) gaps.push({ time: t as UTCTimestamp });
    const total = data.length + gaps.length;
    const lastTime = gaps.length > 0 ? Number(gaps[gaps.length - 1].time) : last.time;
    s.setData([...data.map(toBar), ...gaps]);
    v?.setData([...data.map(toVol), ...gaps]);

    const prepended = !reframed && previous.length > 0 && data[0].time < previous[0].time;
    if (reframed && follow.current) {
      place(total, fresh, frame === "Todo");
    } else if (prepended && frame === "Todo" && follow.current) {
      place(total, fresh, true);
    } else if (prevLogical && scale) {
      if (prepended) {
        const shift = Math.max(0, data.findIndex((b) => b.time >= previous[0].time));
        scale.setVisibleLogicalRange({ from: prevLogical.from + shift, to: prevLogical.to + shift });
      } else if (!follow.current) {
        scale.setVisibleLogicalRange(prevLogical);
      } else {
        const delta = total - (was?.total ?? total);
        const atRightEdge = prevLogical.to >= (was?.total ?? total) - 1.5;
        scale.setVisibleLogicalRange(
          delta > 0 && atRightEdge ? { from: prevLogical.from + delta, to: prevLogical.to + delta } : prevLogical,
        );
      }
    }
    painted.current = { mint, data, frame, fresh, now: nowSlot, sec, total, lastTime };
  }, [mint, data, frame, solUsd, fresh, freshBars, nowSlot, sec, place]);

  const recenter = () => {
    follow.current = true;
    setMoved(false);
    lockSec(null);
    const gaps = fresh ? Math.min(freshBars, Math.max(0, Math.round((nowSlot - data[data.length - 1].time) / sec))) : 0;
    place(data.length + gaps, fresh, frame === "Todo");
    series.current?.priceScale().applyOptions({ autoScale: true });
  };

  // Burbujas: las operaciones propias (B/S) y las de la dev, la creadora del token (DB/DS)
  const marked = useMemo(() => trades.filter((t) => t.own || (creator && t.user === creator)), [trades, creator]);
  useEffect(() => {
    if (!bubbles) {
      markers.current?.setMarkers([]);
      return;
    }
    // Agrupa por vela, lado y si es la dev: una orden multi-wallet es una sola burbuja «B×7»
    const groups = new Map<string, { time: number; side: "buy" | "sell"; dev: boolean; sol: number; n: number }>();
    for (const t of marked) {
      const time = Math.floor(t.ts / 1000 / sec) * sec;
      const dev = !!creator && t.user === creator;
      const key = `${time}-${t.side}-${dev}`;
      const g = groups.get(key) ?? { time, side: t.side, dev, sol: 0, n: 0 };
      g.sol += lamToSol(t.lamports);
      g.n += 1;
      groups.set(key, g);
    }
    const list = [...groups.values()].sort((a, b) => a.time - b.time);
    const m: SeriesMarker<Time>[] = list.map((g, i) => ({
      time: g.time as UTCTimestamp,
      position: g.side === "buy" ? "belowBar" : "aboveBar",
      shape: "circle",
      color: css(g.side === "buy" ? "--buy" : "--sell"),
      // con las velas apretadas las letras se pisan: solo la lleva la última burbuja
      text: roomy || i === list.length - 1 ? `${markText(g.side, g.dev)}${g.n > 1 ? `×${g.n}` : ""}` : undefined,
      size: 1.3,
    }));
    markers.current?.setMarkers(m);
  }, [marked, sec, roomy, bubbles, creator]);

  // Líneas horizontales: la entrada media propia y los objetivos de las ventas por market cap pendientes
  const targetsKey = targets.map((t) => `${t.mcUsd}:${t.title}`).join("|");
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    near.current = [...[entry, exit, ath].filter((v): v is number => v !== null), ...(solUsd ? targets.map((t) => t.mcUsd) : [])];
    if (ath !== null) lines.current.push(s.createPriceLine({ price: ath, color: css("--text-faint"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "ATH" }));
    if (entry !== null) lines.current.push(s.createPriceLine({ price: entry, color: css("--buy"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Compra media" }));
    if (exit !== null) lines.current.push(s.createPriceLine({ price: exit, color: css("--sell"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Venta media" }));
    if (solUsd) for (const t of targets) lines.current.push(s.createPriceLine({ price: t.mcUsd, color: css("--sell"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: t.title }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `targets` entra por su clave: el array es nuevo en cada sondeo
  }, [entry, exit, ath, targetsKey, !!solUsd]);

  const shown = hover ?? data[data.length - 1];
  const chg = shown ? ((shown.close - shown.open) / shown.open) * 100 : 0;

  return (
    <div className="flex h-full flex-col">
      {/* Barra de herramientas: marco a la izquierda; burbujas y recentrar a la derecha (el market cap va en la barra del token) */}
      <div className="@container flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <div role="radiogroup" aria-label="Marco temporal" className="flex">
          {FRAMES.map((f) => (
            <button key={f.id} role="radio" aria-checked={frame === f.id} onClick={() => onFrame(f.id)} className="mtab num px-1.5 py-1 text-[11.5px] normal-case @[440px]:px-2">
              {f.id}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {history && history !== "ready" && (
            <span role="status" className="flex items-center gap-1 text-[11px] text-muted" title={history === "retrying" ? "Historial incompleto. Reintentando…" : "Cargando historial…"}>
              <span className={`size-1.5 animate-pulse rounded-full ${history === "retrying" ? "bg-warn" : "bg-pick"}`} />
              <span className="sr-only @[580px]:not-sr-only">{history === "retrying" ? "Reintentando historial…" : "Cargando historial…"}</span>
            </span>
          )}
          {moved && data.length > 0 && (
            <button onClick={recenter} className="mtab px-2 py-1 text-[11.5px] text-accent" title="Volver a la vista automática (sigue el último trade)">
              <LocateFixed className="size-3.5" aria-hidden /> <span className="sr-only @[490px]:not-sr-only">Recentrar</span>
            </button>
          )}
          <button onClick={() => setBubbles((b) => !b)} aria-pressed={bubbles} className="mtab px-2 py-1 text-[11.5px]" title="Burbujas de tus operaciones (B/S) y de la dev (DB/DS)">
            <CircleDot className="size-3.5" aria-hidden /> <span className="sr-only @[420px]:not-sr-only">Burbujas</span>
          </button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {/* zoom inverso: dentro, un píxel de CSS es un píxel de pantalla, que es lo que espera la librería del gráfico */}
        <div ref={el} className="absolute inset-0 [zoom:calc(1/var(--ui-zoom))]" aria-label="Gráfico de velas del market cap en vivo" role="img" />
        {data.length === 0 && <p className="absolute inset-0 grid place-items-center text-[13px] text-muted">{history === "loading" ? "Cargando historial…" : "Aún no hay trades indexados de este token."}</p>}
        {/* Leyenda de la vela (la del cursor o la última), como en los terminales: marco, OHLC, variación y volumen */}
        {shown && (
          <div aria-live="off" className="num pointer-events-none absolute top-2 right-20 left-3 z-10 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[12px] whitespace-nowrap text-muted">
            <span className="font-semibold text-fg">{symbol ? `${symbol}/${solUsd ? "USD" : "SOL"}` : "Market cap"}</span>
            <span>Market cap · {intervalLabel(sec)}</span>
            <span>
              A <span className={chg >= 0 ? "text-buy" : "text-sell"}>{fmtValue(shown.open)}</span>
            </span>
            <span>
              M <span className={chg >= 0 ? "text-buy" : "text-sell"}>{fmtValue(shown.high)}</span>
            </span>
            <span>
              m <span className={chg >= 0 ? "text-buy" : "text-sell"}>{fmtValue(shown.low)}</span>
            </span>
            <span>
              C <span className={chg >= 0 ? "text-buy" : "text-sell"}>{fmtValue(shown.close)}</span>
            </span>
            <span className={chg >= 0 ? "text-buy" : "text-sell"}>
              {chg >= 0 ? "+" : ""}
              {chg.toFixed(2).replace(".", ",")} %
            </span>
            <span>Vol {fmtSol(shown.vol, 2)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
