"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleDot, LocateFixed, Maximize2, Minimize2 } from "lucide-react";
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
  type LogicalRange,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { lamToSol, useLive } from "@/lib/live";
import { fmtSol } from "@/lib/format";
import { useAppearance } from "@/lib/appearance";
import {
  OBSERVED_APPEARANCE_ATTRS,
  computeAdaptivePriceRange,
  computeSeriesPriceFormat,
  css,
  formatAxisValue,
  markText,
} from "@/lib/chart-theme";
import {
  canShowAxisLabel,
  computeLiveRange,
  formatLiveAxisValue,
  liveCandleColors,
  liveCandlePalette,
  liveChartOptions,
  liveRefLineColor,
  liveVolumeColor,
} from "@/lib/live-chart-theme";
import { LIVE_FRAMES, candlesOf, defaultLiveFrame, mcToValue, type Candle, type ChartMetric, type LiveFrameId } from "@/lib/live-candles";

const FRESH_BARS = 90;
const freshBarsOf = (sec: number) => (sec === 1 ? 180 : FRESH_BARS);
const MARKER_LABEL_MIN_SPACING = 6.2;
const clock = (t: Time, seconds: boolean) => new Date((t as number) * 1000).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });

function wholeFrame(start: number, end: number, count: number) {
  if (count <= 360) return 1;
  const step = (end - start) / 360;
  return [1, 5, 15, 60, 300, 900, 3600, 14400, 86400].find((v) => v >= step) ?? Math.ceil(step / 86400) * 86400;
}

const intervalLabel = (s: number) => (s < 60 ? s + "s" : s < 3600 ? s / 60 + "m" : s < 86400 ? s / 3600 + "h" : s / 86400 + "d");

type PlannedSell = { mcUsd?: number | null; pct: number; status: string };
type MarkGroup = { time: number; side: "buy" | "sell"; dev: boolean; sol: number; n: number; wallets: string[] };

