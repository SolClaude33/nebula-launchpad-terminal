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
  estimateLiveCandleBodyPx,
  formatLiveAxisValue,
} from "./live-chart-math";

/**
 * Paleta activa de velas Live: en la paleta por defecto usa el verde turquesa y rojo vivo tipo Axiom/GMGN;
 * si el usuario eligió otra paleta en Apariencia (`classic`, `colorblind`, `mono`), la respeta intacta.
 */
export function liveCandlePalette(): { up: string; down: string } {
  const isLight = typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  const pref = typeof document !== "undefined" ? document.documentElement.dataset.candle : undefined;
  if (!pref || pref === "emerald") {
    return isLight
      ? { up: "#089981", down: "#e02d3c" }
      : { up: "#12b896", down: "#f23645" };
  }
  return {
    up: css("--candle-up") || css("--buy") || "#12b896",
    down: css("--candle-down") || css("--sell") || "#f23645",
  };
}

/** Fondo carbón oscuro puro del lienzo Live (respeta el tema claro). */
export function liveCanvasBg(): string {
  const isLight = typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  return isLight ? css("--surface-1") || "#ffffff" : "#0b0d11";
}

/** Opciones del lienzo Live: fondo carbón oscuro, cuadrícula muy fina, cruz segmentada y eje derecho limpio. */
export function liveChartOptions(extra: DeepPartial<ChartOptions> = {}): DeepPartial<ChartOptions> {
  const gridRaw = css("--grid-line") || "rgba(255, 255, 255, 0.045)";
  const gridVisible = gridRaw !== "transparent";
  const isLight = document.documentElement.dataset.theme === "light";
  const gridMode = document.documentElement.dataset.chartGrid;
  // Cuadrícula gris muy fina y discreta en tema oscuro; respeta Apariencia (apagada / suave / visible) y tema claro
  const gridColor = !gridVisible
    ? "transparent"
    : gridMode === "strong"
      ? isLight
        ? "rgba(0, 0, 0, 0.085)"
        : "rgba(255, 255, 255, 0.06)"
      : isLight
        ? "rgba(0, 0, 0, 0.045)"
        : "rgba(255, 255, 255, 0.026)";
  const borderColor = isLight ? "rgba(0, 0, 0, 0.09)" : "rgba(255, 255, 255, 0.06)";
  const crossColor = isLight ? "rgba(0, 0, 0, 0.26)" : "rgba(255, 255, 255, 0.28)";
  const crossLabelBg = isLight ? "#e4e4e9" : "#1d2028";
  const textColor = isLight ? css("--text-faint") || "#666670" : "#8b92a1";

  return {
    autoSize: true,
    ...extra,
    layout: {
      background: { type: ColorType.Solid, color: liveCanvasBg() },
      textColor,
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
      scaleMargins: { top: 0.08, bottom: 0.18 },
      minimumWidth: Math.round(70 * uiZoom()),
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

/** Velas Live finas: cuerpos rectos sin bordes gruesos (`borderVisible: false`) y mechas centradas de 1 px. */
export function liveCandleColors() {
  const { up, down } = liveCandlePalette();
  return {
    upColor: up,
    downColor: down,
    borderVisible: false,
    wickVisible: true,
    wickUpColor: up,
    wickDownColor: down,
  };
}

/** Volumen Live estrecho y discreto en la franja inferior (15 %), translúcido para no competir con velas ni mechas. */
export function liveVolumeColor(side: "buy" | "sell") {
  const isLight = typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  const { up, down } = liveCandlePalette();
  return alpha(side === "buy" ? up : down, isLight ? 0.24 : 0.28);
}

/** Color suavizado para líneas horizontales de referencia (ATH, compra media, venta media, objetivos). */
export function liveRefLineColor(varName: string, opacity = 0.72) {
  if (varName === "--candle-up") return alpha(liveCandlePalette().up, opacity);
  if (varName === "--candle-down") return alpha(liveCandlePalette().down, opacity);
  const raw = css(varName);
  return raw ? alpha(raw, opacity) : varName;
}
