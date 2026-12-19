// Lógica pura de geometría, redimensionado por bordes/esquinas/teclado, persistencia por cuenta y validación/parcheo
// de ajustes personales para la ventana flotante Instant Trade (`instant-trade.tsx`).
import { JITO_MIN_TIP_SOL, SlippagePct, SLIPPAGE_RANGE } from "@nebula/shared";
import { parsePlainDecimal, presetLamports } from "./live-presets";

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

export type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export type ResizeCorner = "nw" | "ne" | "sw" | "se";

export type InstantPrefs = {
  x: number;
  y: number;
  w: number;
  h: number;
  min: boolean;
  walletsOpen: boolean;
  /** Modo degen: «Vender dev» y «Nuke all» venden al primer clic, sin confirmar. */
  degen: boolean;
};

export const DEFAULT_INSTANT_PREFS: InstantPrefs = {
  x: -1,
  y: -1,
  w: INSTANT_DEFAULT_W,
  h: INSTANT_DEFAULT_H,
  min: true,
  walletsOpen: true,
  degen: false,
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
    degen: bool(o.degen, DEFAULT_INSTANT_PREFS.degen),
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
    degen: p.degen,
  });
}

export type ViewportInfo = {
  width: number;
  height: number;
  zoom: number;
  min: boolean;
  settingsOpen?: boolean;
  actualWidth?: number;
  actualHeight?: number;
};

function viewportBounds(vp: { width: number; height: number; zoom: number }) {
  const z = Math.max(0.5, Number.isFinite(vp.zoom) ? vp.zoom : 1);
  const vw = Math.max(320, vp.width / z);
  const vh = Math.max(320, vp.height / z);
  const pad = 8;
  const statusClear = 34;
  const maxW = Math.max(220, Math.min(INSTANT_MAX_W, Math.floor(vw - pad * 2)));
  const minW = Math.min(INSTANT_MIN_W, maxW);
  const maxH = Math.max(200, Math.floor(vh - statusClear - pad));
  const minH = Math.min(INSTANT_MIN_H, maxH);
  return { vw, vh, pad, statusClear, minW, maxW, minH, maxH };
}

/**
 * Elige la esquina orientada hacia el mayor espacio libre del viewport (p. ej. `nw` desde el anclaje
 * inferior derecho por defecto, `ne` desde inferior izquierdo, `sw` desde superior derecho).
 */
export function choosePrimaryResizeCorner(
  rect: { x: number; y: number; w: number; h: number },
  vp: { width: number; height: number; zoom: number },
): ResizeCorner {
  const { vw, vh, pad, statusClear } = viewportBounds(vp);
  const spaceLeft = Math.max(0, rect.x - pad);
  const spaceRight = Math.max(0, vw - pad - (rect.x + rect.w));
  const spaceTop = Math.max(0, rect.y - pad);
  const spaceBottom = Math.max(0, vh - statusClear - (rect.y + rect.h));
  const horiz = spaceLeft > spaceRight ? "w" : "e";
  const vert = spaceTop > spaceBottom ? "n" : "s";
  return `${vert}${horiz}` as ResizeCorner;
}

/** Limita posición y tamaño expandido al viewport efectivo (con `uiZoom()` de 1.14, barra de estado y medidas reales). */
export function clampInstantRect(
  rect: { x: number; y: number; w: number; h: number },
  vp: ViewportInfo,
): { x: number; y: number; w: number; h: number } {
  const { vw, vh, pad, statusClear, minW, maxW, minH, maxH } = viewportBounds(vp);

  const w = Math.round(Math.max(minW, Math.min(maxW, rect.w)));
  const h = Math.round(Math.max(minH, Math.min(maxH, rect.h)));

  const measuredW = typeof vp.actualWidth === "number" && vp.actualWidth > 0 ? vp.actualWidth : undefined;
  const measuredH = typeof vp.actualHeight === "number" && vp.actualHeight > 0 ? vp.actualHeight : undefined;

  const boxW = vp.min
    ? vp.settingsOpen
      ? Math.min(measuredW ?? Math.max(w, INSTANT_SETTINGS_MIN_W), maxW)
      : Math.min(measuredW ?? INSTANT_PILL_W, maxW)
    : Math.min(measuredW ?? w, maxW);
  const boxH = vp.min
    ? vp.settingsOpen
      ? Math.min(measuredH ?? INSTANT_SETTINGS_MIN_H, maxH)
      : Math.min(measuredH ?? INSTANT_PILL_H, maxH)
    : Math.min(measuredH ?? h, maxH);

  const maxX = Math.max(pad, Math.floor(vw - boxW - pad));
  const maxY = Math.max(pad, Math.floor(vh - statusClear - boxH));
  const x = Math.round(Math.max(pad, Math.min(maxX, rect.x)));
  const y = Math.round(Math.max(pad, Math.min(maxY, rect.y)));

  return { x, y, w, h };
}

/**
 * Calcula el nuevo rectángulo al arrastrar cualquiera de los 4 bordes o 4 esquinas (`n`, `s`, `e`, `w`, `ne`, `nw`, `se`, `sw`),
 * manteniendo anclado el borde opuesto (así desde abajo a la derecha se crece naturalmente tirando hacia arriba/izquierda).
 */
