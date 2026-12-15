"use client";

import { create } from "zustand";
import type { SessionStatus } from "@nebula/shared";
import { api, ApiError, setExpectedUser } from "@/lib/api";
import { toast } from "@/lib/toast";

type SessionStore = {
  status: SessionStatus | null;
  error: ApiError | null;
  refresh: () => Promise<SessionStatus | null>;
  set: (s: SessionStatus) => void;
  logout: () => Promise<void>;
};

/** Fija la cuenta de esta pestaña. Si ya había otra, la pestaña se recarga: nada de la anterior sigue en memoria. */
function adopt(prev: SessionStatus | null, next: SessionStatus) {
  if (prev && prev.user.id !== next.user.id) {
    setExpectedUser(null);
    window.location.reload();
    return false;
  }
  setExpectedUser(next.user.id);
  return true;
}

export const useSession = create<SessionStore>((set, get) => ({
  status: null,
  error: null,
  refresh: async () => {
    try {
      const s = await api<SessionStatus>("/auth/me");
      if (!adopt(get().status, s)) return null;
      set({ status: s, error: null });
      return s;
    } catch (e) {
      const err = e as ApiError;
      // Sin sesión o sin servidor no se siguen mostrando datos de la cuenta.
      set({ error: err, ...(err.code === "BAD_SESSION" || err.code === "OFFLINE" ? { status: null } : {}) });
      return null;
    }
  },
  set: (s) => {
    if (adopt(get().status, s)) set({ status: s, error: null });
  },
  logout: async () => {
    try {
      await api("/auth/logout", { method: "POST", body: {} });
    } catch (e) {
      const err = e as ApiError;
      // Sin confirmar que la sesión se cerró no se sale: el login la vería abierta y volvería a entrar solo.
      if (err.code !== "BAD_SESSION" && err.code !== "SESSION_CHANGED") {
        toast({ tone: "error", title: "No se pudo cerrar la sesión", body: `${err.message} Vuelve a intentarlo.` });
        return;
      }
    }
    setExpectedUser(null);
    set({ status: null });
    // recarga completa: ningún almacén del navegador conserva datos de la cuenta anterior
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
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
