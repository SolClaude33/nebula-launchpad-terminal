// Conciliación exacta por firma, mint y wallet a partir de metadatos (pre/post balances y token balances) y eventos
// confirmados de una transacción Solana. Aritmética 100 % entera (`bigint`) para importes y deltas.
import { JITO_TIP_ACCOUNTS } from "./jito";
import type { ChainEvent, CurveQuote, RawTx, SendErrorCode, Side, TradeEvent } from "./types";

const JITO_TIP_SET = new Set<string>(JITO_TIP_ACCOUNTS);

export type RpcTokenBalanceLike = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals?: number };
};

/**
 * Calcula los deltas de tokens por `(owner, mint)` en unidades base (`bigint`) a partir de `preTokenBalances`
 * y `postTokenBalances`. Soporta transacciones v0 con ALT, múltiples cuentas del mismo dueño, ATA recién creada
 * (solo en post) y ATA cerrada en la misma tx (solo en pre -> delta negativo exacto).
 */
export function extractTokenDeltas(
  pre: readonly RpcTokenBalanceLike[] | null | undefined,
  post: readonly RpcTokenBalanceLike[] | null | undefined,
  accountKeyAt?: (index: number) => string | undefined,
): Record<string, Record<string, bigint>> {
  const byAccount = new Map<string, { owner: string; mint: string; pre: bigint; post: bigint }>();
  const keyOf = (b: RpcTokenBalanceLike) => {
    const owner = b.owner || accountKeyAt?.(b.accountIndex) || "";
    return { owner, acctKey: `${b.accountIndex}:${b.mint}` };
  };
  for (const b of pre ?? []) {
    const { owner, acctKey } = keyOf(b);
    if (!owner || !b.mint) continue;
    const prev = byAccount.get(acctKey) ?? { owner, mint: b.mint, pre: 0n, post: 0n };
    prev.pre = BigInt(b.uiTokenAmount?.amount || "0");
    byAccount.set(acctKey, prev);
  }
  for (const b of post ?? []) {
    const { owner, acctKey } = keyOf(b);
    if (!owner || !b.mint) continue;
    const prev = byAccount.get(acctKey) ?? { owner, mint: b.mint, pre: 0n, post: 0n };
    prev.owner = owner;
    prev.post = BigInt(b.uiTokenAmount?.amount || "0");
    byAccount.set(acctKey, prev);
  }
  const out: Record<string, Record<string, bigint>> = {};
  for (const row of byAccount.values()) {
    const d = row.post - row.pre;
    if (d === 0n) continue;
    const byMint = (out[row.owner] ??= {});
    byMint[row.mint] = (byMint[row.mint] ?? 0n) + d;
  }
  return out;
}

/**
 * Propina Jito efectiva comprobada en las cuentas oficiales de Jito a partir de los deltas de SOL de la tx.
 * Si la transacción falló en cadena (`err`), devuelve 0n: las propinas de tx fallidas no se pagan ni se suman.
 */
export function extractJitoTipLamports(deltas: Record<string, bigint> | undefined, err: unknown): bigint {
  if (err || !deltas) return 0n;
  let tip = 0n;
  for (const [addr, d] of Object.entries(deltas)) {
    if (d > 0n && JITO_TIP_SET.has(addr)) tip += d;
  }
  return tip;
}

