"use client";

import { create } from "zustand";
import { api, ApiError } from "@/lib/api";
// solo el tipo: esta ficha la usa el Live, que no debe cargar el borrador del asistente
import type { LaunchConfig } from "@/lib/draft";

export type Check = { label: string; kind: "simulated" | "checked" | "setup"; ok: boolean; reason?: string; note?: string; units?: number; action?: "create-alt" };
export type LaunchView = {
  feeShare?: { state: { status: "RUNNING" | "OK" | "FAILED"; error?: string } | null } | null;
  id: string;
  status: "PREPARED" | "CREATING" | "CREATED" | "BUYING" | "DONE" | "FAILED" | "PAUSED";
  pausedFrom: string | null;
  mint: string;
  createSignature: string | null;
  error: string | null;
  name: string;
  symbol: string;
  mode: "quick" | "pro" | "manual";
  preflight: { ok: boolean; checks: Check[]; at: number } | null;
  buys: { ord: number; role?: "bundle" | "snipe" | string; walletId: string; label: string; lamports: number; status: "PENDING" | "OK" | "FAILED" | "SKIPPED"; tokens: string | null; signature: string | null; reason: string | null; delayMs?: number; sentAt?: number | null; sentAfterMs?: number | null; confirmedAfterMs?: number | null }[];
  /** Ventas programadas del lanzamiento (una por wallet como mucho); `dueAt` es su hora real una vez creado el token */
  sells?: { walletId: string; /** papel de la wallet en el lanzamiento */ role?: "dev" | "bundle" | "snipe"; label: string | null; /** por tiempo: ms desde la creación */ afterMs: number | null; /** por market cap: objetivo en USD */ mcUsd?: number | null; pct: number; status: "PENDING" | "SENT" | "OK" | "FAILED" | "SKIPPED" | "CANCELLED"; dueAt: number | null; orderId: string | null; reason: string | null; signature: string | null; lamportsOut: string | null }[];
  /** Cuándo entró la creación en un bloque (epoch ms): el T+0 de compras y ventas */
  landedAt?: number | null;
  bundleResult?: { transport: "simulated" | "block-engine"; bundleId: string | null; status: string; message?: string } | null;
  /** REQ-LAUNCH-015: programación activa (esperando, en pausa o fallida a su hora) */
  schedule: { at: number; state: "WAITING" | "PAUSED" | "FAILED"; error: string | null; cancellableUntil: number } | null;
};

/** Huella de lo que se simuló: si cambia el borrador, el dry-run deja de valer. */
const fingerprint = (c: LaunchConfig) => JSON.stringify({ ...c, draftId: undefined });

/**
 * El clic en «Lanzar», visto desde el Live: el asistente abre `/t/<mint>?launch=<id>` en el mismo clic, sin esperar al
 * servidor, y esta ficha (que vive en memoria y sobrevive al cambio de pantalla) dice en qué va la petición:
 * `checking` (comprobando; aún no hay nada enviado), `sent` (el servidor aceptó y ya está creando), `rejected` (la
 * comprobación encontró algo: no se envió nada) o `error` (la petición falló antes de lanzar).
 */
export type PendingLaunch = { id: string; mint: string; name: string; symbol: string; devWalletId?: string; at: number; phase: "checking" | "sent" | "rejected" | "error"; checks: Check[]; message: string | null };

type RunStore = {
  view: LaunchView | null;
  fp: string | null;
  busy: "alt" | "launch" | "schedule" | null;
  error: string | null;
  /** Borrador cuya vista ya se pidió al servidor (exista o no): hasta entonces no se sabe si ya se lanzó. */
  ready: string | null;
  /** Mint reservado para el borrador (se pide al llegar a «Revisar»): con él se abre el Live sin esperar. */
  mint: { draftId: string; mint: string } | null;
  pending: PendingLaunch | null;
  load: (id: string) => Promise<void>;
  createAlt: (payerWalletId: string) => Promise<void>;
  reserve: (draftId: string) => Promise<string | null>;
  /**
   * Lanza sin esperar: deja la ficha `pending` al momento (para que el Live la pinte ya) y devuelve la promesa con la
   * vista aceptada por el servidor (o null si la comprobación o la petición fallaron).
   */
  launch: (body: LaunchConfig, mint: string) => Promise<LaunchView | null>;
  schedule: (body: LaunchConfig, at: number) => Promise<void>;
  cancelSchedule: (id: string) => Promise<void>;
  reset: () => void;
};

let poll: ReturnType<typeof setInterval> | undefined;
const active = (s?: string) => s === "CREATING" || s === "CREATED" || s === "BUYING";

