// Encuadre y espaciado específicos del gráfico EN VIVO (inspiración visual Axiom/GMGN).
// Separado deliberadamente de `chart-math.ts` para dejar intacto el gráfico de simulación del plan.
import { formatAxisValue } from "./chart-math";

/** Espaciado por defecto entre centros de vela (px): ~6 px -> cuerpo de 4-5 px, hueco limpio y mecha centrada de 1 px. */
export const LIVE_DEFAULT_BAR_SPACING = 6;
/** Espaciado máximo al hacer zoom manual: fluido con detalle sin degenerar en bloques gigantes. */
export const LIVE_MAX_BAR_SPACING = 15;
/** Espaciado mínimo para historiales largos (300-600+ velas finas). */
export const LIVE_MIN_BAR_SPACING = 1.5;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Replica el ancho de cuerpo real (en px CSS) que dibuja `lightweight-charts` v5 (`PaneRendererCandlesticks`)
 * para un `barSpacing` dado y `pixelRatio`, útil para validar la densidad y grosor de velas.
 */
export function estimateLiveCandleBodyPx(barSpacing: number, pixelRatio = 1): number {
  const dpr = Math.max(1, pixelRatio);
  let bw: number;
  if (barSpacing >= 2.5 && barSpacing <= 4) {
    bw = Math.floor(3 * dpr);
  } else {
    const coeff = 1 - (0.2 * Math.atan(Math.max(4, barSpacing) - 4)) / (Math.PI * 0.5);
    const res = Math.floor(barSpacing * coeff * dpr);
    bw = Math.max(Math.floor(dpr), Math.min(res, Math.floor(barSpacing * dpr)));
  }
  const wickW = Math.floor(dpr);
  if (bw >= 2 && wickW % 2 !== bw % 2) bw -= 1;
  return bw / dpr;
}

/**
 * Calcula el rango lógico inicial (`from`..`to`) del gráfico Live inspirado en Axiom y GMGN:
 * - Con pocas operaciones (5 a 40 velas), NO agranda las velas para llenar el ancho: mantiene centros
 *   separados ~5,8 a 6,4 px (cuerpos rectos de 3 a 5 px y mechas de 1 px), encuadrando la acción en la
 *   zona centro-derecha con un margen de avance útil (~24-28 %) a la derecha.
 * - Con actividad intermedia (41 a 120 velas), transiciona suavemente entre 4,4 y 6 px entre centros.
 * - Con historial largo (150 a 400+ velas), elimina el tope artificial de 115 slots y muestra las velas
 *   finas a 2 a 4 px entre centros (cuerpos de 2-3 px) con margen derecho discreto.
 * No inventa velas, precios ni tiempos: únicamente define el encuadre sobre índices reales.
 */
