"use client";

// La simulación del plan (Parámetros y Revisar, vista «Gráfico»): la curva del market cap que dejaría el plan si
// nadie más comprara. El borrador se traduce a eventos (`POST /launches/simulate`) con los mismos tiempos que la línea
// de tiempo: el dev buy en T+0, el bundle en T+0, el snipe en sus esperas (Pro) o una tras otra (Quick), y las ventas
// por tiempo a su hora; las de market cap, cuando la curva llega a ese valor (el servidor lo decide).
import { useEffect, useMemo, useState } from "react";
import { api, type ApiError } from "./api";
import { QUICK_GAP_MS, bundleAmounts, buysAfterCreate, delayTimeline, planAmounts, sellOf, sellOk, toLamports, type Draft } from "./draft";

export type SimRole = "dev" | "bundle" | "snipe";
export type SimEvent = { id: string; kind: "buy"; lamports: string; at: number } | { id: string; kind: "sell"; of: string; pct: number; at?: number; mcLamports?: string };
export type SimBody = { devBuyLamports: string; events: SimEvent[] };
export type SimPoint = { id: string; kind: "buy" | "sell"; at: number; lamports: string; tokens: string; mcLamports: string };
export type SimResult = { start: { mcLamports: string }; points: SimPoint[]; skipped: { id: string; reason: string }[]; final: { mcLamports: string; graduationPct: number } };
/** Quién hace cada evento: la wallet, su papel y su posición (B1, S2…), para los marcadores y el tooltip. */
export type SimActor = { walletId: string; role: SimRole; badge: string; pct?: number; mcUsd?: number };

export const MAX_SIM_EVENTS = 60;

/** El cuerpo de la simulación y, aparte, quién hace cada evento y lo que no se pudo incluir. */
export function simulationOf(d: Draft, solUsd: number | null) {
  const actors = new Map<string, SimActor>();
  const notes: string[] = [];
  const events: SimEvent[] = [];
  const dev = toLamports(d.devBuy);
  if (d.devWalletId) actors.set("dev", { walletId: d.devWalletId, role: "dev", badge: "D" });
  const buyId = new Map<string, string>();
  if (d.devWalletId) buyId.set(d.devWalletId, "dev");
  if (buysAfterCreate(d)) {
    const bAmounts = bundleAmounts(d);
    (d.bundle ?? []).forEach((w, i) => {
      if (!(bAmounts[i] > 0n)) return;
      const id = `b${i + 1}`;
      buyId.set(w, id);
      actors.set(id, { walletId: w, role: "bundle", badge: `B${i + 1}` });
      events.push({ id, kind: "buy", lamports: bAmounts[i].toString(), at: 0 });
    });
    const sAmounts = planAmounts(d);
    const cum = d.launchMode === "pro" ? delayTimeline(d) : d.plan.map((_, i) => (i + 1) * QUICK_GAP_MS);
    d.plan.forEach((w, i) => {
      const at = cum[i];
      if (!(sAmounts[i] > 0n) || !Number.isFinite(at)) return;
      const id = `s${i + 1}`;
      buyId.set(w, id);
      actors.set(id, { walletId: w, role: "snipe", badge: `S${i + 1}` });
      events.push({ id, kind: "buy", lamports: sAmounts[i].toString(), at });
    });
  }
  let noPrice = 0;
  for (const [w, of] of buyId) {
    const s = sellOf(d, w);
    if (!sellOk(s)) continue;
    if (of === "dev" && !(dev > 0n)) continue;
    const buyer = actors.get(of)!;
    const id = `x-${of}`;
    if (s.kind === "time") {
      actors.set(id, { ...buyer, pct: s.pct });
      events.push({ id, kind: "sell", of, pct: s.pct, at: s.afterMs });
    } else if (solUsd && solUsd > 0) {
      actors.set(id, { ...buyer, pct: s.pct, mcUsd: s.mcUsd });
      events.push({ id, kind: "sell", of, pct: s.pct, mcLamports: BigInt(Math.round((s.mcUsd / solUsd) * 1e9)).toString() });
    } else noPrice++;
  }
  if (noPrice) notes.push(`${noPrice === 1 ? "Una venta por market cap no aparece" : `${noPrice} ventas por market cap no aparecen`}: falta el precio de SOL para pasar de USD a SOL.`);
  if (events.length > MAX_SIM_EVENTS) {
    notes.push(`Solo se simulan los primeros ${MAX_SIM_EVENTS} eventos.`);
    events.length = MAX_SIM_EVENTS;
  }
  return { body: { devBuyLamports: dev.toString(), events } satisfies SimBody, actors, notes, empty: !(dev > 0n) && events.length === 0 };
}

export type SimState = { status: "idle" | "loading" | "ready" | "error"; result: SimResult | null; error: string | null };

/** Pide la simulación cuando cambia el plan (con un respiro y cancelando la petición anterior). */
export function useSimulation(body: SimBody, enabled: boolean): SimState {
  const key = useMemo(() => JSON.stringify(body), [body]);
  const [got, setGot] = useState<{ key: string; result: SimResult | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      api<SimResult>("/launches/simulate", { method: "POST", body: JSON.parse(key) as SimBody, signal: ctl.signal })
        .then((result) => setGot({ key, result, error: null }))
        .catch((e: unknown) => {
          if (!ctl.signal.aborted) setGot({ key, result: null, error: (e as ApiError).message || "No se pudo simular el plan." });
        });
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [key, enabled]);
  if (!enabled) return { status: "idle", result: null, error: null };
  if (!got) return { status: "loading", result: null, error: null };
  // mientras llega la nueva se sigue viendo la anterior (sin parpadeo al teclear)
  if (got.key !== key) return { status: "loading", result: got.result, error: null };
  return got.error ? { status: "error", result: null, error: got.error } : { status: "ready", result: got.result, error: null };
}
