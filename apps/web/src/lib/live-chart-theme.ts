"use client";

// Estética y opciones específicas del gráfico de velas EN VIVO (inspiración Axiom/GMGN).
// Separado de `chart-theme.ts` para conservar intacto el gráfico de simulación del plan (`plan-chart.tsx`).
import { ColorType, CrosshairMode, LineStyle, type ChartOptions, type DeepPartial } from "lightweight-charts";
import { uiZoom } from "./ui-zoom";
import { alpha, css } from "./chart-theme";
import { LIVE_DEFAULT_BAR_SPACING, LIVE_MAX_BAR_SPACING, LIVE_MIN_BAR_SPACING } from "./live-chart-math";

export {
  LIVE_DEFAULT_BAR_SPACING,
  LIVE_MAX_BAR_SPACING,
  LIVE_MIN_BAR_SPACING,
  canShowAxisLabel,
  computeLiveRange,
} from "./live-chart-math";

/** Opciones del lienzo Live: fondo sobrio, cuadrícula muy discreta, cruz de precisión y ejes con filo limpio. */
export function liveChartOptions(extra: DeepPartial<ChartOptions> = {}): DeepPartial<ChartOptions> {
  const gridRaw = css("--grid-line") || "rgba(255, 255, 255, 0.045)";
  const gridVisible = gridRaw !== "transparent";
  const isLight = document.documentElement.dataset.theme === "light";
  // Cuadrícula sutil tipo terminal profesional, respetando la preferencia de Apariencia (apagada / suave / visible)
  const gridColor = !gridVisible
    ? "transparent"
    : document.documentElement.dataset.chartGrid === "strong"
      ? gridRaw
      : isLight
        ? "rgba(0, 0, 0, 0.05)"
        : "rgba(255, 255, 255, 0.032)";
  const borderColor = css("--border") || (isLight ? "rgba(0, 0, 0, 0.09)" : "rgba(255, 255, 255, 0.065)");
  const crossColor = isLight ? "rgba(0, 0, 0, 0.24)" : "rgba(255, 255, 255, 0.22)";
  const crossLabelBg = css("--surface-3") || (isLight ? "#e4e4e9" : "#222228");

  return {
    autoSize: true,
    ...extra,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: css("--text-faint") || "#98989e",
      fontFamily: css("--font-inter") || "system-ui, sans-serif",
      fontSize: Math.round(11 * uiZoom()),
      attributionLogo: false,
      ...extra.layout,
    },
    grid: {
      vertLines: { color: gridColor, visible: gridVisible, style: LineStyle.Solid },
      horzLines: { color: gridColor, visible: gridVisible, style: LineStyle.Solid },
      ...extra.grid,
    },
    rightPriceScale: {
      borderVisible: true,
      borderColor,
      scaleMargins: { top: 0.1, bottom: 0.22 },
      minimumWidth: Math.round(74 * uiZoom()),
      ...extra.rightPriceScale,
    },
    timeScale: {
      borderVisible: true,
      borderColor,
      ticksVisible: true,
      barSpacing: LIVE_DEFAULT_BAR_SPACING,
      maxBarSpacing: LIVE_MAX_BAR_SPACING,
      minBarSpacing: LIVE_MIN_BAR_SPACING,
      ...extra.timeScale,
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: crossColor, style: LineStyle.Dashed, width: 1, labelBackgroundColor: crossLabelBg },
      horzLine: { color: crossColor, style: LineStyle.Dashed, width: 1, labelBackgroundColor: crossLabelBg },
      ...extra.crosshair,
    },
  };
}

/** Velas Live nítidas con cuerpo sólido y mechas definidas; respeta todas las paletas de Apariencia. */
export function liveCandleColors() {
  const up = css("--candle-up") || css("--buy") || "#10b981";
  const down = css("--candle-down") || css("--sell") || "#f43f5e";
  return {
    upColor: up,
    downColor: down,
    borderVisible: true,
    borderUpColor: up,
    borderDownColor: down,
    wickUpColor: up,
    wickDownColor: down,
  };
}

/** Volumen Live en banda inferior dedicada: legible sin competir con los cuerpos ni mechas de las velas. */
export function liveVolumeColor(side: "buy" | "sell") {
  const raw = css(side === "buy" ? "--candle-up" : "--candle-down") || css(side === "buy" ? "--buy" : "--sell");
  return alpha(raw, 0.34);
}

/** Color suavizado para líneas horizontales de referencia (ATH, compra media, venta media, objetivos). */
export function liveRefLineColor(varName: string, opacity = 0.72) {
  const raw = css(varName);
  return raw ? alpha(raw, opacity) : varName;
}
