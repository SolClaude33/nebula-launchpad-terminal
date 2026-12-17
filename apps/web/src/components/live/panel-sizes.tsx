"use client";

import { useEffect, useState } from "react";
import { userKey } from "@/lib/local-prefs";
import { useSession } from "@/lib/session";

type Panel = "side" | "feed";
type Widths = Partial<Record<Panel, number>>;
const MIN = { feed: 228, side: 260 };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

// Cada tirador mueve su propia columna. Se reservan 8 px para cada tirador y espacio para el gráfico.
export function usePanelSizes(hasFeedEnabled = false) {
  const uid = useSession((s) => s.status?.user.id);
  const key = userKey(uid, "live.widths.v1");
  const [el, container] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ width: 0, side: 320, feed: 300, wideEnough: false });
  const [prefs, setPrefs] = useState<Widths>({});
  useEffect(() => {
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      setBox({
        width: el.clientWidth,
        side: parseInt(style.getPropertyValue("--side")),
        feed: parseInt(style.getPropertyValue("--feed")),
        wideEnough: matchMedia("(min-width: 75rem)").matches,
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [el]);
  useEffect(() => {
    const next: Widths = {};
    try {
      const saved = JSON.parse((key && localStorage.getItem(key)) || "{}");
      for (const p of ["feed", "side"] as const) if (Number.isFinite(saved?.[p])) next[p] = saved[p];
    } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencias de la cuenta tras hidratar
    setPrefs(next);
  }, [key]);

  const hasFeed = hasFeedEnabled && box.wideEnough;
  const available = box.width - 328 - (hasFeed ? 16 : 8);
  const side = clamp(prefs.side ?? box.side, MIN.side, Math.max(MIN.side, available - (hasFeed ? MIN.feed : 0)));
  const feed = hasFeed ? clamp(prefs.feed ?? box.feed, MIN.feed, Math.max(MIN.feed, available - side)) : 0;
  const widths = { side, feed };
  const save = (next: Widths) => {
    setPrefs(next);
    try {
      if (key) localStorage.setItem(key, JSON.stringify(next));
    } catch {}
  };
  const separator = (panel: Panel) => {
    const min = MIN[panel];
    const max = Math.max(min, available - (panel === "side" ? feed : side));
    const width = widths[panel];
    const change = (v: number) => ({ ...prefs, [panel]: clamp(Math.round(v), min, max) });
    const reset = () => save({ ...prefs, [panel]: undefined });
    return (
      <div
        role="separator"
        aria-label={panel === "side" ? "Redimensionar panel de operación" : "Redimensionar gráfico y trades"}
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={width + " píxeles"}
        tabIndex={0}
        title="Arrastra o usa las flechas. Doble clic para restablecer."
        className={`group w-2 shrink-0 cursor-col-resize touch-none items-center justify-center ${panel === "feed" ? "hidden min-[75rem]:flex" : "flex"}`}
        onDoubleClick={reset}
        onKeyDown={(e) => {
          if (e.key === "Enter") return reset();
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          save(change(e.key === "Home" ? min : e.key === "End" ? max : width + (e.key === "ArrowLeft" ? 16 : -16)));
        }}
        onPointerDown={(e) => {
          if (!el || e.button !== 0 || !e.isPrimary) return;
          const target = e.currentTarget;
          const zoom = el.getBoundingClientRect().width / el.clientWidth;
          const start = e.clientX;
          target.setPointerCapture(e.pointerId);
          let last = prefs;
          const move = (ev: PointerEvent) => {
            if (ev.pointerId !== e.pointerId) return;
            last = change(width + (start - ev.clientX) / zoom);
            setPrefs(last);
          };
          const end = () => {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("lostpointercapture", end);
            save(last);
          };
          target.addEventListener("pointermove", move);
          target.addEventListener("lostpointercapture", end);
        }}
      >
        <span className="h-10 w-[3px] rounded-full bg-line-strong transition-colors group-hover:bg-pick group-focus-visible:bg-pick" />
      </div>
    );
  };
  return { container, separator, side: box.width ? side : undefined, feed: box.width && hasFeed ? feed : undefined };
}
