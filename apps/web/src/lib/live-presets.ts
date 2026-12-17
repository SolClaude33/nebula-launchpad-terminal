"use client";

// Montos de compra de los botones del Live (por wallet y «compra rápida»): cuatro valores en SOL que el operador
// puede cambiar. Se guardan en este navegador y por cuenta (`userKey`); no viajan al servidor.
import { create } from "zustand";
import { useChain } from "./chain";
import { userKey } from "./local-prefs";

const KEY = "live.buyPresets";
export const DEFAULT_BUY_PRESETS = ["0,05", "0,1", "0,25", "0,5"];
/** Porcentajes de venta por wallet (como la referencia) y los de la venta rápida. */
export const SELL_PCTS = [10, 25, 50, 75, 100] as const;
export const QUICK_SELL_PCTS = [5, 10, 25, 50, 75, 100] as const;
/** Slippage de las órdenes de un clic (por wallet, rápidas e Instant Trade): indefinido mientras se sincroniza un cambio de ajustes. */
export const useLiveSlippage = () => useChain((s) => (s.settingsPending ? undefined : s.status?.slippage));

/** Decimal simple sin signo, sin hexadecimal (`0x`) ni notación científica (`1e3`). */
export const PLAIN_DECIMAL_RE = /^\d+(?:[.,]\d+)?$/;

/** Analiza un número decimal simple con coma o punto; rechaza hex, exponentes, signos y exceso de decimales. */
export function parsePlainDecimal(text: string, maxDecimals?: number): number {
  const trimmed = String(text ?? "").trim();
  if (!PLAIN_DECIMAL_RE.test(trimmed)) return Number.NaN;
  if (maxDecimals !== undefined) {
    const sep = trimmed.search(/[.,]/);
    if (sep >= 0 && trimmed.length - sep - 1 > maxDecimals) return Number.NaN;
  }
  const n = Number(trimmed.replace(",", "."));
  return Number.isFinite(n) ? n : Number.NaN;
}

const MAX_SAFE_LAMPORTS = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * SOL (decimal simple con coma o punto, hasta 9 decimales) → lamports exactos como entero seguro positivo;
 * devuelve NaN para hex (`0x10`), exponentes (`1e3`), más de 9 decimales (`0,0000000001`), cero o desbordamiento.
 */
export const presetLamports = (text: string): number => {
  const trimmed = String(text ?? "").trim();
  if (!PLAIN_DECIMAL_RE.test(trimmed)) return Number.NaN;
  const [whole, frac = ""] = trimmed.split(/[.,]/);
  if (frac.length > 9) return Number.NaN;
  const lamports = BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, "0"));
  if (lamports <= 0n || lamports > MAX_SAFE_LAMPORTS) return Number.NaN;
  return Number(lamports);
};

const read = (key: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === "string")) return v;
  } catch {}
  return DEFAULT_BUY_PRESETS;
};

type Store = {
  values: string[];
  uid: string | null;
  load: (uid: string | null | undefined) => void;
  set: (i: number, v: string) => void;
  setAll: (values: string[]) => void;
};

export const useBuyPresets = create<Store>((set, get) => ({
  values: DEFAULT_BUY_PRESETS,
  uid: null,
  // tras montar (no en el render del servidor) y con la cuenta ya conocida: así la hidratación no cambia
  load: (uid) => {
    const key = userKey(uid, KEY);
    if (!key || get().uid === uid) return;
    set({ values: read(key), uid: uid! });
  },
  set: (i, v) => {
    const values = get().values.map((x, k) => (k === i ? v : x));
    set({ values });
    const key = userKey(get().uid, KEY);
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(values));
    } catch {}
  },
  setAll: (next) => {
    if (next.length !== 4) return;
    const values = [...next];
    set({ values });
    const key = userKey(get().uid, KEY);
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(values));
    } catch {}
  },
}));
