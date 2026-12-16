"use client";

// Datos del Live Workspace (REQ-LIVE-001): la interfaz solo lee la API local, que indexa la cadena.
// Trades con cursor cada segundo; holders y posición cada pocos segundos. Nunca se toca el RPC desde aquí.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { FolderDto, WalletDto } from "@nebula/shared";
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
export type Trade = { seq: number; signature: string; venue: "curve" | "pumpswap"; side: "buy" | "sell"; lamports: string; tokens: string; user: string; ts: number; mc: string; own: { id: string; label: string } | null };
export type Holder = { owner: string; amount: string; system: string | null; own: { id: string; label: string; role: string | null } | null };
export type PosItem = { walletId: string; label: string; address: string; role: string | null; lamports: string; tokens: string; costLamports: number; valueLamports: number; realizedLamports: number };
type Snapshot = {
  info: TokenInfo;
  token: { name: string | null; symbol: string | null; own: boolean; devAddress?: string | null; feeMode: string | null; links: { x: string; telegram: string; web: string } | null; createdAt: number | null; launchWallets?: string[]; /** lanzamiento propio que creó este mint */ launchId?: string | null };
  trades: Trade[];
  cursor: number;
  stats: { trades: number; volumeLamports: string };
  solUsd: { usd: number; publishedAt: number } | null;
  live: { ws: boolean; error: string | null };
};

type LiveState = {
  mint: string | null;
  info: TokenInfo | null;
  token: Snapshot["token"] | null;
  stats: Snapshot["stats"] | null;
  solUsd: Snapshot["solUsd"];
  feed: Snapshot["live"] | null;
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
  tick: () => Promise<void>;
  loadSide: () => Promise<void>;
  loadWallets: () => Promise<void>;
  reset: (mint: string) => void;
};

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
  cursor: 0,
  holders: null,
  position: null,
  wallets: [],
  folders: [],
  picked: [],
  setPicked: (ids) => set({ picked: ids }),
  error: null,
  reset: (mint) => set({ mint, info: null, token: null, stats: null, feed: null, trades: [], cursor: 0, holders: null, position: null, picked: [], error: null }),
  tick: async () => {
    const { mint, cursor } = get();
    if (!mint) return;
    try {
      const s = await api<Snapshot>(`/live/${mint}?after=${cursor}`);
      if (get().mint !== mint) return;
      set((st) => {
        // Dos lecturas pueden cruzarse (el sondeo y el refresco tras una orden piden con el mismo cursor): los trades
        // se añaden por su clave (firma + posición), nunca dos veces, y el cursor no retrocede.
        let trades = st.trades;
        if (cursor === 0 && st.cursor === 0) trades = s.trades;
        else if (s.trades.length) {
          const seen = new Set(st.trades.map((t) => `${t.signature}-${t.seq}`));
          const fresh = s.trades.filter((t) => !seen.has(`${t.signature}-${t.seq}`));
          if (fresh.length) trades = [...st.trades, ...fresh].slice(-MAX_TRADES);
        }
        // con el sondeo a 350 ms casi siempre llega lo mismo: se conserva la referencia para no repintar en balde
        const keep = <T,>(prev: T, next: T) => (prev !== null && JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        return { info: keep(st.info, s.info), token: keep(st.token, s.token), stats: keep(st.stats, s.stats), solUsd: keep(st.solUsd, s.solUsd), feed: keep(st.feed, s.live), cursor: Math.max(st.cursor, s.cursor), trades, error: null };
      });
    } catch (e) {
      const err = e as ApiError;
      set({ error: { status: err.status, message: err.message } });
    }
  },
  // Holders y posición por separado (uno lento no retrasa al otro) y sin solapar peticiones
  loadSide: async () => {
    const { mint } = get();
    if (!mint) return;
    const one = async <K extends "holders" | "position">(key: K, path: string) => {
      if (inflight.has(key)) return;
      inflight.add(key);
      try {
        const v = await api<LiveState[K]>(path);
        if (get().mint === mint) set({ [key]: v } as Pick<LiveState, K>);
      } catch {
      } finally {
        inflight.delete(key);
      }
    };
    await Promise.all([one("holders", `/live/${mint}/holders`), one("position", `/live/${mint}/position`)]);
  },
  loadWallets: async () => {
    try {
      const [w, f] = await Promise.all([api<{ wallets: WalletDto[] }>("/wallets"), api<{ folders: FolderDto[] }>("/folders")]);
      set({ wallets: w.wallets.filter((x) => x.kind === "wallet" && !x.archived), folders: f.folders });
    } catch {}
  },
}));

/**
 * Arranca el sondeo del mint mientras el workspace está montado (`enabled`: falso mientras el token aún no existe).
 * `eager` (lanzamiento propio recién creado): mientras no hay datos se reintenta cada 300 ms.
 */
export function useLiveFeed(mint: string, enabled = true, eager = false) {
  useEffect(() => {
    const st = useLive.getState();
    st.reset(mint);
    if (!enabled) return;
    void st.loadWallets();
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    const loop = async () => {
      await useLive.getState().tick();
      // 350 ms con la pestaña a la vista (el snapshot es una lectura local con cursor); oculta, cada 2 s; tras un
      // error, cada segundo
      const st = useLive.getState();
      if (alive) t = setTimeout(loop, document.hidden ? 2000 : st.error ? 1000 : eager && !st.info ? 300 : LIVE_POLL_MS);
    };
    void loop();
    void useLive.getState().loadSide();
    const side = setInterval(() => void useLive.getState().loadSide(), 4000);
    return () => {
      alive = false;
      clearTimeout(t);
      clearInterval(side);
    };
  }, [mint, enabled, eager]);
}

/**
 * Selección inicial al abrir un mint (una vez por mint, si no hay nada marcado): las wallets del lanzamiento
 * propio (dev, bundle y snipe) o, si no es propio, todas menos la dev. El ticket y «Mis wallets» la comparten.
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
    const own = (token.launchWallets ?? []).filter((id) => wallets.some((w) => w.id === id && w.role !== "dev"));
    st.setPicked(own.length ? own : wallets.filter((w) => w.role !== "dev").map((w) => w.id));
  }, [mint, token, wallets]);
}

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
  const trades = useLive((s) => s.trades);
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, 10_000);
    const first = setTimeout(tick, 0);
    return () => (clearInterval(id), clearTimeout(first));
  }, []);
  const ref = trades.find((t) => t.ts >= now - 3600_000);
  const base = ref ? Number(ref.mc) : 0;
  return { mc, chg: base > 0 ? ((mc - base) / base) * 100 : null };
}
