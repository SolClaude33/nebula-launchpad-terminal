// Lógica pura de geometría, redimensionado, persistencia por cuenta y validación/parcheo de ajustes personales
// para la ventana flotante Instant Trade (`instant-trade.tsx`).
import { JITO_MIN_TIP_SOL, SlippagePct, SLIPPAGE_RANGE } from "@nebula/shared";

export const INSTANT_STORE_KEY = "instant.v2";
export const INSTANT_MIN_W = 264;
export const INSTANT_MAX_W = 560;
export const INSTANT_DEFAULT_W = 336;
export const INSTANT_MIN_H = 260;
export const INSTANT_DEFAULT_H = 492;
export const INSTANT_PILL_W = 284;
export const INSTANT_PILL_H = 38;
export const INSTANT_SETTINGS_MIN_W = 328;
export const INSTANT_SETTINGS_MIN_H = 400;

export type ResizeEdge = "e" | "w" | "s" | "se" | "sw";

export type InstantPrefs = {
  x: number;
  y: number;
  w: number;
  h: number;
  min: boolean;
  walletsOpen: boolean;
};

export const DEFAULT_INSTANT_PREFS: InstantPrefs = {
  x: -1,
  y: -1,
  w: INSTANT_DEFAULT_W,
  h: INSTANT_DEFAULT_H,
  min: true,
  walletsOpen: true,
};

const finite = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/**
 * Lee preferencias previas (compatibilidad hacia atrás con `{ x, y, opacity, blur, min }`):
 * conserva posición y estado minimizado y desecha por completo las antiguas claves `opacity` y `blur`.
 */
export function parseInstantPrefs(raw: unknown): InstantPrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_INSTANT_PREFS };
  const o = raw as Record<string, unknown>;
  const w = Math.max(INSTANT_MIN_W, Math.min(INSTANT_MAX_W, Math.round(finite(o.w, DEFAULT_INSTANT_PREFS.w))));
  const h = Math.max(INSTANT_MIN_H, Math.round(finite(o.h, DEFAULT_INSTANT_PREFS.h)));
  return {
    x: finite(o.x, DEFAULT_INSTANT_PREFS.x),
    y: finite(o.y, DEFAULT_INSTANT_PREFS.y),
    w,
    h,
    min: bool(o.min, DEFAULT_INSTANT_PREFS.min),
    walletsOpen: bool(o.walletsOpen, DEFAULT_INSTANT_PREFS.walletsOpen),
  };
}

/** Serializa únicamente las claves vigentes (nunca vuelve a guardar `opacity` ni `blur`). */
export function serializeInstantPrefs(p: InstantPrefs): string {
  return JSON.stringify({
    x: Math.round(p.x),
    y: Math.round(p.y),
    w: Math.round(p.w),
    h: Math.round(p.h),
    min: p.min,
    walletsOpen: p.walletsOpen,
  });
}

export type ViewportInfo = {
  width: number;
  height: number;
  zoom: number;
  min: boolean;
  settingsOpen?: boolean;
  actualHeight?: number;
};

/** Limita posición y tamaño expandido al viewport efectivo (teniendo en cuenta `uiZoom()` de 1.14 y la barra de estado). */
export function clampInstantRect(
  rect: { x: number; y: number; w: number; h: number },
  vp: ViewportInfo,
): { x: number; y: number; w: number; h: number } {
  const z = Math.max(0.5, Number.isFinite(vp.zoom) ? vp.zoom : 1);
  const vw = Math.max(320, vp.width / z);
  const vh = Math.max(320, vp.height / z);
  const pad = 8;
  const statusClear = 34;

  const maxW = Math.max(220, Math.min(INSTANT_MAX_W, Math.floor(vw - pad * 2)));
  const minW = Math.min(INSTANT_MIN_W, maxW);
  const maxH = Math.max(200, Math.floor(vh - statusClear - pad));
  const minH = Math.min(INSTANT_MIN_H, maxH);

  const w = Math.round(Math.max(minW, Math.min(maxW, rect.w)));
  const h = Math.round(Math.max(minH, Math.min(maxH, rect.h)));

  const boxW = vp.min
    ? vp.settingsOpen
      ? Math.min(Math.max(w, INSTANT_SETTINGS_MIN_W), maxW)
      : Math.min(INSTANT_PILL_W, maxW)
    : w;
  const boxH = vp.min
    ? vp.settingsOpen
      ? Math.min(vp.actualHeight ?? INSTANT_SETTINGS_MIN_H, maxH)
      : INSTANT_PILL_H
    : Math.min(vp.actualHeight ?? h, maxH);

  const maxX = Math.max(pad, Math.floor(vw - boxW - pad));
  const maxY = Math.max(pad, Math.floor(vh - statusClear - boxH));
  const x = Math.round(Math.max(pad, Math.min(maxX, rect.x)));
  const y = Math.round(Math.max(pad, Math.min(maxY, rect.y)));

  return { x, y, w, h };
}

