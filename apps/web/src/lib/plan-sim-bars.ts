// Transformación pura de eventos simulados en velas de 1 s (tiempo real honesto) o Por operación (paso a paso).

export type SimPointLike = { id: string; kind: "buy" | "sell"; at: number; lamports: string; tokens: string; mcLamports: string };
export type SimActorLike = { id?: string; walletId: string; role: "dev" | "bundle" | "snipe"; badge: string; pct?: number; mcUsd?: number };

export type SimBar<P extends SimPointLike = SimPointLike, A extends SimActorLike = SimActorLike> = {
  slot: number;
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  buy: number;
  sell: number;
  events: { p: P; a: A | undefined; mcAfter: number }[];
};

export const simSecLabel = (sec: number) =>
  sec < 0 ? "" : sec < 60 ? `T+${sec} s` : `T+${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;

const fmtAt = (ms: number) =>
  ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: 1 })} s` : `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")} min`;

/** Velas de 1 s a partir de los eventos: la primera abre en el market cap de partida y cada una en el cierre de la anterior. */
export function secondsOf<P extends SimPointLike, A extends SimActorLike>(points: P[], start: number, val: (l: string) => number, actors: Map<string, A>): SimBar<P, A>[] {
  const out: SimBar<P, A>[] = [];
  let last = start;
  for (const p of points) {
    const sec = Math.floor(p.at / 1000);
    let s = out[out.length - 1];
    if (!s || s.slot !== sec) {
      s = { slot: sec, label: simSecLabel(sec), open: last, high: last, low: last, close: last, buy: 0, sell: 0, events: [] };
      out.push(s);
    }
    const v = val(p.mcLamports);
    s.high = Math.max(s.high, v);
    s.low = Math.min(s.low, v);
    s.close = v;
    last = v;
    if (p.kind === "buy") s.buy += Number(p.lamports) / 1e9;
    else s.sell += Number(p.lamports) / 1e9;
    s.events.push({ p, a: actors.get(p.id), mcAfter: v });
  }
  return out;
}

/**
 * Vista alternativa «Por operación»: cada operación real del plan es su propia vela consecutiva (#1, #2…),
 * separando eventos que ocurren en el mismo segundo (p. ej. dev + bundle en T+0) sin inventar precios ni huecos.
 */
export function opsOf<P extends SimPointLike, A extends SimActorLike>(points: P[], start: number, val: (l: string) => number, actors: Map<string, A>): SimBar<P, A>[] {
  const out: SimBar<P, A>[] = [];
  let last = start;
  points.forEach((p, idx) => {
    const v = val(p.mcLamports);
    const open = last;
    const high = Math.max(open, v);
    const low = Math.min(open, v);
    const sol = Number(p.lamports) / 1e9;
    out.push({
      slot: idx,
      label: `#${idx + 1} · T+${fmtAt(p.at)}`,
      open,
      high,
      low,
      close: v,
      buy: p.kind === "buy" ? sol : 0,
      sell: p.kind === "sell" ? sol : 0,
      events: [{ p, a: actors.get(p.id), mcAfter: v }],
    });
    last = v;
  });
  return out;
}