export function computeLiveRange(opts: {
  dataCount: number;
  total: number;
  widthPx?: number;
  mode: "fresh" | "whole" | "recent";
}): { from: number; to: number } {
  const w = Math.max(240, opts.widthPx && Number.isFinite(opts.widthPx) ? opts.widthPx : 860);
  const dataCount = Math.max(1, Math.floor(opts.dataCount));
  const total = Math.max(dataCount, Math.floor(opts.total));
  const lastReal = dataCount - 1;
  const trailingGaps = Math.max(0, total - dataCount);

  // 1) Historial escaso (5..40 velas): velas finas de ~6 px entre centros (cuerpos 3-5 px), nunca agrandadas
  if (dataCount <= 40) {
    const targetSpacing = clamp(6.0, 5.2, 6.8);
    const visibleSlots = Math.max(48, Math.round(w / targetSpacing));
    const visibleTrailing = Math.min(trailingGaps, Math.round(visibleSlots * 0.14));
    const marginFrac = dataCount <= 15 ? 0.26 : 0.21;
    const rightMargin = Math.max(12, Math.round(visibleSlots * marginFrac));
    const to = lastReal + Math.max(rightMargin, visibleTrailing + 6);
    return { from: to - visibleSlots, to };
  }

  // 2) Actividad intermedia (41..120 velas): transición suave de 6 px a 4,4 px entre centros
  if (dataCount <= 120) {
    const t = (dataCount - 40) / 80;
    const targetSpacing = clamp(6.0 - t * 1.6, 4.4, 6.0);
    const visibleSlots = Math.max(60, Math.round(w / targetSpacing));
    const visibleTrailing = Math.min(trailingGaps, Math.round(visibleSlots * 0.12));
    if (opts.mode === "whole" && dataCount > Math.round(visibleSlots * 0.82)) {
      const leftPad = clamp(Math.round(dataCount * 0.025), 2, 8);
      const rightPad = clamp(Math.round(dataCount * 0.14), 10, 26);
      return { from: -leftPad, to: lastReal + rightPad };
    }
    const rightMargin = Math.max(10, Math.round(visibleSlots * 0.17));
    const to = lastReal + Math.max(rightMargin, visibleTrailing + 6);
    return { from: to - visibleSlots, to };
  }

  // 3) Historial largo (>120 velas, p. ej. 150..400+): velas muy finas a 2..4 px entre centros sin tope de 115
  if (opts.mode === "whole") {
    const leftPad = clamp(Math.round(dataCount * 0.02), 2, 10);
    const rightPad = clamp(Math.round(dataCount * 0.10), 12, 36);
    const fullSpan = dataCount + leftPad + rightPad;
    const fullSpacing = w / fullSpan;
    if (fullSpacing >= 2.0 && fullSpacing <= 4.0) {
      return { from: -leftPad, to: lastReal + rightPad };
    }
    if (fullSpacing > 4.0) {
      // Pantalla ancha con ~130-180 velas: mantener densidad fina (<= 3,8 px) en lugar de engrosar
      const visibleSlots = Math.round(w / 3.7);
      const rightMargin = Math.max(12, Math.round(visibleSlots * 0.15));
      const to = lastReal + rightMargin;
      return { from: to - visibleSlots, to };
    }
    // Historial muy largo (>400-600 velas): mostrar todo mientras quepa sobre minBarSpacing
    if (fullSpacing >= LIVE_MIN_BAR_SPACING) {
      return { from: -leftPad, to: lastReal + rightPad };
    }
    const maxSlots = Math.max(160, Math.floor(w / LIVE_MIN_BAR_SPACING));
    const rightMargin = Math.max(12, Math.round(maxSlots * 0.10));
    const to = lastReal + rightMargin;
    return { from: to - maxSlots, to };
  }

  // Modos `recent` / `fresh` con historial largo: 2,4..3,8 px entre centros
  const minSlots = Math.round(w / 3.8);
  const maxSlots = Math.round(w / 2.4);
  const visibleSlots = Math.max(120, clamp(Math.round(dataCount * 1.15), minSlots, maxSlots));
  const visibleTrailing = Math.min(trailingGaps, Math.round(visibleSlots * 0.10));
  const rightMargin = Math.max(12, Math.round(visibleSlots * 0.13));
  let to = lastReal + Math.max(rightMargin, visibleTrailing + 6);
  let from = to - visibleSlots;
  // Si el inicio del historial queda casi pegado al borde izquierdo, dar 6 slots de aire para no cortar la primera vela ni `DB`
  if (from > -6 && from < 4) {
    from = -6;
    to = from + visibleSlots;
  }
  return { from, to };
}

/**
 * Decide si una línea de referencia horizontal (p. ej. Compra media / Venta media) puede mostrar su etiqueta
 * en el eje derecho sin colisionar visualmente con otras etiquetas ya ocupadas (p. ej. el precio actual).
 */
export function canShowAxisLabel(price: number, occupied: number[], span: number, minGapFrac = 0.09): boolean {
  if (!Number.isFinite(price) || price <= 0) return false;
  const minGap = Math.max(span * minGapFrac, price * 0.012);
  return occupied.every((other) => Math.abs(price - other) >= minGap);
}

/**
 * Formateador específico del eje Y del gráfico Live:
 * nunca emite etiquetas negativas ni repetidas «$0» / «0 SOL» bajo cero en el margen del volumen,
 * sin alterar `formatAxisValue` compartido con el gráfico de simulación.
 */
export function formatLiveAxisValue(
  value: number,
  opts: { metric: "mc" | "price"; usd: boolean; span?: number },
): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  if (opts.span && opts.span > 0 && value < opts.span * 1e-5) return "";
  return formatAxisValue(value, opts);
}
