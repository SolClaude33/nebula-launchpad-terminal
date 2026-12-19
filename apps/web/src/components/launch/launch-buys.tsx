"use client";

// Progreso de las compras de un lanzamiento (Quick/Pro): estado real de cada una y sus tiempos en ms desde la
// creación. Una compra enviada que aún no se confirma lo dice con su cuenta de segundos (no parece «en pausa»).
import { useEffect, useState } from "react";
import { Ban, CheckCircle2, CircleSlash, Clock, Loader2, Send, XCircle } from "lucide-react";
import { fmtAfter, fmtMc, fmtMs } from "@/lib/launch-format";
import { fmtLamports } from "@/lib/chain";
import type { LaunchView } from "@/lib/launch-run";

type Buy = LaunchView["buys"][number];
type Sell = NonNullable<LaunchView["sells"]>[number];

/** ¿Queda alguna venta programada por salir o por confirmar? */
export const sellsLive = (view: Pick<LaunchView, "sells">) => (view.sells ?? []).some((s) => s.status === "PENDING" || s.status === "SENT");

/** Estado legible de una venta programada; `short` para chips. */
export function sellState(s: Sell, now: number) {
  if (s.status === "OK") return { icon: <CheckCircle2 className="size-3.5 shrink-0 text-sell" aria-hidden />, text: `vendió el ${s.pct.toLocaleString("es-ES")} %`, short: "vendió", tone: "text-sell" };
  if (s.status === "FAILED") return { icon: <XCircle className="size-3.5 shrink-0 text-warn" aria-hidden />, text: "la venta falló", short: "venta fallida", tone: "text-warn" };
  if (s.status === "SKIPPED") return { icon: <CircleSlash className="size-3.5 shrink-0 text-faint" aria-hidden />, text: "venta omitida", short: "venta omitida", tone: "text-faint" };
  if (s.status === "CANCELLED") return { icon: <Ban className="size-3.5 shrink-0 text-faint" aria-hidden />, text: "venta cancelada", short: "venta cancelada", tone: "text-faint" };
  if (s.status === "SENT") return { icon: <Send className="size-3.5 shrink-0 animate-pulse text-accent-b" aria-hidden />, text: "enviada · esperando confirmación", short: "vendiendo", tone: "text-accent-b" };
  if (s.dueAt) {
    const left = Math.max(0, s.dueAt - now);
    return { icon: <Clock className="size-3.5 shrink-0 text-sell" aria-hidden />, text: `vende el ${s.pct.toLocaleString("es-ES")} % en ${fmtAfter(Math.ceil(left / 1000) * 1000)}`, short: `vende en ${fmtAfter(Math.ceil(left / 1000) * 1000)}`, tone: "text-sell" };
  }
  if (s.mcUsd != null) return { icon: <Clock className="size-3.5 shrink-0 text-sell" aria-hidden />, text: `vende el ${s.pct.toLocaleString("es-ES")} % al llegar a ${fmtMc(s.mcUsd)} de market cap`, short: `vende a ${fmtMc(s.mcUsd)}`, tone: "text-sell" };
  return { icon: <Clock className="size-3.5 shrink-0 text-muted" aria-hidden />, text: `vende el ${s.pct.toLocaleString("es-ES")} % a T+${fmtAfter(s.afterMs ?? 0)}`, short: `vende a T+${fmtAfter(s.afterMs ?? 0)}`, tone: "text-muted" };
}