export type TradeReconciliation = {
  reconciled: boolean;
  failedOnChain: boolean;
  signature: string;
  slot: number;
  blockTime: number | null;
  venue: "curve" | "pumpswap" | null;
  /** En compra: SOL gastado en el swap (bruto, con fee del pad). En venta: tokens vendidos. */
  grossIn: bigint | null;
  /** En compra: tokens recibidos exactos. En venta: SOL recibido del swap (bruto antes de fee de red/propina/rent). */
  grossOut: bigint | null;
  /** Variación neta real de SOL de la wallet en esta tx (incluye fee de red, propina y rent). */
  netSolDelta: bigint | null;
  /** Resultado principal de la orden: tokens recibidos (compra) o SOL neto recibido (venta). */
  resultValue: bigint | null;
  /** Fee real de red (incluye priority fee), leído de `meta.fee`. */
  networkFeeLamports: bigint | null;
  /** Propina Jito efectiva (0n en tx fallidas). */
  jitoTipLamports: bigint;
  /** Verdadero solo si la propina no se pudo comprobar por cuentas y se muestra la prevista en la tx. */
  jitoTipEstimated: boolean;
  /** Rent neto (+ depositado en cuentas nuevas, - recuperado al cerrar ATA); null si no comprobable o residuo atípico. */
  rentLamports: bigint | null;
  /** Verdadero si `rentLamports` se infirió por residuo de balances (dentro del rango esperado de rent) y no por instrucción explícita. */
  rentEstimated: boolean;
  /** Otros movimientos de SOL en la misma tx que no corresponden al swap, fee, propina ni rent típico. */
  otherSolLamports: bigint | null;
  /** Fee del pad (protocolo + creador + LP) reportada por los eventos del swap. */
  padFeeLamports: bigint | null;
};

/** Techo conservador de rent legítimo en una sola tx de creación/swap (mint + curva + ATA + volumen <= 0,03 SOL). */
const MAX_INFERRED_RENT_LAMPORTS = 30_000_000n;

function classifySolResidual(
  side: Side,
  residual: bigint | null,
): { rentLamports: bigint | null; rentEstimated: boolean; otherSolLamports: bigint | null } {
  if (residual === null) return { rentLamports: null, rentEstimated: false, otherSolLamports: null };
  if (residual === 0n) return { rentLamports: 0n, rentEstimated: false, otherSolLamports: 0n };
  // En compra el rent legítimo es una salida positiva pequeña (creación de cuentas); en venta, una devolución negativa (cierre ATA)
  const plausibleRent =
    side === "buy"
      ? residual > 0n && residual <= MAX_INFERRED_RENT_LAMPORTS
      : residual < 0n && -residual <= MAX_INFERRED_RENT_LAMPORTS;
  if (plausibleRent) {
    return { rentLamports: residual, rentEstimated: true, otherSolLamports: 0n };
  }
  return { rentLamports: null, rentEstimated: false, otherSolLamports: residual };
}

/**
 * Concilia una compra o venta de `(wallet, mint, side)` usando EXCLUSIVAMENTE los metadatos y eventos
 * confirmados de la transacción `tx` por firma (sin restar saldos globales entre llamadas separadas).
 */
