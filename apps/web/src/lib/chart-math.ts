// Lógica pura de espaciado limitado, escala Y adaptativa honesta, precisión de serie para microprecios
// y formateo de eje sin etiquetas repetidas (representación normalizada para evitar off-by-one y acarreos).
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

/**
 * `priceFormat` (`precision` y `minMove`) para `CandlestickSeries`: imprescindible en modo `Precio`,
 * donde los tokens de Pump.fun cotizan en microprecios (~1e-6 USD / ~1e-8 SOL) y el `minMove` por defecto
 * de lightweight-charts (`0.01`) colapsaría todas las etiquetas del eje Y.
 */
export function computeSeriesPriceFormat(
  metric: "mc" | "price",
  minValue: number,
  maxValue: number,
): { type: "price"; precision: number; minMove: number } {
  const ref = Math.max(Math.abs(maxValue), Math.abs(minValue), 0);
  if (metric === "mc") {
    if (!(ref > 0) || ref >= 100) return { type: "price", precision: 2, minMove: 0.01 };
    const precision = ref >= 1 ? 3 : 4;
    return { type: "price", precision, minMove: Number((10 ** -precision).toFixed(precision)) };
  }
  if (!(ref > 0)) return { type: "price", precision: 8, minMove: 1e-8 };
  const span = Math.max(Math.abs(maxValue - minValue), ref * 0.08);
  const step = Math.max(span / 12, ref * 1e-4);
  const precision = Math.min(12, Math.max(4, Math.ceil(-Math.log10(step)) + 1));
  return { type: "price", precision, minMove: Number((10 ** -precision).toFixed(precision)) };
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";
const toSub = (n: number) => String(n).split("").map((d) => SUB[Number(d)]).join("");

function decimalsForStep(step: number, minDec: number, maxDec: number) {
  if (!(step > 0) || !Number.isFinite(step)) return minDec;
  const needed = Math.max(0, Math.ceil(-Math.log10(step)));
  return Math.max(minDec, Math.min(maxDec, needed));
}

/**
 * Formatea un precio por token (USD o SOL) de forma pura y normalizada (`toExponential`),
 * compartida por cabecera (`TokenBar`) y gráfico (`PriceChart`, eje Y, líneas y tooltip):
 * - Microprecios (< 0,01): notación con subíndice `0,0₅176` (5 ceros tras la coma y luego 176),
 *   sin errores de `Math.log10`, sin ceros espurios (`0,0₄016`) y con acarreo limpio en potencias de 10.
 * - Misma representación decimal y unidad (`$...` / `... SOL`) en cabecera y gráfico.
 */
export function formatTokenPrice(
  value: number,
  opts: { usd: boolean; span?: number; sigDigits?: number },
): string {
  if (!Number.isFinite(value) || value <= 0) return opts.usd ? "$0" : "0 SOL";
  const prefix = opts.usd ? "$" : "";
  const suffix = opts.usd ? "" : " SOL";
  const hasSpan = typeof opts.span === "number" && opts.span > 0 && Number.isFinite(opts.span);
  const step = hasSpan ? opts.span! / 6 : value * 0.02;

  if (value >= 1) {
    const dec = hasSpan ? decimalsForStep(step, 2, 4) : 2;
    return `${prefix}${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}${suffix}`;
  }
  if (value >= 0.01) {
    const dec = hasSpan ? decimalsForStep(step, 3, 5) : 3;
    return `${prefix}${value.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}${suffix}`;
  }

  // Microprecio (< 0,01): elegir cifras significativas suficientes para distinguir ticks a distancia `step`
  let sig: number;
  if (typeof opts.sigDigits === "number") {
    sig = Math.max(1, Math.min(8, Math.round(opts.sigDigits)));
  } else if (hasSpan) {
    const valExp = Math.floor(Math.log10(value));
    const stepExp = step > 0 && Number.isFinite(step) ? Math.floor(Math.log10(step)) : valExp - 2;
    sig = Math.max(3, Math.min(6, valExp - stepExp + 1));
  } else {
    sig = 3;
  }

  // Normalizar tras redondear a `sig` cifras significativas (maneja cambios de orden de magnitud y acarreos automáticamente)
  const [mantStr, expPart] = value.toExponential(sig - 1).split("e");
  const exp = Number(expPart);
  if (exp >= -2) {
    // El redondeo cruzó hacia >= 0,01 (p. ej. 0,009999 -> 0,01)
    const rounded = Number(`${mantStr}e${exp}`);
    const dec = hasSpan ? decimalsForStep(step, 3, 5) : 3;
    return `${prefix}${rounded.toLocaleString("es-ES", { minimumFractionDigits: dec, maximumFractionDigits: dec })}${suffix}`;
  }
  const zeros = -exp - 1; // 1.76e-6 -> exp=-6 -> 5 ceros tras la coma: 0,00000176 -> 0,0₅176
  const rawDigits = mantStr.replace(".", "");
  const digits = rawDigits.replace(/0+$/, "") || rawDigits[0];
  if (zeros < 3) return `${prefix}0,${"0".repeat(zeros)}${digits}${suffix}`;
  return `${prefix}0,0${toSub(zeros)}${digits}${suffix}`;
}

/**
 * Formatea una etiqueta del eje Y o tooltip adaptando la precisión al rango visible (`span`)
 * para evitar etiquetas repetidas por redondeo.
 */
export function formatAxisValue(
  value: number,
  opts: { metric: "mc" | "price"; usd: boolean; span?: number },
): string {
  if (!Number.isFinite(value) || value <= 0) return opts.usd ? "$0" : "0 SOL";
  if (opts.metric === "price") {
    return formatTokenPrice(value, { usd: opts.usd, span: opts.span });
  }
  const step = opts.span && opts.span > 0 ? opts.span / 6 : value * 0.02;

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
