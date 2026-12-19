"use client";

// Datos del Live Workspace (REQ-LIVE-001): la interfaz solo lee la API local, que indexa la cadena.
// Trades con cursor cada segundo; holders y posición cada pocos segundos. Nunca se toca el RPC desde aquí.
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { FolderDto, WalletDto } from "@nebula/shared";
import { mergeSeconds, type Point, type Second } from "./live-candles";
import { api, ApiError } from "@/lib/api";
import { fmtSol, fmtUsd } from "@/lib/format";

export type Venue = "curve" | "migrating" | "pumpswap";
export type TokenInfo = {
  mint: string;
  venue: Venue;
  decimals: number;
  supply: string;
  creator: string;
  mayhem: boolean;
  priceLamports: number;
  marketCapLamports: string;
  graduationPct: number;
  graduationMcLamports: string;
  pool: string | null;
  padFeeBps: number;
  metadata: { name: string; symbol: string; uri: string } | null;
};
export type Trade = { seq: number; slot: number; signature: string; venue: "curve" | "pumpswap"; side: "buy" | "sell"; lamports: string; tokens: string; user: string; ts: number; mc: string; own: { id: string; label: string } | null };
export type Holder = { owner: string; amount: string; system: string | null; own: { id: string; label: string; role: string | null } | null };
export type PosItem = { walletId: string; label: string; address: string; role: string | null; lamports: string; tokens: string; costLamports: number; valueLamports: number; realizedLamports: number };
type Snapshot = {
  info: TokenInfo;
  token: { name: string | null; symbol: string | null; own: boolean; devAddress?: string | null; feeMode: string | null; links: { x: string; telegram: string; web: string } | null; createdAt: number | null; launchWallets?: string[]; /** las que salen en el Live: con un papel en el token o añadidas a mano */ projectWallets?: string[]; /** de esas, las añadidas a mano (se pueden quitar) */ addedWallets?: string[]; /** lanzamiento propio que creó este mint */ launchId?: string | null };
  trades: Trade[];
  cursor: number;
  historyBefore: number | null;
  stats: { trades: number; volumeLamports: string; buys: number; buyLamports: string };
  solUsd: { usd: number; publishedAt: number } | null;
  live: { ws: boolean; error: string | null; history: "ready" | "loading" | "retrying" };
};

type LiveState = {
  mint: string | null;
  info: TokenInfo | null;
  token: Snapshot["token"] | null;
  stats: Snapshot["stats"] | null;
  solUsd: Snapshot["solUsd"];
  feed: Snapshot["live"] | null;
  seconds: Second[];
  history: { before: number; through: number } | null;
  trades: Trade[];
  cursor: number;
  holders: { complete: boolean; count: number; items: Holder[] } | null;
  position: { priceLamports: number; items: PosItem[]; total: { tokens: string; costLamports: number; valueLamports: number; realizedLamports: number; lamports: string } } | null;
  wallets: WalletDto[];
  folders: FolderDto[];
  /** Wallets marcadas en el panel «Mis wallets» (alcance «Marcadas» del ticket y del Instant Trade) */
  picked: string[];
  setPicked: (ids: string[]) => void;
  error: { status: number; message: string } | null;
  tick: (primed?: PrimedLive | null) => Promise<void>;
  loadSide: (primed?: PrimedLive | null) => Promise<void>;
  loadWallets: (primed?: PrimedLive | null) => Promise<void>;
  reset: (mint: string) => void;
};

/**
 * Las primeras lecturas del Live, que el servidor web ya hizo al preparar la página (`lib/prime.ts`): llegan con ella,
 * en texto. `null` en una: no se pudo, se pide como siempre. Cada juego vale una sola vez (`id`): al volver atrás, el
 * navegador puede restaurar la página con datos viejos.
 */
export type PrimedLive = { id: string; mint: string } & Record<"snapshot" | "position" | "holders" | "wallets" | "folders", Promise<string | null>>;
const usedPrimed = new Set<string>();

/** La respuesta que ya venía con la página o, si no hay, la petición normal. */
async function first<T>(primed: Promise<string | null> | undefined, path: string): Promise<T> {
  let text: string | null = null;
  try {
    // `await`, nunca `.catch()`: lo que pasa el servidor es una promesa de React, y su `then` no devuelve otra
    text = (await primed) ?? null;
  } catch {}
  return text ? (JSON.parse(text) as T) : api<T>(path);
}

const MAX_TRADES = 4000;
/** Sondeo del Live con la pestaña a la vista. */
export const LIVE_POLL_MS = 350;
const inflight = new Set<string>();

