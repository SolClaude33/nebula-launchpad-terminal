"use client";

import { useCallback, useEffect, useMemo } from "react";
import { create } from "zustand";
import type { WalletDto } from "@nebula/shared";
import { api } from "@/lib/api";
import { useChain } from "@/lib/chain";

const useWallets = create<{ wallets: WalletDto[] | null; set: (w: WalletDto[]) => void }>((set) => ({ wallets: null, set: (wallets) => set({ wallets }) }));

// Una sola lectura a la vez para todos los componentes del asistente que montan a la vez; una petición que llega con
// otra en curso (volver a la ventana) no se pierde: se repite una vez al terminar
let inflight: Promise<void> | null = null;
let startedAt = 0;
let again = false;

/**
 * Wallets reales del usuario y sus saldos leídos del RPC, compartidos por los pasos del asistente. La lista en
 * memoria se pinta al instante, pero se vuelve a pedir al montar y al volver a la ventana: las wallets creadas o
 * importadas en Wallets (otra pantalla de la misma sesión) aparecen sin recargar la página.
 */
export function useLaunchData() {
  const wallets = useWallets((s) => s.wallets);
  const setWallets = useWallets((s) => s.set);
  const balances = useChain((s) => s.balances);
  const refreshBalances = useChain((s) => s.refreshBalances);
  const refresh = useCallback(async () => {
    try {
      setWallets((await api<{ wallets: WalletDto[] }>("/wallets")).wallets);
      await refreshBalances();
    } catch {}
  }, [setWallets, refreshBalances]);
  useEffect(() => {
    const run = (): Promise<void> => {
      startedAt = Date.now();
      return (inflight = refresh().finally(() => {
        inflight = null;
        if (again) {
          again = false;
          void run();
        }
      }));
    };
    // al montar: si otro componente del asistente ya la pidió en el mismo instante, vale esa; si venía de antes, se repite
    if (!inflight) void run();
    else if (Date.now() - startedAt > 200) again = true;
    const onFocus = () => {
      if (inflight) again = true;
      else void run();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);
  const byId = useMemo(() => new Map((wallets ?? []).map((w) => [w.id, w])), [wallets]);
  const addressOf = useCallback((id: string) => byId.get(id)?.address, [byId]);
  return { wallets: wallets ?? [], loaded: wallets !== null, byId, addressOf, balances, refresh };
}
