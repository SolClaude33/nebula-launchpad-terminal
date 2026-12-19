// Textos de tiempos y market cap de un lanzamiento. Aparte del borrador para que el Live no cargue el asistente entero.

/** Market cap en USD, compacto: $850 · $12,5K · $1,2M. */
export const fmtMc = (usd: number) => {
  const f = (v: number) => v.toLocaleString("es-ES", { maximumFractionDigits: v >= 100 ? 0 : 1 });
  if (usd >= 1_000_000) return `$${f(usd / 1_000_000)}M`;
  if (usd >= 1000) return `$${f(usd / 1000)}K`;
  return `$${f(usd)}`;
};

/** Tiempo desde la creación, legible: 850 ms · 2,5 s · 1 min 30 s. */
export const fmtAfter = (ms: number) => {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: 1 })} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m} min ${s} s` : `${m} min`;
};

/** Milisegundos con separador de miles (1.500 ms). */
export const fmtMs = (ms: number) => `${ms.toLocaleString("es-ES", { useGrouping: "always" } as Intl.NumberFormatOptions)} ms`;
