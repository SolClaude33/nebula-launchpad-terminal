import { z } from "zod";

export const DEFAULT_SLIPPAGE_PCT = 50;
/** Resolución real aplicada por la curva de Pump.fun (`Math.floor(pct * 10) / 1000`): pasos de 0,1 %. */
export const SLIPPAGE_STEP = 0.1;
export const SLIPPAGE_RANGE = "Entre 0,1 % y 100 %, en pasos de 0,1 % (máx. 1 decimal).";

/** Comprueba que el porcentaje esté en [0,1; 100] y sea múltiplo exacto de 0,1 % (sin truncado silencioso en curva). */
export function isValidSlippageStep(v: number): boolean {
  if (!Number.isFinite(v) || v < 0.1 || v > 100) return false;
  return Math.abs(Math.round(v * 10) - v * 10) < 1e-9;
}

/**
 * Compatibilidad para valores guardados antes de exigir paso 0,1 %: trunca SIEMPRE a la baja
 * (nunca amplía la tolerancia configurada; p. ej. 1,29 % → 1,2 %, igual que el SDK de Pump.fun).
 */
export function floorSlippageTenth(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_SLIPPAGE_PCT;
  if (v < 0.1) return 0.1;
  if (v > 100) return 100;
  return Math.floor(v * 10 + 1e-9) / 10;
}

export const SlippagePct = z
  .number()
  .min(0.1, SLIPPAGE_RANGE)
  .max(100, SLIPPAGE_RANGE)
  .refine(isValidSlippageStep, SLIPPAGE_RANGE);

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
 * Convierte SOL en texto decimal simple (coma o punto, hasta 9 decimales) a lamports exactos (`bigint`).
 * Rechaza hex (`0x10`), exponentes (`1e3`), más de 9 decimales (`0,0000000001`), signos y desbordamiento.
 * Devuelve `null` si el texto no es válido.
 */
export function solToLamportsExact(text: string, opts: { allowZero?: boolean; maxLamports?: bigint } = {}): bigint | null {
  const trimmed = String(text ?? "").trim();
  if (!PLAIN_DECIMAL_RE.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(/[.,]/);
  if (frac.length > 9) return null;
  const lamports = BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, "0"));
  if (!opts.allowZero && lamports <= 0n) return null;
  const cap = opts.maxLamports ?? MAX_SAFE_LAMPORTS;
  if (lamports > cap) return null;
  return lamports;
}