export function PriceChart({
  sells,
  maximized = false,
  onToggleMaximize,
  layoutSlot,
}: {
  sells?: PlannedSell[];
  maximized?: boolean;
  onToggleMaximize?: () => void;
  layoutSlot?: React.ReactNode;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  const prefFrame = useAppearance((a) => a.prefs.chartFrame);
  const prefMarkers = useAppearance((a) => a.prefs.chartMarkers);
  const [bubblesOverride, setBubblesOverride] = useState<boolean | null>(null);
  const bubbles = bubblesOverride ?? prefMarkers;

  const [metric, setMetric] = useState<ChartMetric>("mc");
  const creator = useLive((s) => s.token?.devAddress ?? s.info?.creator ?? null);
  const mint = useLive((s) => s.mint);
  const createdAt = useLive((s) => s.token?.createdAt ?? null);
  const supplyRaw = useLive((s) => s.info?.supply ?? null);
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const seconds = useLive((s) => s.seconds);
  const history = useLive((s) => (s.history ? "loading" : s.feed?.history));
  const symbol = useLive((s) => s.token?.symbol ?? s.info?.metadata?.symbol ?? "");
  const trades = useLive((s) => s.trades);
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);

  const supplyTokens = useMemo(() => {
    if (!supplyRaw) return 0;
    const n = Number(supplyRaw) / 10 ** decimals;
    return Number.isFinite(n) && n > 0 ? n : 0;
  }, [supplyRaw, decimals]);
  const canPrice = supplyTokens > 0;
  const effectiveMetric: ChartMetric = metric === "price" && !canPrice ? "mc" : metric;
  const missingSupplyForPrice = metric === "price" && !canPrice;

  const [frame, setFrame] = useState<LiveFrameId>(() =>
    defaultLiveFrame({ pref: prefFrame, createdAt, firstSecond: seconds[0]?.time ?? null }),
  );
  const frameChosenByUser = useRef(false);
  const autoResolvedForMint = useRef<string | null>(null);

  // Al cambiar de token o llegar la edad del token por primera vez, elegir 1 s (nuevo) o 15 s (anterior)
  useEffect(() => {
    frameChosenByUser.current = false;
    autoResolvedForMint.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reinicio de marco al cambiar de mint o preferencia
    setFrame(defaultLiveFrame({ pref: prefFrame, createdAt: null, firstSecond: null }));
    setBubblesOverride(null);
  }, [mint, prefFrame]);

  useEffect(() => {
    if (frameChosenByUser.current || prefFrame !== "auto") return;
    const originReady = createdAt !== null || seconds.length > 0;
    if (!originReady || autoResolvedForMint.current === mint) return;
    autoResolvedForMint.current = mint;
    const chosen = defaultLiveFrame({ pref: "auto", createdAt, firstSecond: seconds[0]?.time ?? null });
    setFrame(chosen);
  }, [mint, prefFrame, createdAt, seconds]);

  const [lockedSec, lockSec] = useState<number | null>(null);
  const [hover, setHover] = useState<Candle | null>(null);
  const [themeTick, setThemeTick] = useState(0);
  const [palette, setPalette] = useState<{ up: string; down: string }>({ up: "var(--candle-up)", down: "var(--candle-down)" });

  const sec = lockedSec ?? (LIVE_FRAMES.find((f) => f.id === frame)!.sec || wholeFrame(seconds[0]?.time ?? 0, seconds.at(-1)?.time ?? 0, seconds.length));
  const toValue = useCallback((mc: number) => mcToValue(mc, { metric: effectiveMetric, solUsd, supplyTokens }), [effectiveMetric, solUsd, supplyTokens]);
  const data = useMemo(() => (missingSupplyForPrice ? [] : candlesOf(seconds, sec, toValue)), [missingSupplyForPrice, seconds, sec, toValue]);

  const dataSpan = useMemo(() => {
    if (!data.length) return 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const c of data) {
      if (c.low < lo) lo = c.low;
      if (c.high > hi) hi = c.high;
    }
    const r = computeAdaptivePriceRange(lo, hi);
    return Math.max(0, r.maxValue - r.minValue);
  }, [data]);

  const spanRef = useRef<number>(0);
  const metricRef = useRef<ChartMetric>(metric);
  const usdRef = useRef<boolean>(!!solUsd);
  const secRef = useRef<number>(sec);

  const fmtValue = useCallback(
    (v: number) => formatAxisValue(v, { metric: effectiveMetric, usd: !!solUsd, span: dataSpan }),
    [effectiveMetric, solUsd, dataSpan],
  );

  useEffect(() => {
    metricRef.current = effectiveMetric;
    usdRef.current = !!solUsd;
    secRef.current = sec;
  }, [effectiveMetric, solUsd, sec]);

  const ownTrades = useMemo(() => trades.filter((t) => t.own), [trades]);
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

  const targets = useMemo(() => {
    if (missingSupplyForPrice) return [];
    const by = new Map<number, { n: number; pct: number }>();
    for (const s of sells ?? []) {
      if (s.status !== "PENDING" || !s.mcUsd) continue;
      const g = by.get(s.mcUsd) ?? { n: 0, pct: s.pct };
      g.n += 1;
      by.set(s.mcUsd, g);
    }
    return [...by.entries()].map(([mcUsd, g]) => ({
      price: effectiveMetric === "price" && supplyTokens > 0 ? mcUsd / supplyTokens : mcUsd,
      title: g.n > 1 ? `Venta · ${g.n} wallets` : `Venta ${g.pct} %`,
    }));
  }, [sells, effectiveMetric, supplyTokens, missingSupplyForPrice]);

  const lines = useRef<IPriceLine[]>([]);
  const near = useRef<number[]>([]);
  const follow = useRef(true);
  const savedRange = useRef<LogicalRange | null>(null);
  const [moved, setMoved] = useState(false);
  const painted = useRef<{
    mint: string | null;
    data: Candle[];
    frame: LiveFrameId;
    metric: ChartMetric;
    fresh: boolean;
    now: number;
    sec: number;
    total: number;
    lastTime: number;
  } | null>(null);
  const [roomy, setRoomy] = useState(true);

  const place = useCallback((dataCount: number, total: number, isFresh: boolean, isWhole: boolean) => {
    const ts = chart.current?.timeScale();
    if (!ts) return;
    const widthPx = ts.width() || el.current?.clientWidth || 840;
    const range = computeLiveRange({
      dataCount,
      total,
      widthPx,
      mode: isFresh ? "fresh" : isWhole ? "whole" : "recent",
    });
    ts.setVisibleLogicalRange(range);
  }, []);

  useEffect(() => {
    follow.current = true;
    savedRange.current = null;
    chart.current?.timeScale().applyOptions({ lockVisibleTimeRangeOnResize: false });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reinicio visual al cambiar de mint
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
      liveChartOptions({
        timeScale: {
          timeVisible: true,
          secondsVisible: true,
          rightOffset: 6,
          tickMarkFormatter: (t: Time, kind: number) =>
            kind <= 2 || secRef.current >= 86400
              ? new Date(Number(t) * 1000).toLocaleDateString("es-ES", { day: "numeric", month: "short" })
              : clock(t, secRef.current < 60),
        },
        localization: {
          priceFormatter: (p: number) => formatLiveAxisValue(p, { metric: metricRef.current, usd: usdRef.current, span: spanRef.current }),
          locale: "es-ES",
          timeFormatter: (t: Time) => new Date(Number(t) * 1000).toLocaleDateString("es-ES") + " " + clock(t, true),
        },
      }),
    );

    const s = c.addSeries(CandlestickSeries, {
      ...liveCandleColors(),
      priceLineColor: liveRefLineColor("--candle-up", 0.85),
      priceLineWidth: 1,
      priceLineStyle: LineStyle.Dotted,
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const r = original();
        if (!r?.priceRange) return r;
        const range = computeAdaptivePriceRange(r.priceRange.minValue, r.priceRange.maxValue, near.current);
        spanRef.current = Math.max(0, range.maxValue - range.minValue);
        return { ...r, priceRange: range };
      },
    });

    const vol = c.addSeries(HistogramSeries, {
      priceScaleId: "vol",
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
    setPalette(liveCandlePalette());

    chart.current = c;
    series.current = s;
    volume.current = vol;
    painted.current = null;
    lines.current = [];
    markers.current = createSeriesMarkers(s, []);

    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(s) as { open: number; high: number; low: number; close: number; time: number } | undefined;
      const v = p.seriesData.get(vol) as { value?: number } | undefined;
      setHover(d ? { time: d.time, open: d.open, high: d.high, low: d.low, close: d.close, vol: v?.value ?? 0 } : null);
    });

    let restoringResize = false;
    let lastHostW = host.clientWidth;
    c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      if (r && r.to > r.from) {
        const w = c.timeScale().width();
        const hostW = host.clientWidth;
        const span = r.to - r.from;
        const spacing = w > 0 ? w / span : 0;
        if (!restoringResize && !follow.current && Math.abs(hostW - lastHostW) < 1) savedRange.current = r;
        setRoomy(spacing >= MARKER_LABEL_MIN_SPACING);
        host.dataset.range = `${r.from.toFixed(2)},${r.to.toFixed(2)}`;
        host.dataset.barSpacing = spacing.toFixed(2);
        host.dataset.visibleSlots = span.toFixed(1);
      }
    });

    // Preservar zoom y desplazamiento manual al redimensionar o entrar/salir de Focus:
    // lockVisibleTimeRangeOnResize mantiene la zona al vuelo y savedRange restaura exactamente tras Focus/Escape.
    let raf1 = 0;
    let raf2 = 0;
    const ro = new ResizeObserver(() => {
      const nextW = host.clientWidth;
      if (follow.current || !savedRange.current) {
        lastHostW = nextW;
        return;
      }
      const locked = savedRange.current;
      restoringResize = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          try {
            c.timeScale().setVisibleLogicalRange(locked);
          } finally {
            lastHostW = host.clientWidth;
            restoringResize = false;
          }
        });
      });
    });
    ro.observe(host);

    const take = () => {
      lastHostW = host.clientWidth;
      const cur = c.timeScale().getVisibleLogicalRange();
      if (cur && cur.to > cur.from) savedRange.current = cur;
      if (!follow.current) return;
      follow.current = false;
      c.timeScale().applyOptions({ lockVisibleTimeRangeOnResize: true });
      lockSec(secRef.current);
      setMoved(true);
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons !== 0) take();
    };
    host.addEventListener("wheel", take, { passive: true, capture: true });
    host.addEventListener("pointermove", onMove, { capture: true });
    host.addEventListener("touchmove", take, { passive: true, capture: true });

    const mo = new MutationObserver(() => {
      c.applyOptions(liveChartOptions());
      s.applyOptions(liveCandleColors());
      setPalette(liveCandlePalette());
      painted.current = null;
      setThemeTick((n) => n + 1);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: OBSERVED_APPEARANCE_ATTRS });

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro.disconnect();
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

  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  const nowSlot = Math.floor(nowSec / sec) * sec;
  const freshBars = freshBarsOf(sec);
  const fresh = data.length > 0 && (nowSlot - data[0].time) / sec < freshBars;

  const onFrame = (id: LiveFrameId) => {
    frameChosenByUser.current = true;
    follow.current = true;
    savedRange.current = null;
    chart.current?.timeScale().applyOptions({ lockVisibleTimeRangeOnResize: false });
    setMoved(false);
    lockSec(null);
    setFrame(id);
  };

  // Al cambiar entre MCap y Precio, re-escalar el eje Y pero sin tocar el zoom temporal manual
  const onMetric = (m: ChartMetric) => {
    if (m === "price" && !canPrice) return;
    setMetric(m);
    series.current?.priceScale().applyOptions({ autoScale: true });
  };

  // Pintado de velas y volumen
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    const v = volume.current;
    if (data.length === 0) {
      if (missingSupplyForPrice) {
        s.setData([]);
        v?.setData([]);
        painted.current = null;
      }
      return;
    }
    const scale = chart.current?.timeScale();
    const toBar = (c: Candle) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close });
    const [up, down] = [liveVolumeColor("buy"), liveVolumeColor("sell")];
    const toVol = (c: Candle) => ({ time: c.time as UTCTimestamp, value: c.vol, color: c.close >= c.open ? up : down });
    const last = data[data.length - 1];
    const was = painted.current;
    const reframed = !was || was.mint !== mint || was.frame !== frame || was.sec !== sec;
    const metricChanged = !!was && was.metric !== effectiveMetric;

    // Actualizar span, `priceFormat` (`minMove`/`precision`) y color de la línea del último precio
    let dMin = Infinity;
    let dMax = -Infinity;
    for (const c of data) {
      if (c.low < dMin) dMin = c.low;
      if (c.high > dMax) dMax = c.high;
    }
    if (dMin < Infinity) {
      const r = computeAdaptivePriceRange(dMin, dMax, near.current);
      spanRef.current = Math.max(0, r.maxValue - r.minValue);
      const pf = computeSeriesPriceFormat(effectiveMetric, r.minValue, r.maxValue);
      s.applyOptions({
        priceFormat: pf,
        priceLineColor: liveRefLineColor(last.close >= last.open ? "--candle-up" : "--candle-down", 0.88),
      });
      if (el.current) {
        el.current.dataset.precision = String(pf.precision);
        el.current.dataset.candles = String(data.length);
      }
    }

    if (!reframed && !metricChanged && was.data === data) {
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
      !metricChanged &&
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
      painted.current = { mint, data, frame, metric: effectiveMetric, fresh, now: nowSlot, sec, total: newTotal, lastTime: Math.max(was!.lastTime, last.time) };
      return;
    }

    const prevLogical = scale ? scale.getVisibleLogicalRange() : null;
    const gaps: { time: UTCTimestamp }[] = [];
    if (fresh) for (let t = last.time + sec; t <= nowSlot && gaps.length < freshBars; t += sec) gaps.push({ time: t as UTCTimestamp });
    const total = data.length + gaps.length;
    const lastTime = gaps.length > 0 ? Number(gaps[gaps.length - 1].time) : last.time;
    s.setData([...data.map(toBar), ...gaps]);
    v?.setData([...data.map(toVol), ...gaps]);

    const prepended = !reframed && !metricChanged && previous.length > 0 && data[0].time < previous[0].time;
    if (reframed && follow.current) {
      place(data.length, total, fresh, frame === "Todo");
    } else if (prepended && frame === "Todo" && follow.current) {
      place(data.length, total, fresh, true);
    } else if (prevLogical && scale) {
      if (prepended) {
        const shift = Math.max(0, data.findIndex((b) => b.time >= previous[0].time));
        scale.setVisibleLogicalRange({ from: prevLogical.from + shift, to: prevLogical.to + shift });
      } else if (!follow.current || metricChanged) {
        scale.setVisibleLogicalRange(prevLogical);
      } else {
        const delta = total - (was?.total ?? total);
        const atRightEdge = prevLogical.to >= (was?.total ?? total) - 1.5;
        scale.setVisibleLogicalRange(
          delta > 0 && atRightEdge ? { from: prevLogical.from + delta, to: prevLogical.to + delta } : prevLogical,
        );
      }
    }
    painted.current = { mint, data, frame, metric: effectiveMetric, fresh, now: nowSlot, sec, total, lastTime };
  }, [mint, data, frame, effectiveMetric, missingSupplyForPrice, solUsd, fresh, freshBars, nowSlot, sec, place, themeTick]);

  const recenter = () => {
    follow.current = true;
    savedRange.current = null;
    chart.current?.timeScale().applyOptions({ lockVisibleTimeRangeOnResize: false });
    setMoved(false);
    lockSec(null);
    const gaps = fresh ? Math.min(freshBars, Math.max(0, Math.round((nowSlot - data[data.length - 1].time) / sec))) : 0;
    place(data.length, data.length + gaps, fresh, frame === "Todo");
    series.current?.priceScale().applyOptions({ autoScale: true });
  };

  // Marcadores agrupados y discretos + índice por vela para detalle al pasar el ratón
  const marked = useMemo(() => trades.filter((t) => t.own || (creator && t.user === creator)), [trades, creator]);
  const markGroups = useMemo(() => {
    const groups = new Map<string, MarkGroup>();
    for (const t of marked) {
      const time = Math.floor(t.ts / 1000 / sec) * sec;
      const dev = !!creator && t.user === creator;
      const key = `${time}-${t.side}-${dev}`;
      const g = groups.get(key) ?? { time, side: t.side, dev, sol: 0, n: 0, wallets: [] };
      g.sol += lamToSol(t.lamports);
      g.n += 1;
      const wLabel = t.own?.label ?? (dev ? "Dev" : "");
      if (wLabel && !g.wallets.includes(wLabel)) g.wallets.push(wLabel);
      groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => a.time - b.time);
  }, [marked, sec, creator]);

  const marksByTime = useMemo(() => {
    const map = new Map<number, MarkGroup[]>();
    for (const g of markGroups) {
      const arr = map.get(g.time) ?? [];
      arr.push(g);
      map.set(g.time, arr);
    }
    return map;
  }, [markGroups]);

  useEffect(() => {
    if (!bubbles) {
      markers.current?.setMarkers([]);
      return;
    }
    const pal = liveCandlePalette();
    const devColor = css("--accent-a") || "#bf5af2";
    // Marcadores discretos (círculos pequeños tipo Axiom/GMGN) sin saturar con flechas ni textos repetidos.
    // Solo se añade etiqueta corta en la dev o cuando hay separación suficiente entre marcas; el detalle completo sale al pasar el ratón.
    const minLabelGapSec = sec * 3;
    let lastLabeledTime = -Infinity;
    const allowLabels = markGroups.length <= 16;
    const m: SeriesMarker<Time>[] = markGroups.map((g, i) => {
      const isLast = i === markGroups.length - 1;
      const spaced = g.time - lastLabeledTime >= minLabelGapSec;
      const showText = g.dev ? spaced || isLast : allowLabels && roomy && spaced && (g.n > 1 || markGroups.length <= 6);
      if (showText) lastLabeledTime = g.time;
      return {
        time: g.time as UTCTimestamp,
        position: g.side === "buy" ? "belowBar" : "aboveBar",
        shape: "circle",
        color: g.dev ? devColor : g.side === "buy" ? pal.up : pal.down,
        text: showText ? `${markText(g.side, g.dev)}${g.n > 1 ? `×${g.n}` : ""}` : undefined,
        size: 0.55,
      };
    });
    markers.current?.setMarkers(m);
  }, [markGroups, roomy, bubbles, themeTick, sec]);

  // Líneas horizontales: ATH, compra media, venta media y objetivos pendientes (adaptadas a MCap o Precio sin colisiones en el eje)
  const targetsKey = targets.map((t) => `${t.price}:${t.title}`).join("|");
  const lastClose = data.length ? data[data.length - 1].close : 0;
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    near.current = [...[entry, exit, ath].filter((v): v is number => v !== null), ...(solUsd ? targets.map((t) => t.price) : [])];
    const occupied = lastClose > 0 ? [lastClose] : [];
    const curSpan = dataSpan || spanRef.current;
    const axisOk = (p: number) => {
      const ok = canShowAxisLabel(p, occupied, curSpan);
      if (ok) occupied.push(p);
      return ok;
    };
    if (ath !== null)
      lines.current.push(s.createPriceLine({ price: ath, color: liveRefLineColor("--text-faint", 0.55), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "ATH" }));
    if (entry !== null)
      lines.current.push(s.createPriceLine({ price: entry, color: liveRefLineColor("--candle-up", 0.78), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: axisOk(entry), title: "Compra media" }));
    if (exit !== null)
      lines.current.push(s.createPriceLine({ price: exit, color: liveRefLineColor("--candle-down", 0.78), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: axisOk(exit), title: "Venta media" }));
    if (solUsd)
      for (const t of targets)
        lines.current.push(s.createPriceLine({ price: t.price, color: liveRefLineColor("--sell", 0.78), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: axisOk(t.price), title: t.title }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `targets` entra por su clave
  }, [entry, exit, ath, targetsKey, !!solUsd, themeTick, lastClose, dataSpan]);

  const shown = hover ?? data[data.length - 1];
  const chg = shown && shown.open > 0 ? ((shown.close - shown.open) / shown.open) * 100 : 0;
  const hoverMarks = hover ? marksByTime.get(hover.time) ?? [] : [];

  return (
    <div className="flex h-full flex-col bg-[var(--surface-1)]">
      <div className="@container flex h-9 shrink-0 items-center gap-1.5 border-b border-line bg-[var(--surface-1)] px-2">
        <div role="radiogroup" aria-label="Marco temporal" className="flex items-center gap-0.5">
          {LIVE_FRAMES.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={frame === f.id} onClick={() => onFrame(f.id)} className="mtab num px-1.5 py-1 text-[11.5px] font-medium normal-case @[440px]:px-2">
              {f.id}
            </button>
          ))}
        </div>

        <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-line" />

        <div role="radiogroup" aria-label="Unidad del gráfico" className="seg h-6 shrink-0">
          {(
            [
              ["mc", "MCap"],
              ["price", "Precio"],
            ] as [ChartMetric, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={metric === id}
              disabled={id === "price" && !canPrice}
              title={id === "price" && !canPrice ? "Sin supply válida para calcular el precio por token" : undefined}
              onClick={() => onMetric(id)}
              className="h-5 px-2 text-[11px] font-medium disabled:opacity-40"
            >
              {label}
            </button>
          ))}
        </div>

        <div className="ml-auto flex items-center gap-1">
          {layoutSlot}
          {history && history !== "ready" && (
            <span role="status" className="flex items-center gap-1 text-[11px] text-muted" title={history === "retrying" ? "Historial incompleto. Reintentando…" : "Cargando historial…"}>
              <span className={`size-1.5 animate-pulse rounded-full ${history === "retrying" ? "bg-warn" : "bg-pick"}`} />
              <span className="sr-only @[620px]:not-sr-only">{history === "retrying" ? "Reintentando historial…" : "Cargando historial…"}</span>
            </span>
          )}
          {moved && data.length > 0 && (
            <button type="button" onClick={recenter} className="mtab px-2 py-1 text-[11.5px] text-accent" title="Volver a la vista automática (sigue el último trade)">
              <LocateFixed className="size-3.5" aria-hidden /> <span className="sr-only @[660px]:not-sr-only">Recentrar</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setBubblesOverride(!bubbles)}
            aria-pressed={bubbles}
            className="mtab px-2 py-1 text-[11.5px]"
            title="Marcadores de tus operaciones (B/S) y de la dev (DB/DS)"
          >
            <CircleDot className="size-3.5" aria-hidden /> <span className="sr-only @[640px]:not-sr-only">Marcadores</span>
          </button>
          {onToggleMaximize && (
            <button
              type="button"
              onClick={onToggleMaximize}
              aria-pressed={maximized}
              aria-label={maximized ? "Restaurar gráfico" : "Maximizar gráfico"}
              title={maximized ? "Restaurar distribución anterior (Esc)" : "Maximizar gráfico (Focus)"}
              className="mtab px-2 py-1 text-[11.5px]"
            >
              {maximized ? <Minimize2 className="size-3.5" aria-hidden /> : <Maximize2 className="size-3.5" aria-hidden />}
              <span className="sr-only @[720px]:not-sr-only">{maximized ? "Restaurar" : "Maximizar"}</span>
            </button>
          )}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 bg-[color-mix(in_oklab,var(--bg)_68%,var(--surface-1))]">
        <div
          ref={el}
          className="absolute inset-0 [zoom:calc(1/var(--ui-zoom))]"
          aria-label={metric === "mc" ? "Gráfico de velas del market cap en vivo" : "Gráfico de velas del precio por token en vivo"}
          role="img"
        />
        {data.length === 0 && (
          <p className="absolute inset-0 grid place-items-center text-[13px] text-muted">
            {missingSupplyForPrice
              ? "Sin supply válida para calcular el precio por token."
              : history === "loading"
                ? "Cargando historial…"
                : "Aún no hay trades indexados de este token."}
          </p>
        )}
        {shown && (
          <div aria-live="off" className="num pointer-events-none absolute top-2 right-[82px] left-3 z-10 flex flex-col gap-0.5 text-[11px] leading-snug">
            <div className="flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 whitespace-nowrap text-muted">
              <span className="font-semibold text-fg/95">{symbol ? `${symbol}/${solUsd ? "USD" : "SOL"}` : metric === "mc" ? "Market cap" : "Precio"}</span>
              <span className="text-[10.5px] text-faint">
                {metric === "mc" ? "MCap" : "Precio"} · {intervalLabel(sec)}
              </span>
              <span className="text-faint">
                A <span style={{ color: chg >= 0 ? palette.up : palette.down }}>{fmtValue(shown.open)}</span>
              </span>
              <span className="text-faint">
                M <span style={{ color: chg >= 0 ? palette.up : palette.down }}>{fmtValue(shown.high)}</span>
              </span>
              <span className="text-faint">
                m <span style={{ color: chg >= 0 ? palette.up : palette.down }}>{fmtValue(shown.low)}</span>
              </span>
              <span className="text-faint">
                C <span style={{ color: chg >= 0 ? palette.up : palette.down }}>{fmtValue(shown.close)}</span>
              </span>
              <span className="font-medium" style={{ color: chg >= 0 ? palette.up : palette.down }}>
                {chg >= 0 ? "+" : ""}
                {chg.toFixed(2).replace(".", ",")} %
              </span>
            </div>
            <div className="flex w-fit items-center gap-1.5 text-[10.5px] text-faint">
              <span>Vol</span>
              <span style={{ color: chg >= 0 ? palette.up : palette.down }}>{fmtSol(shown.vol, 2)}</span>
            </div>
            {hoverMarks.length > 0 && (
              <div className="mt-0.5 flex w-fit flex-wrap items-center gap-x-3 gap-y-0.5 rounded-[var(--radius-xs)] bg-surface-1/88 px-2 py-0.5 text-[11px] text-fg shadow-[0_0_0_1px_var(--border)]">
                {hoverMarks.map((g, i) => (
                  <span key={i} className="inline-flex items-center gap-1.5">
                    <span className="size-1.5 rounded-full" style={{ background: g.dev ? "var(--accent-a)" : g.side === "buy" ? palette.up : palette.down }} />
                    <span className="font-medium">{g.dev ? "Dev" : g.wallets.length === 1 ? g.wallets[0] : `Propias (${g.n})`}</span>
                    <span className="text-muted">
                      {g.side === "buy" ? "compró" : "vendió"} {fmtSol(g.sol, 3)}
                      {g.wallets.length > 1 ? ` · ${g.wallets.slice(0, 3).join(", ")}${g.wallets.length > 3 ? "…" : ""}` : ""}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