/** Ventas programadas del lanzamiento: hora, porcentaje y lo que pasó de verdad con cada una. */
export function LaunchSells({ view, max = "max-h-40" }: { view: Pick<LaunchView, "sells">; max?: string }) {
  const sells = view.sells ?? [];
  const live = sellsLive(view);
  const now = useNow(live);
  if (!sells.length) return null;
  const ok = sells.filter((s) => s.status === "OK").length;
  return (
    <>
      <p className="mt-3 mb-1.5 flex items-center gap-1.5 text-[12px] text-muted">
        {live && <Loader2 className="size-3 animate-spin" aria-hidden />} Ventas programadas · {ok}/{sells.length}
      </p>
      <ul className={`scroll-thin ${max} space-y-1.5 overflow-y-auto`}>
        {sells.map((s) => {
          const st = sellState(s, now);
          return (
            <li key={s.walletId} className="text-[12px]">
              <div className="flex items-center gap-2">
                {st.icon}
                <span className="min-w-0 flex-1 truncate">
                  {s.label ?? "N/D"}
                  {s.role === "dev" && <span className="chip chip-violet ml-1.5 h-[18px] px-1.5 align-middle text-[10px]">dev</span>}
                </span>
                {s.lamportsOut && <span className="num text-muted">+{fmtLamports(BigInt(s.lamportsOut), 4)}</span>}
              </div>
              <div className="num mt-0.5 flex flex-wrap gap-x-2 pl-5.5 text-[11px] text-faint">
                <span className={st.tone}>{st.text}</span>
                <span>
                  {s.pct.toLocaleString("es-ES")} % · {s.mcUsd != null ? `market cap ≥ ${fmtMc(s.mcUsd)}` : `T+${fmtMs(s.afterMs ?? 0)}`}
                </span>
              </div>
              {s.reason && s.status !== "OK" && <p className="pl-5.5 text-[11px] text-muted">{s.reason}</p>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Estado legible de una compra; `short` para chips. */
export function buyState(b: Buy, now: number) {
  if (b.status === "OK") return { icon: <CheckCircle2 className="size-3.5 shrink-0 text-buy" aria-hidden />, text: "entró", short: "entró", tone: "text-buy" };
  if (b.status === "FAILED") return { icon: <XCircle className="size-3.5 shrink-0 text-sell" aria-hidden />, text: "falló", short: "falló", tone: "text-sell" };
  if (b.status === "SKIPPED") return { icon: <CircleSlash className="size-3.5 shrink-0 text-faint" aria-hidden />, text: "omitida", short: "omitida", tone: "text-faint" };
  if (b.sentAt) {
    const s = Math.max(0, Math.round((now - b.sentAt) / 1000));
    return { icon: <Send className="size-3.5 shrink-0 animate-pulse text-accent-b" aria-hidden />, text: `enviada · esperando confirmación · ${s} s`, short: `confirmando ${s} s`, tone: "text-accent-b" };
  }
  return { icon: <Clock className="size-3.5 shrink-0 text-muted" aria-hidden />, text: "en cola", short: "en cola", tone: "text-muted" };
}

export function LaunchBuys({ view, max = "max-h-48" }: { view: Pick<LaunchView, "mode" | "buys" | "bundleResult">; max?: string }) {
  const live = view.buys.some((b) => b.status === "PENDING");
  const now = useNow(live);
  const ok = view.buys.filter((b) => b.status === "OK").length;
  return (
    <>
      <p className="mt-3 mb-1.5 flex items-center gap-1.5 text-[12px] text-muted">
        {live && <Loader2 className="size-3 animate-spin" aria-hidden />} Compras · {ok}/{view.buys.length}
      </p>
      {view.bundleResult?.transport === "simulated" && <p className="mb-1.5 text-[11.5px] text-warn">Bundle simulado en local. No se llamó al Block Engine y no hay bundle_id.</p>}
      {view.bundleResult?.transport === "block-engine" && <p className="num mb-1.5 text-[11.5px] text-faint">{view.bundleResult.bundleId ? `Bundle ${view.bundleResult.bundleId}` : "Bundle enviado al Block Engine"} · {view.bundleResult.status}{view.bundleResult.message ? ` · ${view.bundleResult.message}` : ""}</p>}
      <ul className={`scroll-thin ${max} space-y-1.5 overflow-y-auto`}>
        {view.buys.map((b) => {
          const st = buyState(b, now);
          return (
            <li key={b.ord} className="text-[12px]">
              <div className="flex items-center gap-2">
                {st.icon}
                <span className="min-w-0 flex-1 truncate">{b.label}</span>
                <span className="num text-muted">{fmtLamports(BigInt(b.lamports), 3)}</span>
              </div>
              <div className="num mt-0.5 flex flex-wrap gap-x-2 pl-5.5 text-[11px] text-faint">
                <span className={st.tone}>{st.text}</span>
                {b.role === "bundle" && <span>bundle</span>}
                {b.role === "snipe" && <span>snipe</span>}
                {view.mode === "pro" && b.role !== "bundle" && <span>espera {fmtMs(b.delayMs ?? 0)}</span>}
                {b.sentAfterMs != null && <span title="Envío, en ms desde que la creación entró en un bloque">salió T+{fmtMs(b.sentAfterMs)}</span>}
                {b.confirmedAfterMs != null && <span title="Confirmación, en ms desde la confirmación de la creación">confirmó T+{fmtMs(b.confirmedAfterMs)}</span>}
              </div>
              {b.reason && <p className="truncate pl-5.5 text-[11px] text-sell">{b.reason}</p>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