export const useLive = create<LiveState>((set, get) => ({
  mint: null,
  info: null,
  token: null,
  stats: null,
  solUsd: null,
  feed: null,
  trades: [],
  seconds: [],
  history: null,
  cursor: 0,
  holders: null,
  position: null,
  wallets: [],
  folders: [],
  picked: [],
  setPicked: (ids) => set({ picked: ids }),
  error: null,
  reset: (mint) => set({ mint, info: null, token: null, stats: null, feed: null, trades: [], seconds: [], history: null, cursor: 0, holders: null, position: null, picked: [], error: null }),
  tick: async (primed) => {
    const { mint, cursor } = get();
    if (!mint) return;
    try {
      const s = await first<Snapshot>(primed?.snapshot, `/live/${mint}?after=${cursor}`);
      if (get().mint !== mint || get().cursor !== cursor) return;
      set((st) => {
        // Si dos sondeos se cruzan solo se acepta la respuesta del cursor vigente. Así no se duplica volumen.
        const trades = s.trades.length
          ? (() => {
              const bySeq = new Map<number, Trade>();
              for (const t of st.trades) bySeq.set(t.seq, t);
              for (const t of s.trades) bySeq.set(t.seq, t);
              return [...bySeq.values()].sort((a, b) => a.ts - b.ts || a.slot - b.slot || a.seq - b.seq).slice(-MAX_TRADES);
            })()
          : st.trades;
        const seconds = mergeSeconds(st.seconds, s.trades.map((t) => [t.ts, t.slot, t.seq, Number(t.mc), Number(t.lamports)]));
        const history = s.historyBefore ? { before: s.historyBefore, through: s.cursor } : st.history;
        // con el sondeo a 350 ms casi siempre llega lo mismo: se conserva la referencia para no repintar en balde
        const keep = <T,>(prev: T, next: T) => (prev !== null && JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        return { info: keep(st.info, s.info), token: keep(st.token, s.token), stats: keep(st.stats, s.stats), solUsd: keep(st.solUsd, s.solUsd), feed: keep(st.feed, s.live), cursor: s.cursor, trades, seconds, history, error: null };
      });
    } catch (e) {
      const err = e as ApiError;
      set({ error: { status: err.status, message: err.message } });
    }
  },
  // Holders y posición por separado (uno lento no retrasa al otro) y sin solapar peticiones
  loadSide: async (primed) => {
    const { mint } = get();
    if (!mint) return;
    const one = async <K extends "holders" | "position">(key: K, path: string) => {
      if (inflight.has(key)) return;
      inflight.add(key);
      try {
        const v = await first<LiveState[K]>(primed?.[key], path);
        if (get().mint === mint) set({ [key]: v } as Pick<LiveState, K>);
      } catch {
      } finally {
        inflight.delete(key);
      }
    };
    await Promise.all([one("holders", `/live/${mint}/holders`), one("position", `/live/${mint}/position`)]);
  },
  loadWallets: async (primed) => {
    try {
      const [w, f] = await Promise.all([first<{ wallets: WalletDto[] }>(primed?.wallets, "/wallets"), first<{ folders: FolderDto[] }>(primed?.folders, "/folders")]);
      set({ wallets: w.wallets.filter((x) => x.kind === "wallet" && !x.archived), folders: f.folders });
    } catch {}
  },
}));

/**
 * Arranca el sondeo del mint mientras el workspace está montado (`enabled`: falso mientras el token aún no existe).
 * `eager` (lanzamiento propio recién creado): mientras no hay datos se reintenta cada 300 ms.
 * `primed`: las primeras lecturas, si ya venían con la página.
 */
export function useLiveFeed(mint: string, enabled = true, eager = false, primed: PrimedLive | null = null) {
  useEffect(() => {
    const st = useLive.getState();
    st.reset(mint);
    if (!enabled) return;
    const fresh = primed && primed.mint === mint && !usedPrimed.has(primed.id) ? primed : null;
    // gastado en cuanto se lee (no antes: en desarrollo React monta dos veces seguidas)
    if (fresh) void fresh.snapshot.then(() => usedPrimed.add(fresh.id), () => usedPrimed.add(fresh.id));
    void st.loadWallets(fresh);
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    const loop = async (primed?: PrimedLive | null) => {
      const had = !!useLive.getState().info;
      await useLive.getState().tick(primed);
      const st = useLive.getState();
      // el token acaba de aparecer (recién lanzado): sus wallets y holders, ya, sin esperar al ciclo de 4 s
      if (alive && !had && st.info && st.mint === mint && !st.position) void st.loadSide();
      // 350 ms con la pestaña a la vista (el snapshot es una lectura local con cursor); oculta, cada 2 s; tras un
      // error, cada segundo (300 ms si se espera a un token recién lanzado)
      if (alive) t = setTimeout(loop, document.hidden ? 2000 : eager && !st.info ? 300 : st.error ? 1000 : LIVE_POLL_MS);
    };
    void loop(fresh);
    // La lectura local de velas antiguas no bloquea los nuevos trades. Cada página pertenece a la foto inicial.
    let reading = false;
    const controller = new AbortController();
    const loadHistory = async () => {
      const { history } = useLive.getState();
      if (!alive || reading || !history || useLive.getState().mint !== mint) return;
      reading = true;
      try {
        const page = await api<{ points: Point[]; before: number | null }>(`/live/${mint}?historyBefore=${history.before}&through=${history.through}`, { signal: controller.signal });
        if (alive && useLive.getState().history === history) {
          useLive.setState((s) => ({ seconds: mergeSeconds(s.seconds, page.points), history: page.before ? { ...history, before: page.before } : null }));
        }
      } catch {
        // La página se vuelve a pedir en el siguiente intervalo.
      } finally {
        reading = false;
      }
    };
    const pages = setInterval(loadHistory, 150);
    void useLive.getState().loadSide(fresh);
    const side = setInterval(() => void useLive.getState().loadSide(), 4000);
    return () => {
      alive = false;
      clearTimeout(t);
      clearInterval(pages);
      controller.abort();
      clearInterval(side);
    };
  }, [mint, enabled, eager, primed]);
}

/**
 * Wallets del proyecto abierto: las que tienen un papel en el token (lanzamiento, tokens o trades) y las añadidas a
 * mano. `useLive.wallets` sigue siendo la lista completa (para añadir y para elegir destinos).
 */
export function useProjectWallets() {
  const wallets = useLive((s) => s.wallets);
  const project = useLive((s) => s.token?.projectWallets);
  const items = useLive((s) => s.position?.items);
  return useMemo(() => {
    const ids = new Set([...(project ?? []), ...(items ?? []).map((p) => p.walletId)]);
    return wallets.filter((w) => ids.has(w.id));
  }, [wallets, project, items]);
}

/**
 * Selección inicial al abrir un mint (una vez por mint, si no hay nada marcado): las wallets del proyecto menos la
 * dev. El ticket y «Mis wallets» la comparten.
 */
export function useDefaultPicks(mint: string) {
  const token = useLive((s) => (s.mint === mint ? s.token : null));
  const wallets = useLive((s) => s.wallets);
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (done.current === mint || !token || wallets.length === 0) return;
    done.current = mint;
    const st = useLive.getState();
    if (st.picked.length) return;
    // la dev solo entra a mano (regla del proyecto): una venta por defecto nunca sale de la dev
    st.setPicked((token.projectWallets ?? []).filter((id) => wallets.some((w) => w.id === id && !isDevWallet(w, token.devAddress))));
  }, [mint, token, wallets]);
}

