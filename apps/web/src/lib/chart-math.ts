// Lógica pura de espaciado limitado, escala Y adaptativa honesta y formateo de eje sin etiquetas repetidas.
// Compartida entre el gráfico Live (`price-chart.tsx`) y la simulación del plan (`plan-chart.tsx`).

export const DEFAULT_BAR_SPACING = 10;
export const MAX_BAR_SPACING = 15;
export const MIN_VISIBLE_SLOTS = 48;

/**
 * Rango lógico inicial con espaciado limitado en píxeles: incluso con 1 a 5 operaciones las velas mantienen
 * un ancho fino y uniforme en lugar de estirarse como bloques gigantes (como ocurre con `fitContent`).
 */
export function computeLimitedRange(opts: {
  total: number;
  widthPx?: number;
  mode: "fresh" | "whole" | "recent";
  maxVisibleBars?: number;
  targetSpacingPx?: number;
}): { from: number; to: number } {
  const spacing = Math.min(MAX_BAR_SPACING, Math.max(6, opts.targetSpacingPx ?? 12));
  const widthSlots = opts.widthPx && opts.widthPx > 120 ? Math.ceil(opts.widthPx / spacing) : MIN_VISIBLE_SLOTS;
  const minSlots = Math.max(MIN_VISIBLE_SLOTS, Math.min(120, widthSlots));
  const total = Math.max(1, opts.total);
  if (opts.mode === "fresh") {
    return { from: -2, to: Math.max(minSlots, total) + 2 };
  }
  if (opts.mode === "whole") {
    if (total <= minSlots) return { from: -2, to: minSlots + 2 };
    return { from: -2, to: total + 3 };
  }
  const maxBars = Math.max(minSlots, opts.maxVisibleBars ?? 110);
  const span = Math.max(minSlots, Math.min(total, maxBars));
  if (total <= span) return { from: -2, to: span + 2 };
  return { from: total - span - 1, to: total + 3 };
}

/**
 * Escala Y adaptativa honesta:
 * - Impone un alto mínimo (8 % del valor medio) para que microcambios no parezcan saltos verticales.
 * - Solo integra líneas de referencia cercanas (+35 % arriba / -30 % abajo y sin más que duplicar el rango natural),
 *   de modo que objetivos lejanos nunca aplasten las velas.
 */
export function computeAdaptivePriceRange(
  minValue: number,
  maxValue: number,
  nearValues: number[] = [],
  minSpanFrac = 0.08,
): { minValue: number; maxValue: number } {
  const rawMin = Math.min(minValue, maxValue);
  const rawMax = Math.max(minValue, maxValue);
  const rawSpan = rawMax - rawMin;
  const mid = (rawMin + rawMax) / 2;
  const minSpan = Math.max(Math.abs(mid) * minSpanFrac, 1e-12);
  const baseSpan = Math.max(rawSpan, minSpan);
  let lo = Math.max(0, mid - baseSpan / 2);
  let hi = mid + baseSpan / 2;
  const maxAllowedSpan = baseSpan * 2.1;

  for (const v of nearValues) {
    if (!Number.isFinite(v) || v <= 0) continue;
    if (v > hi && v <= hi * 1.35 && v * 1.02 - lo <= maxAllowedSpan) {
      hi = v * 1.02;
    } else if (v < lo && v >= lo * 0.7 && hi - v * 0.98 <= maxAllowedSpan) {
      lo = Math.max(0, v * 0.98);
    }
  }
  return { minValue: lo, maxValue: hi };
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";
const toSub = (n: number) => String(n).split("").map((d) => SUB[Number(d)]).join("");

function decimalsForStep(step: number, minDec: number, maxDec: number) {
  if (!(step > 0) || !Number.isFinite(step)) return minDec;
  const needed = Math.max(0, Math.ceil(-Math.log10(step)));
  return Math.max(minDec, Math.min(maxDec, needed));
}

/**
 * Formatea una etiqueta del eje Y o tooltip adaptando la precisión al rango visible (`span`)
 * para evitar etiquetas repetidas por redondeo (p. ej. `$5K` varias veces seguidas).
 */
export function formatAxisValue(
  value: number,
  opts: { metric: "mc" | "price"; usd: boolean; span?: number },
): string {
  if (!Number.isFinite(value) || value <= 0) return opts.usd ? "$0" : "0 SOL";
  const step = opts.span && opts.span > 0 ? opts.span / 6 : value * 0.02;

  if (opts.metric === "price") {
    const prefix = opts.usd ? "$" : "";
    const suffix = opts.usd ? "" : " SOL";
    if (value >= 1) {
      const dec = decimalsForStep(step, 2, 4);
      return `${prefix}${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}${suffix}`;
    }
    if (value >= 0.01) {
      const dec = decimalsForStep(step, 3, 5);
      return `${prefix}${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}${suffix}`;
    }
    const zeros = Math.max(0, Math.floor(-Math.log10(value)) - 1);
    const rel = step / value;
    const sigDigits = rel < 0.005 ? 5 : rel < 0.03 ? 4 : 3;
    const scaled = Math.round(value * 10 ** (zeros + sigDigits));
    const digits = String(scaled).padStart(sigDigits, "0").slice(0, sigDigits);
    if (zeros < 3) return `${prefix}0,${"0".repeat(zeros)}${digits}${suffix}`;
    return `${prefix}0,0${toSub(zeros)}${digits}${suffix}`;
  }

  if (!opts.usd) {
    const dec = decimalsForStep(step, value >= 100 ? 1 : 2, 4);
    return `${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })} SOL`;
  }
  const abs = Math.abs(value);
  if (abs >= 1e9) {
    const dec = decimalsForStep(step / 1e9, 1, 3);
    return `$${(value / 1e9).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}B`;
  }
  if (abs >= 1e6) {
    const dec = decimalsForStep(step / 1e6, 1, 3);
    return `$${(value / 1e6).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}M`;
  }
  if (abs >= 1e3) {
    const dec = decimalsForStep(step / 1e3, 1, 3);
    return `$${(value / 1e3).toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}K`;
  }
  const dec = decimalsForStep(step, abs >= 100 ? 0 : 2, 2);
  return `$${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}
