"use client";

// Órdenes reales del ticket y del Instant Trade (REQ-LIVE-002/003) contra la API local.
// El id de la orden lo genera la interfaz: un reintento o un doble clic con el mismo id no duplica nada.
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { api, ApiError } from "@/lib/api";
import { playFeedbackSound } from "@/lib/appearance";
import { toast } from "@/lib/toast";
import { fmtSol, fmtTokens } from "@/lib/format";
import { lamToSol, refreshLive, toTokens, useLive } from "@/lib/live";
import { useSession } from "@/lib/session";
import { userKey } from "@/lib/local-prefs";

export type Side = "buy" | "sell";
export type ItemDiagnostic = {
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
export type OrderItem = {
  ord: number;
  walletId: string;
  label: string;
  address: string;
  status: "PENDING" | "OK" | "FAILED" | "SKIPPED";
  amount: string | null;
  result: string | null;
  signature: string | null;
  reason: string | null;
  diagnostic?: ItemDiagnostic | null;
};
export type OrderView = {
  id: string;
  mint: string;
  side: Side;
  status: "RUNNING" | "PAUSED" | "COMPLETED" | "PARTIAL" | "FAILED";
  slippagePct?: number;
  lamportsEach?: string | null;
  pct?: number | null;
  items: OrderItem[];
};
export type TradeQuote = {
  venue: "curve" | "migrating" | "pumpswap";
  padFeeBps: number;
  items: { walletId: string; label: string; ok: boolean; reason?: string; amountIn: string; expectedOut: string; limit: string }[];
  costs: { volume: string; network: string; priority: string; rent: string; padFee: string; jito: string; total: string };
  maxBuyPerWallet: string;
  rentPerAccount: string;
  feePerTx: string;
  tipPerTx: string;
};
export type OrderRequest = { side: Side; walletIds: string[]; lamportsEach?: string; pct?: number; slippagePct: number; mode?: "parallel" | "staggered" };

export type TradeReport = {
  mint: string;
  order: OrderView;
  req: OrderRequest;
  source: "ticket" | "instant";
  at: number;
  /** Fallo de red al consultar `GET /trade/:id` tras haber creado la orden: estado en cadena incierto. */
  pollError?: string;
};

/** Última orden con incidencias (fallidas o pendientes) para mostrar el panel accionable en Operar. */
export const useTradeReport = create<{ report: TradeReport | null; set: (r: TradeReport | null) => void; clear: () => void }>((set) => ({
  report: null,
  set: (report) => set({ report }),
  clear: () => set({ report: null }),
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Envía la orden, espera el resultado por wallet y lo muestra (entró / falló / omitida / pendiente). */
export async function runOrder(req: OrderRequest, source: "ticket" | "instant") {
  const mint = useLive.getState().mint;
  const decimals = useLive.getState().info?.decimals ?? 6;
  if (!mint) return null;
  const id = crypto.randomUUID();
  let v: OrderView;
  try {
    v = await api<OrderView>("/trade", { method: "POST", body: { id, mint, mode: "parallel", ...req, source } });
  } catch (e) {
    playFeedbackSound("error");
    toast({ tone: "error", title: req.side === "buy" ? "No se pudo comprar" : "No se pudo vender", body: (e as ApiError).message });
    return null;
  }

  let pollError: string | undefined;
  try {
    for (let i = 0; i < 600 && v.status === "RUNNING"; i++) {
      await sleep(400);
      v = await api<OrderView>(`/trade/${id}`);
    }
  } catch (e) {
    pollError = (e as ApiError).message || "Se perdió la conexión al consultar el estado de la orden.";
  }

  const buy = req.side === "buy";
  if (pollError) {
    useTradeReport.getState().set({ mint, order: v, req, source, at: Date.now(), pollError });
    toast({
      tone: "warn",
      title: `${buy ? "Compra" : "Venta"} enviada · estado incierto`,
      body: `No se pudo confirmar el resultado (${pollError}). No reenvíes la orden sin comprobar primero tu posición o la actividad.`,
    });
    void refreshLive();
    return v;
  }
  const ok = v.items.filter((i) => i.status === "OK");
  const failed = v.items.filter((i) => i.status === "FAILED").length;
  const skipped = v.items.filter((i) => i.status === "SKIPPED").length;
  const pending = v.items.filter((i) => i.status === "PENDING").length;
  const reconciledOk = ok.filter((i) => i.result !== null);
  const allReconciled = ok.length > 0 && reconciledOk.length === ok.length;
  const gotBig = reconciledOk.reduce((a, i) => a + BigInt(i.result ?? "0"), 0n);
  const gotSummary =
    ok.length === 0
      ? ""
      : allReconciled
        ? ` · ${buy ? `${fmtTokens(toTokens(gotBig.toString(), decimals))} tokens` : fmtSol(lamToSol(gotBig.toString()), 4)}`
        : reconciledOk.length > 0
          ? ` · ${buy ? `${fmtTokens(toTokens(gotBig.toString(), decimals))} tokens` : fmtSol(lamToSol(gotBig.toString()), 4)} (${ok.length - reconciledOk.length} por conciliar)`
          : " · por conciliar";
  const where = source === "instant" ? "Instant Trade" : `Ticket · ${req.mode === "staggered" ? "escalonado" : "en paralelo"}`;

  if (failed > 0 || pending > 0) {
    useTradeReport.getState().set({ mint, order: v, req, source, at: Date.now() });
  } else {
    const cur = useTradeReport.getState().report;
    if (cur && cur.mint === mint) useTradeReport.getState().clear();
  }

  if (failed > 0) playFeedbackSound("error");
  else if (ok.length > 0 && pending === 0) playFeedbackSound("success");

  toast({
    tone: pending ? "warn" : ok.length === 0 ? "error" : failed || skipped ? "warn" : buy ? "buy" : "sell",
    title: pending ? `${buy ? "Compra" : "Venta"} en pausa · confirmación pendiente` : `${buy ? "Compra" : "Venta"} · ${ok.length}/${v.items.length} wallets entraron`,
    body: `${where}${gotSummary}${failed ? ` · ${failed} fallaron` : ""}${skipped ? ` · ${skipped} omitidas` : ""}${pending ? " · reanúdala desde el aviso de pausa" : ""}`,
    lines: v.items.map((i) => ({
      label: i.label,
      status: i.status === "OK" ? "ok" : i.status === "FAILED" ? "failed" : i.status === "SKIPPED" ? "skipped" : "pending",
      detail: i.status === "OK" ? (i.result !== null ? (buy ? `${fmtTokens(toTokens(i.result, decimals))} tokens` : fmtSol(lamToSol(i.result), 4)) : "confirmada · por conciliar") : (i.reason ?? (i.status === "PENDING" ? "Pendiente de confirmar" : undefined)),
    })),
  });
  void refreshLive();
  return v;
}

/** Vista previa del servidor (costes, MAX, motivo por wallet), con un pequeño retardo al teclear. */
export function useTradeQuote(req: { side: Side; walletIds: string[]; lamportsEach?: string; pct?: number; slippagePct: number } | null) {
  const mint = useLive((s) => s.mint);
  const [q, setQ] = useState<TradeQuote | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = req && mint ? JSON.stringify({ mint, ...req }) : "";
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const t = setTimeout(() => {
      api<TradeQuote>("/trade/quote", { method: "POST", body: JSON.parse(key) })
        .then((r) => alive && (setQ(r), setError(null)))
        .catch((e) => alive && setError((e as ApiError).message));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key]);
  return { quote: key ? q : null, error: key ? error : null };
}

/** Selección de wallets por carpeta; la wallet dev queda fuera salvo que se incluya de forma explícita. */
export function useWalletPicker(storeKey: string) {
  const uid = useSession((s) => s.status?.user.id);
  const key = userKey(uid, storeKey);
  const wallets = useLive((s) => s.wallets);
  const folders = useLive((s) => s.folders);
  const position = useLive((s) => s.position);
  const picked = useLive((s) => s.picked);
  const [scope, setScopeState] = useState<string>("all");
  const [includeDev, setIncludeDev] = useState(false);
  useEffect(() => {
    if (!key) return;
    try {
      const v = localStorage.getItem(key);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local leída tras montar
      if (v) setScopeState(v);
    } catch {}
  }, [key]);
  const setScope = (v: string) => {
    setScopeState(v);
    if (!key) return;
    try {
      localStorage.setItem(key, v);
    } catch {}
  };
  const validScope = scope === "all" || scope === "picked" || folders.some((f) => f.id === scope) ? scope : "picked";
  const pos = useMemo(() => new Map((position?.items ?? []).map((p) => [p.walletId, p])), [position]);
  const selected = useMemo(() => {
    if (validScope === "picked") return wallets.filter((w) => picked.includes(w.id)).map((w) => ({ ...w, tokens: BigInt(pos.get(w.id)?.tokens ?? "0"), lamports: BigInt(pos.get(w.id)?.lamports ?? "0") }));
    const base = validScope === "all" ? wallets : wallets.filter((w) => w.folderIds.includes(validScope));
    return base.filter((w) => includeDev || w.role !== "dev").map((w) => ({ ...w, tokens: BigInt(pos.get(w.id)?.tokens ?? "0"), lamports: BigInt(pos.get(w.id)?.lamports ?? "0") }));
  }, [wallets, validScope, includeDev, pos, picked]);
  const hasDev = validScope !== "picked" && (validScope === "all" ? wallets : wallets.filter((w) => w.folderIds.includes(validScope))).some((w) => w.role === "dev");
  return { folders: folders.filter((f) => wallets.some((w) => w.folderIds.includes(f.id))), scope: validScope, setScope, includeDev, setIncludeDev, hasDev, selected, pickedCount: picked.length };
}