export const useLaunchRun = create<RunStore>((set, get) => {
  const watch = (id: string) => {
    clearInterval(poll);
    poll = setInterval(async () => {
      try {
        const v = await api<LaunchView>(`/launches/${id}`);
        set({ view: v });
        if (!active(v.status) && v.schedule?.state !== "WAITING") clearInterval(poll);
      } catch {}
    }, 1000);
  };
  return {
    view: null,
    fp: null,
    busy: null,
    error: null,
    ready: null,
    mint: null,
    pending: null,
    load: async (id) => {
      try {
        const v = await api<LaunchView>(`/launches/${id}`);
        set({ view: v, fp: null, ready: id });
        if (active(v.status) || v.schedule?.state === "WAITING") watch(id);
      } catch {
        set({ view: null, ready: id });
      }
    },
    reserve: async (draftId) => {
      try {
        const r = await api<{ mint: string }>(`/launches/${encodeURIComponent(draftId)}/reserve`, { method: "POST", body: {} });
        set({ mint: { draftId, mint: r.mint } });
        return r.mint;
      } catch (e) {
        set({ error: (e as ApiError).message });
        return null;
      }
    },
    // La tabla de direcciones propia (una sola vez, la paga la wallet dev); después se vuelve a pulsar Lanzar
    createAlt: async (payerWalletId) => {
      set({ busy: "alt", error: null });
      try {
        await api("/launches/alt", { method: "POST", body: { payerWalletId } });
        set({ view: null });
      } catch (e) {
        set({ error: (e as ApiError).message });
      }
      set({ busy: null });
    },
    // Un solo botón: el servidor comprueba (saldos, metadatos, simulación) y lanza en la misma llamada.
    // Si algo falla no se envía nada y vuelve la vista con las comprobaciones. REQ-LAUNCH-016: un lanzamiento por borrador.
    launch: async (body, mint) => {
      const cur = get();
      // un doble clic, o volver atrás y pulsar otra vez mientras la primera petición sigue viva: no hay segunda
      if (cur.pending?.id === body.draftId && cur.pending.phase === "checking") return null;
      const mine: PendingLaunch = { id: body.draftId, mint, name: body.name, symbol: body.symbol, devWalletId: body.devWalletId, at: Date.now(), phase: "checking", checks: [], message: null };
      // síncrono: quien abra el Live en este mismo clic ya encuentra la ficha
      set({ busy: "launch", error: null, pending: mine });
      const settle = (p: Partial<PendingLaunch>) => {
        if (get().pending?.at === mine.at) set({ pending: { ...mine, ...p } });
      };
      let out: LaunchView | null = null;
      try {
        const v = await api<LaunchView>("/launches/launch", { method: "POST", body });
        // Sin sondeo aquí: el Live del mint ya sigue el lanzamiento (useLaunchWatch).
        clearInterval(poll);
        set({ view: v, fp: fingerprint(body), ready: body.draftId });
        if (v.status === "PREPARED") {
          // la comprobación encontró algo: no se envió nada
          settle({ phase: "rejected", checks: (v.preflight?.checks ?? []).filter((c) => !c.ok), mint: v.mint });
        } else {
          settle({ phase: "sent", mint: v.mint });
          out = v;
        }
      } catch (e) {
        const message = (e as ApiError).message;
        set({ error: message });
        settle({ phase: "error", message });
      }
      if (get().busy === "launch") set({ busy: null });
      return out;
    },
    // REQ-LAUNCH-015: comprueba y programa; el servidor lo guarda en SQLite y lo vuelve a comprobar a su hora
    schedule: async (body, at) => {
      set({ busy: "schedule", error: null });
      try {
        const v = await api<LaunchView>("/launches/schedule-now", { method: "POST", body: { config: body, at } });
        set({ view: v, fp: fingerprint(body) });
        if (v.schedule) watch(v.id);
      } catch (e) {
        set({ error: (e as ApiError).message });
      }
      set({ busy: null });
    },
    cancelSchedule: async (id) => {
      set({ busy: "schedule", error: null });
      try {
        set({ view: await api<LaunchView>(`/launches/${id}/schedule/cancel`, { method: "POST", body: {} }) });
      } catch (e) {
        set({ error: (e as ApiError).message });
      }
      set({ busy: null });
    },
    // Al abrir el asistente. La ficha `pending` no se toca (es del Live) y, si hay una comprobación en vuelo, el
    // botón sigue ocupado: volver atrás no permite lanzar otra vez.
    reset: () => {
      clearInterval(poll);
      set({ view: null, fp: null, busy: get().pending?.phase === "checking" ? "launch" : null, error: null, ready: null, mint: null });
    },
  };
});