/** Calcula el nuevo rectángulo al arrastrar un borde o esquina (`e`, `w`, `s`, `se`, `sw`), fijando el borde opuesto. */
export function resizeInstantRect(
  start: { x: number; y: number; w: number; h: number },
  edge: ResizeEdge,
  dx: number,
  dy: number,
  vp: { width: number; height: number; zoom: number },
): { x: number; y: number; w: number; h: number } {
  const z = Math.max(0.5, Number.isFinite(vp.zoom) ? vp.zoom : 1);
  const vw = Math.max(320, vp.width / z);
  const vh = Math.max(320, vp.height / z);
  const pad = 8;
  const statusClear = 34;

  const maxW = Math.max(220, Math.min(INSTANT_MAX_W, Math.floor(vw - pad * 2)));
  const minW = Math.min(INSTANT_MIN_W, maxW);
  const maxH = Math.max(200, Math.floor(vh - statusClear - pad));
  const minH = Math.min(INSTANT_MIN_H, maxH);

  let x = start.x;
  let w = start.w;
  let h = start.h;

  if (edge === "e" || edge === "se") {
    const maxFromLeft = Math.max(minW, Math.min(maxW, Math.floor(vw - pad - start.x)));
    w = Math.round(Math.max(minW, Math.min(maxFromLeft, start.w + dx)));
  } else if (edge === "w" || edge === "sw") {
    const rightEdge = start.x + start.w;
    const maxFromRight = Math.max(minW, Math.min(maxW, Math.floor(rightEdge - pad)));
    w = Math.round(Math.max(minW, Math.min(maxFromRight, start.w - dx)));
    x = Math.round(rightEdge - w);
  }

  if (edge === "s" || edge === "se" || edge === "sw") {
    const maxFromTop = Math.max(minH, Math.min(maxH, Math.floor(vh - statusClear - start.y)));
    h = Math.round(Math.max(minH, Math.min(maxFromTop, start.h + dy)));
  }

  return clampInstantRect({ x, y: start.y, w, h }, { width: vp.width, height: vp.height, zoom: vp.zoom, min: false });
}

export type PersonalTradingBaseline = {
  slippageBuyPct: number;
  slippageSellPct: number;
  priorityFeeSol: number;
  jitoTipSol: number;
  jitoEnabled: boolean;
};

export type InstantTradingDraft = {
  buy: string;
  sell: string;
  prio: string;
  jitoTip: string;
  presets: [string, string, string, string];
};

export type PersonalTradingPatch = {
  slippageBuyPct?: number;
  slippageSellPct?: number;
  priorityFeeSol?: number;
  jitoTipSol?: number;
};

export function parseDecimalInput(raw: string): number {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return Number.NaN;
  return Number(trimmed.replace(",", "."));
}

export function formatDecimalInput(v: number): string {
  if (!Number.isFinite(v)) return "";
  return String(v).replace(".", ",");
}

export function validateInstantTradingDraft(draft: InstantTradingDraft, jitoEnabled: boolean) {
  const buy = parseDecimalInput(draft.buy);
  const sell = parseDecimalInput(draft.sell);
  const prio = parseDecimalInput(draft.prio);
  const jitoTip = parseDecimalInput(draft.jitoTip);

  const presetValues = draft.presets.map((p) => parseDecimalInput(p));
  const presetErrors = presetValues.map((n) => (Number.isFinite(n) && n > 0 ? null : "Mayor que 0"));

  const errors = {
    buy: SlippagePct.safeParse(buy).success ? null : SLIPPAGE_RANGE,
    sell: SlippagePct.safeParse(sell).success ? null : SLIPPAGE_RANGE,
    prio: Number.isFinite(prio) && prio >= 0 && prio <= 0.1 ? null : "Entre 0 y 0,1 SOL",
    jitoTip:
      Number.isFinite(jitoTip) && jitoTip >= (jitoEnabled ? JITO_MIN_TIP_SOL : 0) && jitoTip <= 1
        ? null
        : jitoEnabled
          ? `Entre ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} y 1 SOL`
          : "Entre 0 y 1 SOL",
    presets: presetErrors,
  };

  const valid = !errors.buy && !errors.sell && !errors.prio && !errors.jitoTip && presetErrors.every((e) => !e);
  return {
    valid,
    parsed: { buy, sell, prio, jitoTip },
    errors,
  };
}

/**
 * Construye un parche parcial con SOLO las claves personales de trading modificadas respecto a `baseline`.
 * Nunca incluye claves globales (`jitoEnabled`, `jitoEndpoint`, `jitoBundleTipSol`, `snipeEarly`, RPC ni límites).
 */
export function buildPersonalSettingsPatch(
  baseline: PersonalTradingBaseline,
  parsed: { buy: number; sell: number; prio: number; jitoTip: number },
): PersonalTradingPatch {
  const patch: PersonalTradingPatch = {};
  if (parsed.buy !== baseline.slippageBuyPct) patch.slippageBuyPct = parsed.buy;
  if (parsed.sell !== baseline.slippageSellPct) patch.slippageSellPct = parsed.sell;
  if (parsed.prio !== baseline.priorityFeeSol) patch.priorityFeeSol = parsed.prio;
  if (parsed.jitoTip !== baseline.jitoTipSol) patch.jitoTipSol = parsed.jitoTip;
  return patch;
}
