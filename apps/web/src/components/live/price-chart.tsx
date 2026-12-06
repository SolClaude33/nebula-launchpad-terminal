"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LocateFixed } from "lucide-react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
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
import { lamToSol, useHourChange, useLive, type Trade } from "@/lib/live";
import { LiveNumber } from "@/components/live-number";
import { fmtSol, fmtUsd } from "@/lib/format";
import { uiZoom } from "@/lib/ui-zoom";

type Candle = { time: number; open: number; high: number; low: number; close: number };

const FRAMES = [
  { id: "5s", sec: 5 },
  { id: "15s", sec: 15 },
  { id: "1m", sec: 60 },
  { id: "5m", sec: 300 },
] as const;
type FrameId = (typeof FRAMES)[number]["id"];
/** Un token es «recién lanzado» mientras toda su historia quepa en estas posiciones: la escala llega hasta ahora. */
const FRESH_BARS = 90;
/** Posiciones mínimas a la vista: con pocas velas, estas no se estiran hasta parecer bloques. */
const MIN_SLOTS = 44;
/** Velas a la vista al abrir un token con mucha historia. */
const VIEW_BARS = 130;
/**
 * Alto mínimo de la escala de precios, como fracción del valor: sin esto, con poco movimiento (compras de céntimos
 * recién lanzado) la escala automática estira un 0,1 % hasta llenar el gráfico y las velas parecen saltos enormes.
 */
const MIN_SPAN = 0.1;
/** Una línea (entrada, objetivo de venta) entra en la escala si está como mucho a esta distancia de lo que se ve. */
const NEAR_UP = 1.6;
const NEAR_DOWN = 0.6;
/** Por debajo de este ancho de vela (px), las etiquetas de las operaciones propias se pisan: quedan solo las flechas. */
const LABEL_SPACING = 30;
/** El eje y la cruz en la hora local del equipo (lightweight-charts usa UTC por defecto). */
const clock = (t: Time, seconds: boolean) => new Date((t as number) * 1000).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });

/** Velas del market cap a partir de los trades indexados: cada vela abre donde cerró la anterior. */
function candlesOf(trades: Trade[], sec: number, toValue: (mcLamports: number) => number): Candle[] {
  const out: Candle[] = [];
  let prev: number | null = null;
  for (const t of trades) {
    const v = toValue(Number(t.mc));
    const time = Math.floor(t.ts / 1000 / sec) * sec;
    const last = out[out.length - 1];
    if (last && last.time === time) {
      last.high = Math.max(last.high, v);
      last.low = Math.min(last.low, v);
      last.close = v;
    } else if (last && time < last.time) {
      // un trade rezagado de una vela anterior: se aplica a la última sin reordenar
      last.high = Math.max(last.high, v);
      last.low = Math.min(last.low, v);
    } else {
      const open = prev ?? v;
      out.push({ time, open, close: v, high: Math.max(open, v), low: Math.min(open, v) });
    }
    prev = v;
  }
  return out;
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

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
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const [frame, setFrame] = useState<FrameId>("15s");
  const createdAt = useLive((s) => s.token?.createdAt ?? null);
  const symbol = useLive((s) => s.token?.symbol ?? s.info?.metadata?.symbol ?? "");
  const autoFrame = useRef(false);
  useEffect(() => {
    if (autoFrame.current || createdAt === null) return;
    autoFrame.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- se elige una sola vez al conocer la edad del token
    if (Date.now() - createdAt < 20 * 60_000) setFrame("5s");
  }, [createdAt]);
  const [hover, setHover] = useState<Candle | null>(null);
  const trades = useLive((s) => s.trades);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  const sec = FRAMES.find((f) => f.id === frame)!.sec;
  // En USD si hay precio de SOL; si no, en SOL
  const toValue = useMemo(() => (solUsd ? (mc: number) => lamToSol(mc) * solUsd : (mc: number) => lamToSol(mc)), [solUsd]);
  const fmtValue = useMemo(() => (solUsd ? (v: number) => fmtUsd(v) : (v: number) => fmtSol(v, 1)), [solUsd]);
  const data = useMemo(() => candlesOf(trades, sec, toValue), [trades, sec, toValue]);
  const ownTrades = useMemo(() => trades.filter((t) => t.own), [trades]);
  const { mc, chg: hourChg } = useHourChange();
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

  // La vista (qué tramo se ve) la coloca el gráfico SOLO al abrir, al cambiar de marco y mientras el operador no la
  // toque. En cuanto arrastra o hace zoom, manda él: nada la recoloca hasta que pulsa «Recentrar» o cambia de marco.
  const follow = useRef(true);
  const [moved, setMoved] = useState(false);
  // lo último pintado: para no repetir setData cuando el sondeo trae los mismos trades
  const painted = useRef({ sig: "", frame: null as FrameId | null, fresh: false, len: 0 });
  // la última colocación automática: se repite si cambia el tamaño del gráfico (ventana, divisor, barra lateral)
  const placed = useRef<{ total: number; fresh: boolean } | null>(null);
  // ¿caben las etiquetas de las operaciones propias junto a las flechas?
  const [roomy, setRoomy] = useState(true);

  /** Coloca la vista: `total` posiciones pintadas (velas + huecos). */
  const place = useCallback((total: number, isFresh: boolean) => {
    const ts = chart.current?.timeScale();
    if (!ts) return;
    placed.current = { total, fresh: isFresh };
    if (isFresh) ts.setVisibleLogicalRange({ from: -2.5, to: Math.max(MIN_SLOTS, total) + 1.5 });
    else ts.setVisibleLogicalRange({ from: total - Math.max(MIN_SLOTS, Math.min(total, VIEW_BARS)), to: total + 3.5 });
  }, []);

  // Crear el gráfico una vez
  useEffect(() => {
    const host = el.current;
    if (!host) return;
    const c = createChart(host, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--text-faint"), fontFamily: css("--font-inter") || "system-ui, sans-serif", fontSize: Math.round(12 * uiZoom()), attributionLogo: false },
      grid: { vertLines: { color: css("--grid-line") }, horzLines: { color: css("--grid-line") } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.14 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: true, rightOffset: 4, barSpacing: 10, maxBarSpacing: 34, minBarSpacing: 2, tickMarkFormatter: (t: Time) => clock(t, secRef.current < 60) },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: css("--border-strong"), labelBackgroundColor: css("--surface-3") }, horzLine: { color: css("--border-strong"), labelBackgroundColor: css("--surface-3") } },
      localization: { priceFormatter: (p: number) => fmtRef.current(p), locale: "es-ES", timeFormatter: (t: Time) => clock(t, true) },
    });
    const s = c.addSeries(CandlestickSeries, {
      upColor: css("--buy"),
      downColor: css("--sell"),
      borderVisible: false,
      wickUpColor: css("--buy"),
      wickDownColor: css("--sell"),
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
    chart.current = c;
    series.current = s;
    painted.current = { sig: "", frame: null, fresh: false, len: 0 }; // fuerza setData completo tras (re)montar
    lines.current = [];
    markers.current = createSeriesMarkers(s, []);
    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(s) as { open: number; high: number; low: number; close: number; time: number } | undefined;
      setHover(d ? { time: d.time, open: d.open, high: d.high, low: d.low, close: d.close } : null);
    });
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.to > r.from) setRoomy(c.timeScale().width() / (r.to - r.from) >= LABEL_SPACING);
    });

    // El operador movió la vista: rueda (zoom) o arrastre con el botón pulsado
    const take = () => {
      follow.current = false;
      setMoved(true);
    };
    const onMove = (e: PointerEvent) => e.buttons === 1 && take();
    host.addEventListener("wheel", take, { passive: true });
    host.addEventListener("pointermove", onMove);
    // Al cambiar de tamaño el gráfico conserva el ancho de vela, no el tramo: si la vista sigue siendo automática,
    // se vuelve a colocar para que no queden las velas descolgadas en mitad del hueco.
    const ro = new ResizeObserver(() => {
      const p = placed.current;
      if (p && follow.current) requestAnimationFrame(() => follow.current && place(p.total, p.fresh));
    });
    ro.observe(host);

    // Re-tematizar cuando cambia data-theme
    const mo = new MutationObserver(() => {
      c.applyOptions({
        layout: { textColor: css("--text-faint") },
        grid: { vertLines: { color: css("--grid-line") }, horzLines: { color: css("--grid-line") } },
      });
      s.applyOptions({ upColor: css("--buy"), downColor: css("--sell"), wickUpColor: css("--buy"), wickDownColor: css("--sell") });
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    return () => {
      mo.disconnect();
      ro.disconnect();
      host.removeEventListener("wheel", take);
      host.removeEventListener("pointermove", onMove);
      c.remove();
      chart.current = null;
      series.current = null;
    };
  }, [place]);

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
  const fresh = data.length > 0 && (nowSlot - data[0].time) / sec < FRESH_BARS;

  // Al cambiar de marco, la vista vuelve a ser automática
  const onFrame = (id: FrameId) => {
    follow.current = true;
    setMoved(false);
    setFrame(id);
  };

  // Datos: setData cuando cambia el conjunto (marco, unidad, velas nuevas de golpe, reloj de un token reciente) y
  // update incremental en vivo. La vista solo se toca si sigue siendo automática.
  useEffect(() => {
    const s = series.current;
    if (!s || data.length === 0) return;
    const toBar = (c: Candle) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close });
    const last = data[data.length - 1];
    const sig = `${frame}|${solUsd ? "usd" : "sol"}|${data.length}|${last.time}|${last.open}|${last.high}|${last.low}|${last.close}|${fresh ? nowSlot : ""}`;
    const was = painted.current;
    if (sig === was.sig) return;
    const reframed = was.frame !== frame || was.fresh !== fresh || was.len === 0;
    let total = data.length;
    if (fresh) {
      const gaps: { time: UTCTimestamp }[] = [];
      for (let t = last.time + sec; t <= nowSlot && gaps.length < FRESH_BARS; t += sec) gaps.push({ time: t as UTCTimestamp });
      s.setData([...data.map(toBar), ...gaps]);
      total += gaps.length;
    } else if (reframed || sig.split("|", 2).join("|") !== was.sig.split("|", 2).join("|") || Math.abs(data.length - was.len) > 1) {
      s.setData(data.map(toBar));
    } else {
      s.update(toBar(last));
    }
    // recién lanzado: la vista crece con el reloj; con historia: se coloca al abrir y luego el gráfico la arrastra solo
    if (follow.current && (fresh || reframed)) place(total, fresh);
    painted.current = { sig, frame, fresh, len: data.length };
  }, [data, frame, solUsd, fresh, nowSlot, sec, place]);

  const recenter = () => {
    follow.current = true;
    setMoved(false);
    const gaps = fresh ? Math.min(FRESH_BARS, Math.max(0, Math.round((nowSlot - data[data.length - 1].time) / sec))) : 0;
    place(data.length + gaps, fresh);
    series.current?.priceScale().applyOptions({ autoScale: true });
  };

  // Marcadores de operaciones propias
  useEffect(() => {
    // Agrupa por vela y lado: una orden multi-wallet es un solo marcador "C 0,35 ×7"
    const groups = new Map<string, { time: number; side: "buy" | "sell"; sol: number; n: number }>();
    for (const t of ownTrades) {
      const time = Math.floor(t.ts / 1000 / sec) * sec;
      const key = `${time}-${t.side}`;
      const g = groups.get(key) ?? { time, side: t.side, sol: 0, n: 0 };
      g.sol += lamToSol(t.lamports);
      g.n += 1;
      groups.set(key, g);
    }
    const list = [...groups.values()].sort((a, b) => a.time - b.time);
    const m: SeriesMarker<Time>[] = list.map((g, i) => ({
      time: g.time as UTCTimestamp,
      position: g.side === "buy" ? "belowBar" : "aboveBar",
      shape: g.side === "buy" ? "arrowUp" : "arrowDown",
      color: css(g.side === "buy" ? "--buy" : "--sell"),
      // con las velas apretadas las etiquetas se pisan: solo la lleva la última operación
      text: roomy || i === list.length - 1 ? `${g.side === "buy" ? "C" : "V"} ${g.sol.toLocaleString("es-ES", { maximumFractionDigits: 2 })}${g.n > 1 ? ` ×${g.n}` : ""}` : undefined,
      size: 1,
    }));
    markers.current?.setMarkers(m);
  }, [ownTrades, sec, roomy]);

  // Líneas horizontales: la entrada media propia y los objetivos de las ventas por market cap pendientes
  const targetsKey = targets.map((t) => `${t.mcUsd}:${t.title}`).join("|");
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    near.current = [...(entry !== null ? [entry] : []), ...(solUsd ? targets.map((t) => t.mcUsd) : [])];
    if (entry !== null) lines.current.push(s.createPriceLine({ price: entry, color: css("--text-muted"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: "Entrada" }));
    if (solUsd) for (const t of targets) lines.current.push(s.createPriceLine({ price: t.mcUsd, color: css("--sell"), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: t.title }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `targets` entra por su clave: el array es nuevo en cada sondeo
  }, [entry, targetsKey, !!solUsd]);

  const shown = hover ?? data[data.length - 1];
  const chg = shown ? ((shown.close - shown.open) / shown.open) * 100 : 0;

  return (
    <div className="flex h-full flex-col">
      {/* Cabecera: el market cap en grande con su variación (lo primero que se mira), y a la derecha la vela y el marco */}
      <div className="flex h-[54px] shrink-0 items-center gap-4 border-b border-line pr-2 pl-4">
        <div className="min-w-0 whitespace-nowrap">
          <p className="text-[11px] leading-none font-medium text-faint">
            <span className="font-semibold text-muted">{symbol ? `$${symbol}` : "Token"}</span> · market cap en {solUsd ? "USD" : "SOL"}
          </p>
          <p className="mt-[5px] flex items-center gap-2 leading-none">
            <span className="font-display text-[25px] leading-none">
              <LiveNumber value={mc} format={(x) => (solUsd ? fmtUsd(lamToSol(x) * solUsd, true) : fmtSol(lamToSol(x), 2))} />
            </span>
            {hourChg !== null && (
              <span className={`chip h-5 px-1.5 text-[11.5px] font-semibold ${hourChg >= 0 ? "chip-buy" : "chip-sell"}`}>
                {hourChg >= 0 ? "+" : "−"}
                {Math.abs(hourChg).toFixed(1).replace(".", ",")} % · 1 h
              </span>
            )}
          </p>
        </div>
        {shown && (
          <div className="num hidden items-center gap-2.5 text-[12px] whitespace-nowrap text-muted xl:flex" aria-live="off">
            <span>A <span className="text-fg">{fmtValue(shown.open)}</span></span>
            <span>M <span className="text-fg">{fmtValue(shown.high)}</span></span>
            <span>m <span className="text-fg">{fmtValue(shown.low)}</span></span>
            <span>C <span className="text-fg">{fmtValue(shown.close)}</span></span>
            <span className={chg >= 0 ? "text-buy" : "text-sell"}>{chg >= 0 ? "+" : ""}{chg.toFixed(2)} %</span>
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          {moved && data.length > 0 && (
            <button onClick={recenter} className="mtab px-2 py-1 text-[11.5px] text-accent" title="Volver a la vista automática (sigue el último trade)">
              <LocateFixed className="size-3.5" aria-hidden /> Recentrar
            </button>
          )}
          <div role="radiogroup" aria-label="Marco temporal" className="flex">
            {FRAMES.map((f) => (
              <button key={f.id} role="radio" aria-checked={frame === f.id} onClick={() => onFrame(f.id)} className="mtab num px-2 py-1 text-[11.5px] normal-case">
                {f.id}
              </button>
            ))}
          </div>
        </div>
      </div>
      {/* zoom inverso: dentro, un píxel de CSS es un píxel de pantalla, que es lo que espera la librería del gráfico */}
      <div ref={el} className="relative min-h-0 flex-1 [zoom:calc(1/var(--ui-zoom))]" aria-label="Gráfico de velas del market cap en vivo" role="img">
        {data.length === 0 && <p className="absolute inset-0 grid place-items-center text-[13px] text-muted">Aún no hay trades indexados de este token.</p>}
      </div>
    </div>
  );
}
