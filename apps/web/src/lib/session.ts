"use client";

import { create } from "zustand";
import type { SessionStatus } from "@nebula/shared";
import { api, ApiError } from "@/lib/api";

type SessionStore = {
  status: SessionStatus | null;
  error: ApiError | null;
  refresh: () => Promise<SessionStatus | null>;
  set: (s: SessionStatus) => void;
  logout: () => Promise<void>;
};

export const useSession = create<SessionStore>((set) => ({
  status: null,
  error: null,
  refresh: async () => {
    try {
      const s = await api<SessionStatus>("/auth/me");
      set({ status: s, error: null });
      return s;
    } catch (e) {
      const err = e as ApiError;
      // Sin sesión o sin servidor no se siguen mostrando datos de la cuenta.
      set({ error: err, ...(err.code === "BAD_SESSION" || err.code === "OFFLINE" ? { status: null } : {}) });
      return null;
    }
  },
  set: (s) => set({ status: s, error: null }),
  logout: async () => {
    try {
      await api("/auth/logout", { method: "POST", body: {} });
    } finally {
      set({ status: null });
      // recarga completa: ningún almacén del navegador conserva datos de la cuenta anterior
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.href = "/login";
    }
  },
}));

/** Perfil (test | mainnet) sin sesión, para las pantallas de acceso. */
export async function publicProfile(): Promise<"test" | "mainnet" | null> {
  try {
    const r = await fetch("/api/health", { cache: "no-store" });
    const j = (await r.json()) as { profile?: "test" | "mainnet" };
    return j.profile ?? null;
  } catch {
    return null;
  }
}
