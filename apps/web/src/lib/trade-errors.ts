// Parseo puro de incidencias de órdenes (6002/6003, pendiente vs fallida, redacción de secretos, sin inventar valores).

export type TradeItemDiagnosticLike = {
  code?: string;
  programCode?: number;
  amountIn?: string;
  expectedOut?: string;
  limit?: string;
  slippagePct: number;
  venue?: string;
  marketCapLamports?: string;
  quotedAt?: number;
};

export type TradeItemLike = {
  walletId: string;
  label: string;
  status: "PENDING" | "OK" | "FAILED" | "SKIPPED";
  signature: string | null;
  reason: string | null;
  diagnostic?: TradeItemDiagnosticLike | null;
};

export type ParsedTradeIssue = {
  walletId: string;
  label: string;
  isPending: boolean;
  codeLabel: string | null;
  summary: string;
  detail: string | null;
  slippagePct: number | null;
  expectedOut: string | null;
  limit: string | null;
  venue: string | null;
  marketCapLamports: string | null;
  signature: string | null;
};

function redactSafe(text: string | null | undefined): string | null {
  if (!text) return null;
  return text.replace(/https?:\/\/\S+/gi, "[endpoint]").trim();
}

export function extractCodeFromReason(reason: string | null | undefined): number | null {
  if (!reason) return null;
  if (/\b6002\b|0x1772|TooMuchSolRequired/i.test(reason)) return 6002;
  if (/\b6003\b|0x1773|TooLittleSolReceived/i.test(reason)) return 6003;
  return null;
}

export function parseTradeIssue(item: TradeItemLike, order: { side: "buy" | "sell"; slippagePct?: number }): ParsedTradeIssue {
  const diag = item.diagnostic ?? null;
  const isPending = item.status === "PENDING";
  const progCode = diag?.programCode ?? extractCodeFromReason(item.reason);
  const safeReason = redactSafe(item.reason);

  let codeLabel: string | null = null;
  let summary = safeReason ?? (isPending ? "Confirmación pendiente en la cadena." : "La operación falló.");

  if (isPending) {
    codeLabel = "PENDIENTE";
    summary = "Transacción enviada o en pausa: aún no se confirma si aterrizó. No se reenvía sola.";
  } else if (progCode === 6002) {
    codeLabel = "6002 · SLIPPAGE";
    summary = "Compra rechazada por slippage (6002): el precio subió y exigió más SOL que tu límite máximo.";
  } else if (progCode === 6003) {
    codeLabel = "6003 · SLIPPAGE";
    summary = "Venta rechazada por slippage (6003): el precio bajó y devolvía menos SOL que tu límite mínimo.";
  } else if (diag?.code) {
    codeLabel = progCode ? `${progCode} · ${diag.code}` : diag.code;
  } else if (progCode) {
    codeLabel = String(progCode);
  }

  return {
    walletId: item.walletId,
    label: item.label,
    isPending,
    codeLabel,
    summary,
    detail: safeReason && safeReason !== summary ? safeReason : null,
    slippagePct: diag?.slippagePct ?? order.slippagePct ?? null,
    expectedOut: diag?.expectedOut ?? null,
    limit: diag?.limit ?? null,
    venue: diag?.venue ?? null,
    marketCapLamports: diag?.marketCapLamports ?? null,
    signature: item.signature ?? null,
  };
}
