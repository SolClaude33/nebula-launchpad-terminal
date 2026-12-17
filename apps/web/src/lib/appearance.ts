"use client";

// Store de Zustand y utilidades DOM/audio de Apariencia (Nox v0.8.0), aisladas por cuenta mediante `userKey`.
import { create } from "zustand";
import { userKey } from "./local-prefs";
import {
  APPEARANCE_KEY,
  CANDLE_PALETTES,
  DEFAULT_APPEARANCE,
  appearanceStorageKey,
  sanitizeAppearance,
  type AppearancePrefs,
  type CandlePalette,
  type ChartDefaultFrame,
  type Density,
  type FontScale,
  type InstantPos,
  type LiveLayout,
} from "./appearance-prefs";

export {
  APPEARANCE_KEY,
  CANDLE_PALETTES,
  DEFAULT_APPEARANCE,
  appearanceStorageKey,
  sanitizeAppearance,
  type AppearancePrefs,
  type CandlePalette,
  type ChartDefaultFrame,
  type Density,
  type FontScale,
  type InstantPos,
  type LiveLayout,
};

export function readAppearance(uid: string | null | undefined): AppearancePrefs {
  const key = appearanceStorageKey(uid);
  if (!key || typeof window === "undefined") return { ...DEFAULT_APPEARANCE };
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? sanitizeAppearance(JSON.parse(raw)) : { ...DEFAULT_APPEARANCE };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function writeAppearance(uid: string | null | undefined, prefs: AppearancePrefs) {
  const key = appearanceStorageKey(uid);
  if (!key || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(prefs));
  } catch {}
}

export function applyAppearanceToDom(prefs: AppearancePrefs) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.density = prefs.density;
  root.dataset.fontScale = prefs.fontScale;
  root.dataset.candle = prefs.candlePalette;
  root.dataset.chartGrid = prefs.chartGrid ? "on" : "off";
}

/** Señal sonora sutil por Web Audio API, solo cuando el usuario la activó explícitamente. */
export function playFeedbackSound(kind: "success" | "error", force = false) {
  if (typeof window === "undefined") return;
  const prefs = useAppearance.getState().prefs;
  if (!force && ((kind === "success" && !prefs.soundSuccess) || (kind === "error" && !prefs.soundError))) return;
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = kind === "success" ? "sine" : "triangle";
    if (kind === "success") {
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.08);
    } else {
      osc.frequency.setValueAtTime(240, now);
      osc.frequency.exponentialRampToValueAtTime(160, now + 0.14);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + (kind === "success" ? 0.14 : 0.2));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.22);
    osc.onended = () => void ctx.close().catch(() => {});
  } catch {}
}

type AppearanceState = {
  uid: string | null;
  prefs: AppearancePrefs;
  load: (uid: string | null | undefined) => void;
  update: (patch: Partial<AppearancePrefs>) => void;
  reset: () => void;
};

export const useAppearance = create<AppearanceState>((set, get) => ({
  uid: null,
  prefs: { ...DEFAULT_APPEARANCE },
  load: (uid) => {
    const nextUid = uid ?? null;
    const prefs = readAppearance(nextUid);
    applyAppearanceToDom(prefs);
    set({ uid: nextUid, prefs });
  },
  update: (patch) => {
    const { uid, prefs } = get();
    const next = sanitizeAppearance({ ...prefs, ...patch });
    applyAppearanceToDom(next);
    writeAppearance(uid, next);
    set({ prefs: next });
  },
  reset: () => {
    const { uid } = get();
    const next = { ...DEFAULT_APPEARANCE };
    applyAppearanceToDom(next);
    writeAppearance(uid, next);
    if (uid && typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(userKey(uid, "instant.v2")!);
        window.localStorage.removeItem(userKey(uid, "live.widths.v1")!);
        window.localStorage.removeItem(userKey(uid, "live.split.v3")!);
      } catch {}
    }
    set({ prefs: next });
  },
}));
