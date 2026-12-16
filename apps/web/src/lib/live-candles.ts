// El índice se llena desde ambos extremos. El orden de llegada no determina el cierre de una vela.
export type Point = [ts: number, slot: number, seq: number, mc: number, lamports: number];
export type Second = { time: number; first: Point; last: Point; high: number; low: number; volume: number };
export type Candle = { time: number; open: number; high: number; low: number; close: number; vol: number };

const order = (a: Point, b: Point) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Conserva solo OHLC y volumen por segundo, con las dos referencias necesarias para unir páginas partidas. */
export function mergeSeconds(previous: Second[], points: Point[]) {
  if (!points.length) return previous;
  const changes = new Map<number, Second>();
  for (const p of points) {
    const time = Math.floor(p[0] / 1000);
    const old = changes.get(time);
    if (!old) changes.set(time, { time, first: p, last: p, high: p[3], low: p[3], volume: p[4] });
    else {
      if (order(p, old.first) < 0) old.first = p;
      if (order(p, old.last) > 0) old.last = p;
      old.low = Math.min(old.low, p[3]);
      old.high = Math.max(old.high, p[3]);
      old.volume += p[4];
    }
  }
  const incoming = [...changes.values()].sort((a, b) => a.time - b.time);
  if (!previous.length || previous[previous.length - 1].time < incoming[0].time) return previous.concat(incoming);
  if (incoming[incoming.length - 1].time < previous[0].time) return incoming.concat(previous);
  const merged: Second[] = [];
  let i = 0;
  for (const bar of incoming) {
    while (i < previous.length && previous[i].time < bar.time) merged.push(previous[i++]);
    const old = previous[i];
    if (old?.time === bar.time) {
      if (order(old.first, bar.first) < 0) bar.first = old.first;
      if (order(old.last, bar.last) > 0) bar.last = old.last;
      bar.high = Math.max(old.high, bar.high);
      bar.low = Math.min(old.low, bar.low);
      bar.volume += old.volume;
      i++;
    }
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