/** La dev del proyecto, o cualquier wallet con papel dev: nunca entra sola en una selección. */
export const isDevWallet = (w: { role?: string | null; address: string }, devAddress?: string | null) => w.role === "dev" || (!!devAddress && w.address === devAddress);

/** Tras una orden propia: refresca ya todo (sin esperar al siguiente ciclo). */
export async function refreshLive() {
  const st = useLive.getState();
  await Promise.all([st.tick(), st.loadSide(), st.loadWallets()]);
}

// ── Conversión y formato ───────────────────────────────
export const lamToSol = (v: string | number | bigint) => Number(v) / 1e9;
export const toTokens = (v: string | number, decimals = 6) => Number(v) / 10 ** decimals;

/** Formatea un importe en lamports en USD si hay precio de SOL; si no, en SOL. */
export function useMoney() {
  const solUsd = useLive((s) => s.solUsd?.usd ?? null);
  return { solUsd, usd: (lamports: number | string) => (solUsd ? lamToSol(lamports) * solUsd : null) };
}

/** Importe en lamports como USD (si hay precio de SOL) o como SOL. */
export const fmtMoney = (lamports: number | string, solUsd: number | null, compact = true) => (solUsd ? fmtUsd(lamToSol(lamports) * solUsd, compact) : fmtSol(lamToSol(lamports), compact ? 1 : 3));

/** Market cap actual (lamports) y su variación (%) respecto al primer trade indexado de la última hora. */
export function useHourChange() {
  const mc = useLive((s) => Number(s.info?.marketCapLamports ?? 0));
  const seconds = useLive((s) => s.seconds);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, 10_000);
    const first = setTimeout(tick, 0);
    return () => (clearInterval(id), clearTimeout(first));
  }, []);
  const ref = seconds.find((t) => t.time * 1000 >= now - 3600_000);
  const base = ref?.first[3] ?? 0;
  return { mc, chg: base > 0 ? ((mc - base) / base) * 100 : null };
}