export function reconcileTradeFromTx(
  tx: RawTx,
  params: {
    mint: string;
    wallet: string;
    side: Side;
    events: ChainEvent[];
    expectedTipLamports?: bigint;
  },
): TradeReconciliation {
  const { mint, wallet, side, events, expectedTipLamports = 0n } = params;
  const solDelta = tx.deltas ? (tx.deltas[wallet] ?? 0n) : null;
  const networkFee = tx.fee ?? null;

  if (tx.err) {
    return {
      reconciled: true,
      failedOnChain: true,
      signature: tx.signature,
      slot: tx.slot,
      blockTime: tx.blockTime,
      venue: null,
      grossIn: null,
      grossOut: null,
      netSolDelta: solDelta,
      resultValue: null,
      networkFeeLamports: networkFee,
      jitoTipLamports: 0n,
      jitoTipEstimated: false,
      rentLamports: null,
      rentEstimated: false,
      otherSolLamports: null,
      padFeeLamports: null,
    };
  }

  const matched = events.filter((e): e is TradeEvent => e.kind === "trade" && e.mint === mint && e.user === wallet && e.side === side);
  const eventTokens = matched.reduce((acc, e) => acc + e.tokens, 0n);
  const eventLamports = matched.reduce((acc, e) => acc + e.lamports, 0n);
  const eventPadFee = matched.reduce((acc, e) => acc + (e.feeLamports ?? 0n), 0n);
  const venue = matched[0]?.venue ?? null;

  const hasTokenMeta = tx.tokenDeltas !== undefined;
  const tokenDelta = hasTokenMeta ? (tx.tokenDeltas?.[wallet]?.[mint] ?? 0n) : null;

  let jitoTip = 0n;
  let jitoTipEstimated = false;
  if (tx.jitoTipLamports !== undefined) {
    jitoTip = tx.jitoTipLamports;
  } else if (tx.deltas !== undefined) {
    jitoTip = extractJitoTipLamports(tx.deltas, tx.err);
  } else if (expectedTipLamports > 0n) {
    jitoTip = expectedTipLamports;
    jitoTipEstimated = true;
  }

  if (side === "buy") {
    const tokensReceived = tokenDelta !== null && tokenDelta > 0n ? tokenDelta : eventTokens > 0n ? eventTokens : null;
    const tradeSol = eventLamports > 0n ? eventLamports : null;
    const residual =
      solDelta !== null && tradeSol !== null && networkFee !== null
        ? -(tradeSol + networkFee + jitoTip) - solDelta
        : null;
    const { rentLamports, rentEstimated, otherSolLamports } = classifySolResidual("buy", residual);
    // Compra cerrada solo si tenemos los tokens recibidos exactos y evidencia de SOL (evento o delta de wallet)
    const complete = tokensReceived !== null && (tradeSol !== null || solDelta !== null);
    return {
      reconciled: complete,
      failedOnChain: false,
      signature: tx.signature,
      slot: tx.slot,
      blockTime: tx.blockTime,
      venue,
      grossIn: tradeSol,
      grossOut: tokensReceived,
      netSolDelta: solDelta,
      resultValue: complete ? tokensReceived : null,
      networkFeeLamports: networkFee,
      jitoTipLamports: jitoTip,
      jitoTipEstimated,
      rentLamports,
      rentEstimated,
      otherSolLamports,
      padFeeLamports: matched.length > 0 ? eventPadFee : null,
    };
  }

  // Venta: NUNCA presentar el bruto del evento (`tradeSol`) como resultado neto (`resultValue`) si falta `solDelta`.
  const tokensSold = tokenDelta !== null && tokenDelta < 0n ? -tokenDelta : eventTokens > 0n ? eventTokens : null;
  const tradeSol = eventLamports > 0n ? eventLamports : null;
  const residual =
    solDelta !== null && tradeSol !== null && networkFee !== null
      ? (tradeSol - networkFee - jitoTip) - solDelta
      : null;
  const { rentLamports, rentEstimated, otherSolLamports } = classifySolResidual("sell", residual);
  const complete = tokensSold !== null && solDelta !== null;
  return {
    reconciled: complete,
    failedOnChain: false,
    signature: tx.signature,
    slot: tx.slot,
    blockTime: tx.blockTime,
    venue,
    grossIn: tokensSold,
    grossOut: tradeSol,
    netSolDelta: solDelta,
    resultValue: complete ? solDelta : null,
    networkFeeLamports: networkFee,
    jitoTipLamports: jitoTip,
    jitoTipEstimated,
    rentLamports,
    rentEstimated,
    otherSolLamports,
    padFeeLamports: matched.length > 0 ? eventPadFee : null,
  };
}

export type PriceComparison = {
  /** Precio medio esperado según cotización previa (lamports por 1 token entero). */
  expectedLamportsPerToken: number | null;
  /** Precio medio efectivo según resultado confirmado (lamports por 1 token entero). */
  effectiveLamportsPerToken: number | null;
  /** Desviación porcentual `(efectivo - esperado) / esperado * 100` (con signo). */
  deviationPct: number | null;
  /** Dirección económica para el operador: en compra, pagar menos es favorable; en venta, cobrar más es favorable. */
  direction: "favorable" | "adverse" | "neutral" | null;
};

