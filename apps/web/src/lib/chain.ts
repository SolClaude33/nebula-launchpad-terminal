"use client";

import { useEffect } from "react";
import { create } from "zustand";
import { api } from "./api";

export type GrpcStatus = { configured: boolean; connected: boolean; latencyMs: number | null; host?: string | null; streams?: number; watchedMints?: number; watchedSigs?: number; lastEventAt?: number | null; error?: string | null };
export type ChainStatus = { slippage: { buy: number; sell: number }; profile: "test" | "mainnet"; mode: "rpc" | "mock" | "off"; healthy: boolean; host: string | null; latencyMs: number | null; usingBackup: boolean; error: string | null; sendPerSec?: number; grpc?: GrpcStatus; jito?: JitoStatus; solUsd?: { usd: number; publishedAt: number } | null };
/** F2 · bloque 5: propina de Jito por compra, venta y creación ("0" si está apagado); `simulated` en el perfil de pruebas. */
export type JitoStatus = { enabled: boolean; tipLamports: string; bundleTipLamports?: string; simulated: boolean; bundle?: "block-engine" | "mock" | "unavailable" };

/** Propina de Jito por transacción (0n si está apagado). */
export const useJitoTip = () => {
  const t = useChain((s) => s.status?.jito?.tipLamports ?? "0");
  return BigInt(t);
};
/** Propina del bundle de lanzamiento (Ajustes); sin valor propio, la general. */
export const useBundleTip = () => {
  const t = useChain((s) => s.status?.jito?.bundleTipLamports ?? s.status?.jito?.tipLamports ?? "0");
  return BigInt(t);
};

type ChainStore = {
  status: ChainStatus | null;
  balances: Record<string, bigint>;
  balancesAt: number;
  balancesError: string | null;
  /** Verdadero desde que arranca un guardado de ajustes personales hasta confirmar un `/chain/status` posterior al PUT. */
  settingsPending: boolean;
  /** Verdadero si el PUT de ajustes guardó pero falló el refresco de `/chain/status` (bloquea un clic hasta recuperar estado). */
  settingsRefreshFailed: boolean;
  beginSettingsSave: () => void;
  abortSettingsSave: () => void;
  refreshStatus: () => Promise<void>;
  /** Refresca `/chain/status` descartando sondeos previos al PUT; devuelve `true` solo si el estado nuevo quedó confirmado. */
  refreshStatusStrict: () => Promise<boolean>;
  refreshBalances: () => Promise<void>;
};

let statusSeq = 0;
let minAcceptedSeq = 0;
let appliedSeq = 0;

/** Solo pruebas: reinicia el estado y los contadores de secuencia del almacén de cadena. */
export function resetChainSyncForTests() {
  statusSeq = 0;
  minAcceptedSeq = 0;
  appliedSeq = 0;
  useChain.setState({ status: null, settingsPending: false, settingsRefreshFailed: false });
}

export const useChain = create<ChainStore>((set, get) => ({
  status: null,
  balances: {},
  balancesAt: 0,
  balancesError: null,
  settingsPending: false,
  settingsRefreshFailed: false,
  beginSettingsSave: () => {
    minAcceptedSeq = ++statusSeq;
    set({ settingsPending: true, settingsRefreshFailed: false });
  },
  abortSettingsSave: () => {
    set({ settingsPending: false, settingsRefreshFailed: false });
  },
  refreshStatus: async () => {
    const seq = ++statusSeq;
    try {
      const next = await api<ChainStatus>("/chain/status");
      if (seq < minAcceptedSeq || seq < appliedSeq) return;
      appliedSeq = seq;
      set({ status: next, settingsPending: false, settingsRefreshFailed: false });
    } catch {
      if (seq < minAcceptedSeq || seq < appliedSeq) return;
      set({ status: null, ...(get().settingsPending ? { settingsRefreshFailed: true } : {}) });
    }
  },
  refreshStatusStrict: async () => {
    const seq = ++statusSeq;
    minAcceptedSeq = seq;
    try {
      const next = await api<ChainStatus>("/chain/status");
      if (seq < minAcceptedSeq) return !get().settingsPending;
      if (seq >= appliedSeq) {
        appliedSeq = seq;
        set({ status: next, settingsPending: false, settingsRefreshFailed: false });
      }
      return true;
    } catch {
      if (seq >= minAcceptedSeq) {
        set({ status: null, settingsPending: true, settingsRefreshFailed: true });
      }
      return false;
    }
  },
  refreshBalances: async () => {
    try {
      const r = await api<{ at: number; balances: Record<string, string> }>("/wallets/balances");
      set({ balances: Object.fromEntries(Object.entries(r.balances).map(([a, v]) => [a, BigInt(v)])), balancesAt: r.at, balancesError: null });
    } catch (e) {
      set({ balancesError: (e as Error).message });
    }
  },
}));

/** Sondea el estado del RPC cada 5 s (topbar). */
export function useChainStatusPolling() {
  const refreshStatus = useChain((s) => s.refreshStatus);
  useEffect(() => {
    refreshStatus();
    const a = setInterval(refreshStatus, 5000);
    return () => clearInterval(a);
  }, [refreshStatus]);
}

/** Sondea los saldos cada 10 s mientras hay sesión. */
export function useBalancesPolling() {
  const refreshBalances = useChain((s) => s.refreshBalances);
  useEffect(() => {
    refreshBalances();
    const b = setInterval(refreshBalances, 10_000);
    return () => clearInterval(b);
  }, [refreshBalances]);
}

export const fmtLamports = (l: bigint | undefined, digits = 4) => {
  if (l === undefined) return "—";
  const sol = Number(l) / 1e9;
  return `${sol.toLocaleString("es-ES", { minimumFractionDigits: sol === 0 ? 0 : 2, maximumFractionDigits: digits })} SOL`;
};
