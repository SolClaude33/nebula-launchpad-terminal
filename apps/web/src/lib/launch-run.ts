"use client";

import { create } from "zustand";
import { api, ApiError } from "@/lib/api";
import { toConfig, type Draft } from "@/lib/draft";

export type Check = { label: string; kind: "simulated" | "checked" | "setup"; ok: boolean; reason?: string; note?: string; units?: number; action?: "create-alt" };
export type LaunchView = {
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
  sells?: { walletId: string; label: string | null; /** por tiempo: ms desde la creación */ afterMs: number | null; /** por market cap: objetivo en USD */ mcUsd?: number | null; pct: number; status: "PENDING" | "SENT" | "OK" | "FAILED" | "SKIPPED" | "CANCELLED"; dueAt: number | null; orderId: string | null; reason: string | null; signature: string | null; lamportsOut: string | null }[];
  /** Cuándo entró la creación en un bloque (epoch ms): el T+0 de compras y ventas */
  landedAt?: number | null;
  bundleResult?: { transport: "simulated" | "block-engine"; bundleId: string | null; status: string; message?: string } | null;
  /** REQ-LAUNCH-015: programación activa (esperando, en pausa o fallida a su hora) */
  schedule: { at: number; state: "WAITING" | "PAUSED" | "FAILED"; error: string | null; cancellableUntil: number } | null;
};

/** Huella de lo que se simuló: si cambia el borrador, el dry-run deja de valer. */
export const fingerprint = (d: Draft) => JSON.stringify({ ...toConfig(d), draftId: undefined });

type RunStore = {
  view: LaunchView | null;
  fp: string | null;
  busy: "alt" | "launch" | "schedule" | null;
  error: string | null;
  load: (id: string) => Promise<void>;
  createAlt: (payerWalletId: string) => Promise<void>;
  /** Devuelve la vista aceptada por el servidor (o null si falló) para poder abrir el Live del mint. */
  launch: (d: Draft) => Promise<LaunchView | null>;
  schedule: (d: Draft, at: number) => Promise<void>;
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
    load: async (id) => {
      try {
        const v = await api<LaunchView>(`/launches/${id}`);
        set({ view: v, fp: null });
        if (active(v.status) || v.schedule?.state === "WAITING") watch(id);
      } catch {
        set({ view: null });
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
    launch: async (d) => {
      if (get().busy === "launch") return null;
      set({ busy: "launch", error: null });
      let out: LaunchView | null = null;
      try {
        const v = await api<LaunchView>("/launches/launch", { method: "POST", body: toConfig(d) });
        // Sin sondeo aquí: el asistente abre el Live del mint, que ya sigue el lanzamiento (useLaunchWatch).
        // Antes este sondeo seguía vivo tras salir del asistente y duplicaba cada petición.
        clearInterval(poll);
        set({ view: v, fp: fingerprint(d) });
        out = v;
      } catch (e) {
        set({ error: (e as ApiError).message });
      }
      set({ busy: null });
      return out;
    },
    // REQ-LAUNCH-015: comprueba y programa; el servidor lo guarda en SQLite y lo vuelve a comprobar a su hora
    schedule: async (d, at) => {
      set({ busy: "schedule", error: null });
      try {
        const v = await api<LaunchView>("/launches/schedule-now", { method: "POST", body: { config: toConfig(d), at } });
        set({ view: v, fp: fingerprint(d) });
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
    reset: () => {
      clearInterval(poll);
      set({ view: null, fp: null, busy: null, error: null });
    },
  };
});
