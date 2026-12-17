// Preferencias puras de Apariencia (aisladas por usuario vía `userKey`, sin dependencias de React ni Zustand).
import { userKey } from "./local-prefs";

export type Density = "compact" | "normal" | "comfortable";
export type FontScale = "sm" | "md" | "lg";
export type CandlePalette = "emerald" | "classic" | "amber" | "mono";
export type ChartDefaultFrame = "auto" | "Todo" | "1s" | "5s" | "15s" | "1m" | "5m";
export type LiveLayout = "classic" | "pro" | "focus";
export type InstantPos = "bottom-right" | "bottom-left" | "top-right" | "custom";

export type AppearancePrefs = {
  density: Density;
  fontScale: FontScale;
  candlePalette: CandlePalette;
  chartGrid: boolean;
  chartMarkers: boolean;
  chartFrame: ChartDefaultFrame;
  liveLayout: LiveLayout;
  instantPos: InstantPos;
  soundSuccess: boolean;
  soundError: boolean;
};

export const DEFAULT_APPEARANCE: AppearancePrefs = {
  density: "normal",
  fontScale: "md",
  candlePalette: "emerald",
  chartGrid: true,
  chartMarkers: true,
  chartFrame: "auto",
  liveLayout: "classic",
  instantPos: "bottom-right",
  soundSuccess: false,
  soundError: false,
};

export const APPEARANCE_KEY = "appearance.v1";

const DENSITIES: readonly Density[] = ["compact", "normal", "comfortable"];
const FONT_SCALES: readonly FontScale[] = ["sm", "md", "lg"];
const PALETTES: readonly CandlePalette[] = ["emerald", "classic", "amber", "mono"];
const FRAMES: readonly ChartDefaultFrame[] = ["auto", "Todo", "1s", "5s", "15s", "1m", "5m"];
const LAYOUTS: readonly LiveLayout[] = ["classic", "pro", "focus"];
const INSTANT_POSITIONS: readonly InstantPos[] = ["bottom-right", "bottom-left", "top-right", "custom"];

export const CANDLE_PALETTES: Record<CandlePalette, { label: string; darkUp: string; darkDown: string; lightUp: string; lightDown: string }> = {
  emerald: { label: "Esmeralda y coral", darkUp: "#10b981", darkDown: "#f43f5e", lightUp: "#059669", lightDown: "#e11d48" },
  classic: { label: "Clásica", darkUp: "#30d158", darkDown: "#ff5f57", lightUp: "#1b7f37", lightDown: "#d70015" },
  amber: { label: "Azul y naranja", darkUp: "#38bdf8", darkDown: "#f97316", lightUp: "#0284c7", lightDown: "#ea580c" },
  mono: { label: "Monocromo", darkUp: "#e5e7eb", darkDown: "#71717a", lightUp: "#27272a", lightDown: "#a1a1aa" },
};

export function sanitizeAppearance(raw: unknown): AppearancePrefs {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    density: DENSITIES.includes(o.density as Density) ? (o.density as Density) : DEFAULT_APPEARANCE.density,
    fontScale: FONT_SCALES.includes(o.fontScale as FontScale) ? (o.fontScale as FontScale) : DEFAULT_APPEARANCE.fontScale,
    candlePalette: PALETTES.includes(o.candlePalette as CandlePalette) ? (o.candlePalette as CandlePalette) : DEFAULT_APPEARANCE.candlePalette,
    chartGrid: typeof o.chartGrid === "boolean" ? o.chartGrid : DEFAULT_APPEARANCE.chartGrid,
    chartMarkers: typeof o.chartMarkers === "boolean" ? o.chartMarkers : DEFAULT_APPEARANCE.chartMarkers,
    chartFrame: FRAMES.includes(o.chartFrame as ChartDefaultFrame) ? (o.chartFrame as ChartDefaultFrame) : DEFAULT_APPEARANCE.chartFrame,
    liveLayout: LAYOUTS.includes(o.liveLayout as LiveLayout) ? (o.liveLayout as LiveLayout) : DEFAULT_APPEARANCE.liveLayout,
    instantPos: INSTANT_POSITIONS.includes(o.instantPos as InstantPos) ? (o.instantPos as InstantPos) : DEFAULT_APPEARANCE.instantPos,
    soundSuccess: typeof o.soundSuccess === "boolean" ? o.soundSuccess : DEFAULT_APPEARANCE.soundSuccess,
    soundError: typeof o.soundError === "boolean" ? o.soundError : DEFAULT_APPEARANCE.soundError,
  };
}

export function appearanceStorageKey(uid: string | null | undefined) {
  return userKey(uid, APPEARANCE_KEY);
}
