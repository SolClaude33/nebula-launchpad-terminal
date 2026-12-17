// Encuadre y espaciado específicos del gráfico EN VIVO (inspiración visual Axiom/GMGN).
// Separado deliberadamente de `chart-math.ts` para dejar intacto el gráfico de simulación del plan.

export const LIVE_DEFAULT_BAR_SPACING = 13;
export const LIVE_MAX_BAR_SPACING = 22;
export const LIVE_MIN_BAR_SPACING = 1.2;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Calcula un rango lógico inicial deliberado para el gráfico Live:
 * - Con pocas operaciones, evita pegar las velas al borde izquierdo y evita dejar el 90 % derecho vacío:
 *   posiciona la acción reciente en la zona centro-derecha con un margen de avance útil (~18 % a 26 %) a la derecha,
 *   con velas de presencia nítida (14 a 19 px) sin convertirse nunca en bloques gigantes.
 * - Con muchas operaciones, llena el lienzo con espaciado uniforme legible (9 a 13 px) y margen de avance (~14 %)
 *   para las velas entrantes y las etiquetas del eje derecho.
 * - En modo `whole` («Todo»), muestra todo el historial disponible si supera la ventana base, o encuadra la
 *   actividad en la zona útil con margen derecho si el historial aún es corto.
 * No inventa velas, precios ni tiempos: únicamente define el encuadre (`from`..`to`) sobre índices reales.
 */
export function computeLiveRange(opts: {
  dataCount: number;
  total: number;
  widthPx?: number;
  mode: "fresh" | "whole" | "recent";
}): { from: number; to: number } {
  const w = Math.max(240, opts.widthPx && Number.isFinite(opts.widthPx) ? opts.widthPx : 840);
  const dataCount = Math.max(1, Math.floor(opts.dataCount));
  const total = Math.max(dataCount, Math.floor(opts.total));

  // Espaciado objetivo adaptado a la densidad real de actividad y al ancho del lienzo
  let targetSpacing: number;
  if (dataCount <= 6) {
    targetSpacing = clamp(w / 44, 14, 19);
  } else if (dataCount <= 18) {
    targetSpacing = clamp(w / 54, 12, 16);
  } else if (dataCount <= 45) {
    targetSpacing = clamp(w / 68, 10, 14);
  } else {
    targetSpacing = clamp(w / 82, 8.5, 12.5);
  }

  const visibleSlots = clamp(Math.round(w / targetSpacing), 32, 115);
  // Anclar siempre sobre la última vela REAL (`dataCount - 1`), nunca sobre decenas de huecos de reloj vacío:
  // si pasan 2 minutos sin nuevos trades en 1s, las velas reales siguen centradas/encuadradas con margen útil
  // a la derecha en lugar de quedar expulsadas hacia el borde izquierdo.
  const trailingGaps = Math.max(0, total - dataCount);
  const visibleTrailing = Math.min(trailingGaps, Math.round(visibleSlots * 0.12));
  const lastReal = dataCount - 1;

  if (opts.mode === "whole") {
    if (dataCount > Math.round(visibleSlots * 0.84)) {
      const rightPad = clamp(Math.round(dataCount * 0.1), 4, 20);
      const leftPad = clamp(Math.round(dataCount * 0.03), 2, 6);
      return { from: -leftPad, to: lastReal + rightPad };
    }
    const rightMargin = Math.max(6, Math.round(visibleSlots * (dataCount <= 10 ? 0.25 : 0.19)));
    const to = lastReal + rightMargin;
    return { from: to - visibleSlots, to };
  }

  // Modo `fresh` (1s en lanzamientos nuevos con reloj vivo) y `recent` (5s / 15s / 1m / 5m):
  // ancla sobre la acción real (más un pequeño avance de reloj vivo) dejando margen de avance útil a la derecha.
  const marginFrac = dataCount <= 8 ? 0.24 : dataCount <= 25 ? 0.18 : 0.14;
  const rightMargin = Math.max(5, Math.round(visibleSlots * marginFrac));
  const to = lastReal + Math.max(rightMargin, visibleTrailing + 4);
  return { from: to - visibleSlots, to };
}

/**
 * Decide si una línea de referencia horizontal (p. ej. Compra media / Venta media) puede mostrar su etiqueta
 * en el eje derecho sin colisionar visualmente con otras etiquetas ya ocupadas (p. ej. el precio actual).
 */
export function canShowAxisLabel(price: number, occupied: number[], span: number, minGapFrac = 0.055): boolean {
  if (!Number.isFinite(price) || price <= 0) return false;
  const minGap = Math.max(span * minGapFrac, price * 0.008);
  return occupied.every((other) => Math.abs(price - other) >= minGap);
}
