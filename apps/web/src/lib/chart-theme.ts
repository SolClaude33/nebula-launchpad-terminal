"use client";

// Aspecto común de los gráficos de velas (Live y simulación del plan): colores del tema, letra, cruz y escala. La
// librería mide en píxeles de pantalla: el contenedor del lienzo lleva zoom inverso (`[zoom:calc(1/var(--ui-zoom))]`)
// y la letra se compensa con `uiZoom()`.
import { ColorType, CrosshairMode, type ChartOptions, type DeepPartial } from "lightweight-charts";
import { uiZoom } from "./ui-zoom";

export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Opciones base de un gráfico de velas con el tema actual. */
export function chartOptions(extra: DeepPartial<ChartOptions> = {}): DeepPartial<ChartOptions> {
  return {
    autoSize: true,
    ...extra,
    layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--text-faint"), fontFamily: css("--font-inter") || "system-ui, sans-serif", fontSize: Math.round(12 * uiZoom()), attributionLogo: false, ...extra.layout },
    grid: { vertLines: { color: css("--grid-line") }, horzLines: { color: css("--grid-line") }, ...extra.grid },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.22 }, ...extra.rightPriceScale },
    crosshair: { mode: CrosshairMode.Normal, vertLine: { color: css("--border-strong"), labelBackgroundColor: css("--surface-3") }, horzLine: { color: css("--border-strong"), labelBackgroundColor: css("--surface-3") }, ...extra.crosshair },
  };
}

/** Colores de las velas (compra/venta del sistema). */
export const candleColors = () => ({ upColor: css("--buy"), downColor: css("--sell"), borderVisible: false, wickUpColor: css("--buy"), wickDownColor: css("--sell") });

/** `#rrggbb` del tema con transparencia (el lienzo no entiende `color-mix`). */
export function alpha(hex: string, a: number) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Volumen en el pie del gráfico, en su propia escala; translúcido para no competir con las velas. */
export const volumeColor = (side: "buy" | "sell") => alpha(css(side === "buy" ? "--buy" : "--sell"), 0.45);

/** Texto de una burbuja de operación: DB/DS para la dev (la creadora), B/S para el resto. */
export const markText = (side: "buy" | "sell", dev: boolean) => (dev ? (side === "buy" ? "DB" : "DS") : side === "buy" ? "B" : "S");
