"use client";

// Lógica y estética compartida de los gráficos de velas (Live y simulación del plan):
// colores del tema y Apariencia, espaciado uniforme limitado en píxeles, escala Y adaptativa honesta
// y formateo del eje sin etiquetas repetidas por redondeo.
import { ColorType, CrosshairMode, type ChartOptions, type DeepPartial } from "lightweight-charts";
import { uiZoom } from "./ui-zoom";
import { DEFAULT_BAR_SPACING, MAX_BAR_SPACING } from "./chart-math";

export {
  DEFAULT_BAR_SPACING,
  MAX_BAR_SPACING,
  MIN_VISIBLE_SLOTS,
  computeAdaptivePriceRange,
  computeLimitedRange,
  computeSeriesPriceFormat,
  formatAxisValue,
  formatTokenPrice,
} from "./chart-math";

export const OBSERVED_APPEARANCE_ATTRS = ["data-theme", "data-candle", "data-chart-grid", "data-density", "data-font-scale"];

export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Opciones base de un gráfico de velas con el tema y la apariencia actuales. */
export function chartOptions(extra: DeepPartial<ChartOptions> = {}): DeepPartial<ChartOptions> {
  const gridColor = css("--grid-line") || "rgba(255, 255, 255, 0.045)";
  const gridVisible = gridColor !== "transparent";
  return {
    autoSize: true,
    ...extra,
    layout: {
      background: { type: ColorType.Solid, color: "transparent" },
      textColor: css("--text-faint") || "#98989e",
      fontFamily: css("--font-inter") || "system-ui, sans-serif",
      fontSize: Math.round(11.5 * uiZoom()),
      attributionLogo: false,
      ...extra.layout,
    },
    grid: {
      vertLines: { color: gridColor, visible: gridVisible },
      horzLines: { color: gridColor, visible: gridVisible },
      ...extra.grid,
    },
    rightPriceScale: {
      borderVisible: false,
      scaleMargins: { top: 0.12, bottom: 0.18 },
      ...extra.rightPriceScale,
    },
    timeScale: {
      borderVisible: false,
      barSpacing: DEFAULT_BAR_SPACING,
      maxBarSpacing: MAX_BAR_SPACING,
      minBarSpacing: 0.5,
      ...extra.timeScale,
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: css("--border-strong") || "rgba(255,255,255,0.16)", labelBackgroundColor: css("--surface-3") || "#1f1f23" },
      horzLine: { color: css("--border-strong") || "rgba(255,255,255,0.16)", labelBackgroundColor: css("--surface-3") || "#1f1f23" },
      ...extra.crosshair,
    },
  };
}

/** Colores de las velas (esmeralda/coral por defecto o paleta elegida en Apariencia), con mechas y bordes nítidos. */
export const candleColors = () => {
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
};

/** `#rrggbb` del tema con transparencia (el lienzo no entiende `color-mix`). */
export function alpha(hex: string, a: number) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Volumen discreto en el pie del gráfico, translúcido para no competir con las velas. */
export const volumeColor = (side: "buy" | "sell") => alpha(css(side === "buy" ? "--candle-up" : "--candle-down") || css(side === "buy" ? "--buy" : "--sell"), 0.26);

/** Texto corto de una burbuja de operación: DB/DS para la dev (creadora), B/S para el resto. */
export const markText = (side: "buy" | "sell", dev: boolean) => (dev ? (side === "buy" ? "DB" : "DS") : side === "buy" ? "B" : "S");