export function resizeInstantRect(
  start: { x: number; y: number; w: number; h: number },
  edge: ResizeEdge,
  dx: number,
  dy: number,
  vp: { width: number; height: number; zoom: number },
): { x: number; y: number; w: number; h: number } {
  const { vw, vh, pad, statusClear, minW, maxW, minH, maxH } = viewportBounds(vp);

  let x = start.x;
  let y = start.y;
  let w = start.w;
  let h = start.h;

  if (edge === "e" || edge === "ne" || edge === "se") {
    const maxFromLeft = Math.max(minW, Math.min(maxW, Math.floor(vw - pad - start.x)));
    w = Math.round(Math.max(minW, Math.min(maxFromLeft, start.w + dx)));
  } else if (edge === "w" || edge === "nw" || edge === "sw") {
    const rightEdge = start.x + start.w;
    const maxFromRight = Math.max(minW, Math.min(maxW, Math.floor(rightEdge - pad)));
    w = Math.round(Math.max(minW, Math.min(maxFromRight, start.w - dx)));
    x = Math.round(rightEdge - w);
  }

  if (edge === "s" || edge === "se" || edge === "sw") {
    const maxFromTop = Math.max(minH, Math.min(maxH, Math.floor(vh - statusClear - start.y)));
    h = Math.round(Math.max(minH, Math.min(maxFromTop, start.h + dy)));
  } else if (edge === "n" || edge === "ne" || edge === "nw") {
    const bottomEdge = start.y + start.h;
    const maxFromBottom = Math.max(minH, Math.min(maxH, Math.floor(bottomEdge - pad)));
    h = Math.round(Math.max(minH, Math.min(maxFromBottom, start.h - dy)));
    y = Math.round(bottomEdge - h);
  }

  return clampInstantRect({ x, y, w, h }, { width: vp.width, height: vp.height, zoom: vp.zoom, min: false });
}

/**
 * Redimensionado por teclado (`dw`/`dh` en píxeles): crece hacia el espacio libre disponible incluso desde
 * el anclaje inicial abajo a la derecha sin obligar a mover el panel antes.
 */
export function keyboardResizeInstantRect(
  start: { x: number; y: number; w: number; h: number },
  delta: { dw: number; dh: number },
  vp: { width: number; height: number; zoom: number },
): { x: number; y: number; w: number; h: number } {
  const { vw, vh, pad, statusClear, minW, maxW, minH, maxH } = viewportBounds(vp);
  let x = start.x;
  let y = start.y;
  let w = start.w;
  let h = start.h;

  if (delta.dw !== 0) {
    const nextW = Math.round(Math.max(minW, Math.min(maxW, start.w + delta.dw)));
    const actualDw = nextW - start.w;
    const spaceLeft = start.x - pad;
    const spaceRight = vw - pad - (start.x + start.w);
    if (actualDw > 0) {
      // Crecer: usar espacio a la derecha si existe, y el resto desplazar hacia la izquierda
      const growRight = Math.min(actualDw, Math.max(0, Math.floor(spaceRight)));
      const growLeft = actualDw - growRight;
      x = Math.max(pad, start.x - growLeft);
    } else if (actualDw < 0 && spaceRight < spaceLeft) {
      // Achicar estando pegado a la derecha: mantener anclado el borde derecho
      x = start.x - actualDw;
    }
    w = nextW;
  }

  if (delta.dh !== 0) {
    const nextH = Math.round(Math.max(minH, Math.min(maxH, start.h + delta.dh)));
    const actualDh = nextH - start.h;
    const spaceTop = start.y - pad;
    const spaceBottom = vh - statusClear - (start.y + start.h);
    if (actualDh > 0) {
      // Crecer: usar espacio abajo si existe, y el resto desplazar hacia arriba
      const growBottom = Math.min(actualDh, Math.max(0, Math.floor(spaceBottom)));
      const growTop = actualDh - growBottom;
      y = Math.max(pad, start.y - growTop);
    } else if (actualDh < 0 && spaceBottom < spaceTop) {
      // Achicar estando pegado abajo: mantener anclado el borde inferior
      y = start.y - actualDh;
    }
    h = nextH;
  }

  return clampInstantRect({ x, y, w, h }, { width: vp.width, height: vp.height, zoom: vp.zoom, min: false });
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

/** Formatea un número (incluidas fees muy pequeñas como `1e-7`) como decimal simple válido con coma, nunca en notación científica. */
export function formatDecimalInput(v: number): string {
  if (!Number.isFinite(v)) return "";
  if (v === 0) return "0";
  const raw = String(v);
  if (!/[eE]/.test(raw)) return raw.replace(".", ",");
  const fixed = v.toFixed(9).replace(/\.?0+$/, "");
  return (fixed === "-0" ? "0" : fixed).replace(".", ",");
}

export function validateInstantTradingDraft(draft: InstantTradingDraft, jitoEnabled: boolean) {
  const buy = parsePlainDecimal(draft.buy, 1);
  const sell = parsePlainDecimal(draft.sell, 1);
  const prio = parsePlainDecimal(draft.prio, 9);
  const jitoTip = parsePlainDecimal(draft.jitoTip, 9);

  const presetLamportsList = draft.presets.map((p) => presetLamports(p));
  const presetErrors = presetLamportsList.map((lam) => (Number.isFinite(lam) ? null : "SOL válido (> 0, hasta 9 dec.)"));

  const errors = {
    buy: Number.isFinite(buy) && SlippagePct.safeParse(buy).success ? null : SLIPPAGE_RANGE,
    sell: Number.isFinite(sell) && SlippagePct.safeParse(sell).success ? null : SLIPPAGE_RANGE,
    prio: Number.isFinite(prio) && prio >= 0 && prio <= 0.1 ? null : "Entre 0 y 0,1 SOL (hasta 9 decimales)",
    jitoTip:
      Number.isFinite(jitoTip) && jitoTip >= (jitoEnabled ? JITO_MIN_TIP_SOL : 0) && jitoTip <= 1
        ? null
        : jitoEnabled
          ? `Entre ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} y 1 SOL`
          : "Entre 0 y 1 SOL (hasta 9 decimales)",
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
