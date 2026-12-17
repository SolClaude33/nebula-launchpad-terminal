// El índice se llena desde ambos extremos. El orden de llegada no determina el cierre de una vela.
export type Point = [ts: number, slot: number, seq: number, mc: number, lamports: number];
export type Second = { time: number; first: Point; last: Point; high: number; low: number; volume: number; seqs?: Set<number> };
export type Candle = { time: number; open: number; high: number; low: number; close: number; vol: number };

export const LIVE_FRAMES = [
  { id: "Todo", sec: 0 },
  { id: "1s", sec: 1 },
  { id: "5s", sec: 5 },
  { id: "15s", sec: 15 },
  { id: "1m", sec: 60 },
  { id: "5m", sec: 300 },
] as const;
export type LiveFrameId = (typeof LIVE_FRAMES)[number]["id"];
export type ChartMetric = "mc" | "price";

const order = (a: Point, b: Point) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function findSecond(arr: Second[], time: number): Second | undefined {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = arr[mid].time;
    if (t === time) return arr[mid];
    if (t < time) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

/**
 * Conserva OHLC y volumen por segundo, con deduplicación exacta por `seq` para que páginas
 * solapadas, reintentos o trades tardíos nunca dupliquen volumen ni alteren OHLC.
 */
export function mergeSeconds(previous: Second[], points: Point[]) {
  if (!points.length) return previous;
  const touched = new Map<number, Second>();
  let changed = false;

  for (const p of points) {
    const time = Math.floor(p[0] / 1000);
    const seq = p[2];
    let bar = touched.get(time);
    if (!bar) {
      const existing = findSecond(previous, time);
      if (existing) {
        const known = existing.seqs ?? new Set<number>([existing.first[2], existing.last[2]]);
        if (known.has(seq)) continue;
        bar = {
          time,
          first: existing.first,
          last: existing.last,
          high: existing.high,
          low: existing.low,
          volume: existing.volume,
          seqs: new Set(known),
        };
        touched.set(time, bar);
      } else {
        bar = { time, first: p, last: p, high: p[3], low: p[3], volume: p[4], seqs: new Set([seq]) };
        touched.set(time, bar);
        changed = true;
        continue;
      }
    }
    if (bar.seqs!.has(seq)) continue;
    bar.seqs!.add(seq);
    if (order(p, bar.first) < 0) bar.first = p;
    if (order(p, bar.last) > 0) bar.last = p;
    bar.low = Math.min(bar.low, p[3]);
    bar.high = Math.max(bar.high, p[3]);
    bar.volume += p[4];
    changed = true;
  }

  if (!changed) return previous;
  const incoming = [...touched.values()].sort((a, b) => a.time - b.time);
  if (!previous.length || previous[previous.length - 1].time < incoming[0].time) return previous.concat(incoming);
  if (incoming[incoming.length - 1].time < previous[0].time) return incoming.concat(previous);
  const merged: Second[] = [];
  let i = 0;
  for (const bar of incoming) {
    while (i < previous.length && previous[i].time < bar.time) merged.push(previous[i++]);
    if (previous[i]?.time === bar.time) i++;
    merged.push(bar);
  }
  return merged.concat(previous.slice(i));
}

export function candlesOf(seconds: Second[], sec: number, toValue: (mc: number) => number): Candle[] {
  const out: Candle[] = [];
  for (const s of seconds) {
    const time = Math.floor(s.time / sec) * sec;
    const last = out.at(-1);
    const close = toValue(s.last[3]);
    if (last?.time === time) {
      last.high = Math.max(last.high, toValue(s.high));
      last.low = Math.min(last.low, toValue(s.low));
      last.close = close;
      last.vol += s.volume / 1e9;
    } else {
      const open = last?.close ?? toValue(s.first[3]);
      out.push({ time, open, high: Math.max(open, toValue(s.high)), low: Math.min(open, toValue(s.low)), close, vol: s.volume / 1e9 });
    }
  }
  return out;
}

/**
 * Convierte un market cap en lamports a la métrica y moneda elegidas (MCap o Precio por token, USD o SOL).
 * Si `metric === "price"` y no hay `supplyTokens` válida (> 0), devuelve `NaN` para nunca mostrar capitalización como precio.
 */
export function mcToValue(mcLamports: number, opts: { metric: ChartMetric; solUsd: number | null; supplyTokens: number }): number {
  const solMc = mcLamports / 1e9;
  if (opts.metric === "price") {
    if (!(opts.supplyTokens > 0) || !Number.isFinite(opts.supplyTokens)) return NaN;
    const priceSol = solMc / opts.supplyTokens;
    return opts.solUsd ? priceSol * opts.solUsd : priceSol;
  }
  return opts.solUsd ? solMc * opts.solUsd : solMc;
}

/**
 * Marco temporal por defecto según la preferencia de Apariencia y la edad del token (referencia 3d02344):
 * - En automático: 1 s en lanzamientos nuevos (< 20 min) y 15 s en tokens anteriores.
 * - Si el usuario fijó un marco concreto en Apariencia, se respeta.
 */
export function defaultLiveFrame(opts: {
  pref: "auto" | LiveFrameId;
  createdAt: number | null;
  firstSecond: number | null;
  nowMs?: number;
}): LiveFrameId {
  if (opts.pref !== "auto") return opts.pref;
  const now = opts.nowMs ?? Date.now();
  const originMs = opts.createdAt ?? (opts.firstSecond !== null ? opts.firstSecond * 1000 : null);
  if (originMs !== null && now - originMs < 20 * 60_000) return "1s";
  return "15s";
}