/**
 * Calcula precio medio esperado vs efectivo (lamports por 1 token entero) y su desviación porcentual
 * usando aritmética entera escalada para evitar errores en cantidades grandes de lamports/tokens.
 */
export function computePriceComparison(params: {
  side: Side;
  quote?: Pick<CurveQuote, "amountIn" | "amountOut"> | { amountIn?: string; expectedOut?: string } | null;
  grossIn: bigint | null;
  grossOut: bigint | null;
  tokenDecimals: number;
}): PriceComparison {
  const scale = 10n ** BigInt(Math.max(0, Math.min(12, params.tokenDecimals)));
  const ratio = (sol: bigint, tok: bigint): number | null => {
    if (sol <= 0n || tok <= 0n) return null;
    // Escalar por 1e6 para conservar 6 decimales de precisión al pasar a Number
    const scaled = (sol * scale * 1_000_000n) / tok;
    return Number(scaled) / 1_000_000;
  };

  let expected: number | null = null;
  if (params.quote) {
    const qIn = typeof params.quote.amountIn === "bigint" ? params.quote.amountIn : params.quote.amountIn ? BigInt(params.quote.amountIn) : 0n;
    const rawOut = "amountOut" in params.quote ? params.quote.amountOut : params.quote.expectedOut;
    const qOut = typeof rawOut === "bigint" ? rawOut : rawOut ? BigInt(rawOut) : 0n;
    expected = params.side === "buy" ? ratio(qIn, qOut) : ratio(qOut, qIn);
  }

  let effective: number | null = null;
  if (params.grossIn !== null && params.grossOut !== null) {
    effective = params.side === "buy" ? ratio(params.grossIn, params.grossOut) : ratio(params.grossOut, params.grossIn);
  }

  if (expected === null || effective === null || expected <= 0) {
    return { expectedLamportsPerToken: expected, effectiveLamportsPerToken: effective, deviationPct: null, direction: null };
  }

  const dev = ((effective - expected) / expected) * 100;
  const rounded = Math.round(dev * 1000) / 1000;
  const abs = Math.abs(rounded);
  const direction: PriceComparison["direction"] =
    abs < 0.005
      ? "neutral"
      : params.side === "buy"
        ? rounded < 0
          ? "favorable"
          : "adverse"
        : rounded > 0
          ? "favorable"
          : "adverse";
  return { expectedLamportsPerToken: expected, effectiveLamportsPerToken: effective, deviationPct: rounded, direction };
}

export type ErrorCategory =
  | "slippage_6002"
  | "slippage_6003"
  | "migrating"
  | "insufficient_funds"
  | "blockhash_expired"
  | "rpc_error"
  | "rent"
  | "simulation"
  | "pending"
  | "other";

/** Clasifica un error sin inventar causa cuando falta evidencia explícita. */
export function classifyErrorCategory(
  code?: SendErrorCode | string | null,
  programCode?: number | null,
  message?: string | null,
): ErrorCategory {
  if (code === "PENDING") return "pending";
  if (programCode === 6002 || /\b6002\b|TooMuchSolRequired/i.test(message ?? "")) return "slippage_6002";
  if (programCode === 6003 || /\b6003\b|TooLittleSolReceived/i.test(message ?? "")) return "slippage_6003";
  if (code === "MIGRATING" || code === "CURVE_COMPLETE" || /migraci[oó]n|BondingCurveComplete|0x1775/i.test(message ?? "")) return "migrating";
  if (code === "INSUFFICIENT_FUNDS" || /saldo insuficiente|sin tokens|sin sol/i.test(message ?? "")) return "insufficient_funds";
  if (code === "BLOCKHASH_EXPIRED" || /blockhash|caduc[oó]|expir/i.test(message ?? "")) return "blockhash_expired";
  if (code === "RPC_DOWN" || /rpc|conexi[oó]n|timeout|429|rate limit/i.test(message ?? "")) return "rpc_error";
  if (code === "RENT") return "rent";
  if (code === "SIMULATION_FAILED") return "simulation";
  return "other";
}
