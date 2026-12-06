"use client";

// Montos de compra de los botones del Live (por wallet y «compra rápida»): cuatro valores en SOL que el operador
// puede cambiar. Se guardan en este navegador; no viajan al servidor.
import { create } from "zustand";

const KEY = "nebula.live.buyPresets";
export const DEFAULT_BUY_PRESETS = ["0,05", "0,1", "0,25", "0,5"];
/** Porcentajes de venta por wallet (como la referencia) y los de la venta rápida. */
export const SELL_PCTS = [10, 25, 50, 75, 100] as const;
export const QUICK_SELL_PCTS = [5, 10, 25, 50, 75, 100] as const;
/** Slippage de las órdenes de un clic (por wallet, rápidas e Instant Trade): se envía exactamente este valor. */
export const BUY_SLIP = 15;
export const SELL_SLIP = 5;

const read = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === "string")) return v;
  } catch {}
  return DEFAULT_BUY_PRESETS;
};

type Store = { values: string[]; loaded: boolean; load: () => void; set: (i: number, v: string) => void };

export const useBuyPresets = create<Store>((set, get) => ({
  values: DEFAULT_BUY_PRESETS,
  loaded: false,
  // tras montar (no en el render del servidor): así la hidratación no cambia
  load: () => {
    if (!get().loaded) set({ values: read(), loaded: true });
  },
  set: (i, v) => {
    const values = get().values.map((x, k) => (k === i ? v : x));
    set({ values });
    try {
      localStorage.setItem(KEY, JSON.stringify(values));
    } catch {}
  },
}));

/** SOL (texto con coma o punto) → lamports; NaN si no es un monto válido. */
export const presetLamports = (text: string) => {
  const v = Number(String(text).replace(",", "."));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 1e9) : NaN;
};
