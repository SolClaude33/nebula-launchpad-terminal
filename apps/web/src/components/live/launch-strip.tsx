"use client";

// Lanzamiento en curso dentro del Live (al pulsar «Lanzar» el asistente abre /t/<mint>?launch=<id>):
// mientras el token no existe, «Creando $SYM…»; después, una tira con el estado y cada compra.
import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Ban, CheckCircle2, Loader2, PauseCircle, Play, Rocket, Table2, TriangleAlert, X, XCircle } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { fmtMs } from "@/lib/launch-format";
import { useLaunchRun, type Check, type LaunchView, type PendingLaunch } from "@/lib/launch-run";
import { LaunchBuys, LaunchSells, buyState, sellState, sellsLive, useNow } from "@/components/launch/launch-buys";

const ACTIVE = ["PREPARED", "CREATING", "CREATED", "BUYING"];
const STATUS: Record<string, string> = { PREPARED: "Preparando", CREATING: "Creando el token", CREATED: "Token creado", BUYING: "Comprando", DONE: "Lanzado", FAILED: "Falló", PAUSED: "En pausa", CANCELLED: "Cancelado" };

/** Sondea el lanzamiento mientras está en marcha (200 ms hasta la creación, luego 700 ms) y se detiene al terminar. */
export function useLaunchWatch(id: string | null) {
  const [view, setView] = useState<LaunchView | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    const from = Date.now();
    let creating = false;
    const loop = async () => {
      try {
        // Mientras se crea, el servidor retiene la respuesta hasta que el token existe (`wait`): se sabe al momento.
        const v = await api<LaunchView>(`/launches/${encodeURIComponent(id)}${creating ? "?wait=created" : ""}`);
        if (!alive) return;
        setView(v);
        creating = v.status === "CREATING" && !v.createSignature;
        // Con ventas programadas por salir se sigue mirando aunque el lanzamiento ya haya terminado.
        if (ACTIVE.includes(v.status)) t = setTimeout(loop, creating ? 0 : v.createSignature ? 700 : 200);
        else if (sellsLive(v) || v.feeShare?.state?.status === "RUNNING") t = setTimeout(loop, 700);
      } catch {
        // Recién pulsado «Lanzar» el lanzamiento aún no existe en el servidor (se está comprobando): se insiste rápido.
        // También al principio sin ficha: si el clic se hizo en otra ventana, la suya puede llegar después.
        const p = useLaunchRun.getState().pending;
        const soon = p?.id === id ? p.phase !== "rejected" && p.phase !== "error" : Date.now() - from < 20_000;
        if (alive) t = setTimeout(loop, soon ? 200 : 1500);
      }
    };
    void loop();
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [id, nonce]);
  return { view, refresh: () => setNonce((n) => n + 1) };
}

async function cancelSells(id: string, refresh: () => void) {
  try {
    await api(`/launches/${encodeURIComponent(id)}/sells/cancel`, { method: "POST", body: {} });
    toast({ tone: "info", title: "Ventas programadas canceladas", body: "Las que aún no habían salido ya no se ejecutan. Las wallets conservan sus tokens." });
    refresh();
  } catch (e) {
    toast({ tone: "error", title: "No se pudieron cancelar", body: (e as ApiError).message });
  }
}

async function resumeLaunch(id: string, refresh: () => void) {
  try {
    await api(`/launches/${encodeURIComponent(id)}/resume`, { method: "POST", body: {} });
    refresh();
  } catch (e) {
    toast({ tone: "error", title: "No se pudo reanudar", body: (e as ApiError).message });
  }
}

/**
 * La comprobación previa encontró algo (o la petición no llegó): no se envió nada. Dice qué falló y devuelve a
 * «Revisar» con el borrador intacto.
 */
function LaunchRejected({ id, symbol, devWalletId, checks, message }: { id: string; symbol: string; devWalletId?: string; checks: Check[]; message: string | null }) {
  const [altBusy, setAltBusy] = useState(false);
  const [altDone, setAltDone] = useState(false);
  const [altErr, setAltErr] = useState<string | null>(null);
  const createAltNow = async () => {
    if (!devWalletId) return;
    setAltBusy(true);
    setAltErr(null);
    try {
      await api("/launches/alt", { method: "POST", body: { payerWalletId: devWalletId } });
      setAltDone(true);
      toast({ tone: "buy", title: "Tabla de direcciones creada", body: "Vuelve a Revisar y pulsa Lanzar." });
    } catch (e) {
      setAltErr((e as ApiError).message);
    }
    setAltBusy(false);
  };
  return (
    <div className="app-fill grid place-items-center p-6">
      <div className="panel w-full max-w-[520px] rounded-[var(--radius-xl)] p-6" role="alert">
        <div className="flex items-center gap-3">
          <TriangleAlert className="size-5 shrink-0 text-warn" aria-hidden />
          <h1 className="text-[19px] font-semibold tracking-[-0.022em]">{symbol ? `$${symbol} no se lanzó` : "No se lanzó"}</h1>
        </div>
        <p className="mt-2 text-[13px] text-muted">{checks.length ? "La comprobación previa encontró esto. No se envió nada y no se gastó nada; tu borrador sigue intacto." : "La petición no llegó a lanzarse. No se envió nada; tu borrador sigue intacto."}</p>
        {checks.length > 0 && (
          <ul className="mt-4 space-y-2 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3 text-[12.5px]">
            {checks.map((c, i) => (
              <li key={i} className="flex items-start gap-2">
                {c.action === "create-alt" && altDone ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-buy" aria-hidden /> : <XCircle className="mt-0.5 size-3.5 shrink-0 text-sell" aria-hidden />}
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{c.label}</span>
                  {c.reason && <span className="block text-muted">{c.action === "create-alt" && altDone ? "Tabla creada. Ya puedes volver a Revisar y lanzar." : c.reason}</span>}
                  {c.action === "create-alt" && devWalletId && !altDone && (
                    <button type="button" onClick={createAltNow} disabled={altBusy} className="btn btn-primary mt-2 h-8 gap-1.5 px-3 text-[12px] font-semibold">
                      {altBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Table2 className="size-3.5" aria-hidden />}
                      {altBusy ? "Creando tabla…" : "Crear la tabla ahora"}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        {altErr && <p className="mt-3 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-2.5 text-[12.5px] text-sell">{altErr}</p>}
        {message && <p className="mt-4 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3 text-[12.5px] text-sell">{message}</p>}
        <div className="mt-5 flex gap-2">
          <Link href={`/launch/new?draft=${encodeURIComponent(id)}&step=5`} className="btn btn-primary h-9 px-4 text-[13px] font-semibold">
            <ArrowLeft className="size-4" aria-hidden /> Volver a Revisar
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Pantalla mientras el token aún no existe en cadena: «Lanzando…» en el mismo clic (la comprobación aún viaja),
 * «Creando…» cuando ya salió, y lo que pasó si la comprobación o la creación fallaron. `pending` es la ficha del
 * clic (en memoria); sin ella (p. ej. tras recargar) manda la vista del servidor.
 */
export function LaunchPending({ view, refresh, pending = null, id = null }: { view: LaunchView | null; refresh: () => void; pending?: PendingLaunch | null; id?: string | null }) {
  const symbol = view?.symbol ?? pending?.symbol ?? "";
  if (pending?.phase === "rejected" || pending?.phase === "error") return <LaunchRejected id={pending.id} symbol={symbol} devWalletId={pending.devWalletId} checks={pending.checks} message={pending.message} />;
  // La vista del servidor puede ser la de un intento anterior mientras el clic de ahora se comprueba: manda la ficha
  const checking = pending?.phase === "checking" || (!!pending && view?.status === "PREPARED");
  if (!checking && view?.status === "PREPARED" && view.preflight && !view.preflight.ok) return <LaunchRejected id={view.id} symbol={symbol} devWalletId={pending?.devWalletId} checks={view.preflight.checks.filter((c) => !c.ok)} message={null} />;
  const failed = !checking && view?.status === "FAILED";
  const paused = !checking && view?.status === "PAUSED";
  // sin ficha y aún sin enviar (recarga a media comprobación, o un programado): no está «creando» nada todavía
  const idle = !pending && view?.status === "PREPARED";
  const draftId = view?.id ?? pending?.id ?? id;
  return (
    <div className="app-fill grid place-items-center p-6">
      {/* mientras se crea, la corona gira en el borde: es lo único de la pantalla que se mueve */}
      <div className={`panel w-full max-w-[460px] rounded-[var(--radius-xl)] p-6 ${failed || paused || idle ? "" : "corona"}`} role="status" aria-live="polite">
        <div className="flex items-center gap-3">
          {failed ? <TriangleAlert className="size-5 text-sell" aria-hidden /> : paused || idle ? <PauseCircle className="size-5 text-warn" aria-hidden /> : <Loader2 className="size-5 animate-spin text-accent" aria-hidden />}
          <h1 className="text-[19px] font-semibold tracking-[-0.022em]">{failed ? "La creación falló" : paused ? "Lanzamiento en pausa" : idle ? `${symbol ? `$${symbol}` : "El token"} aún no se ha lanzado` : `${checking ? "Lanzando" : "Creando"} ${symbol ? `$${symbol}` : "el token"}…`}</h1>
        </div>
        <p className="mt-2 text-[13px] text-muted">
          {failed
            ? (view?.error ?? "No se creó ningún token.")
            : paused
              ? "Falta saber si la creación entró. Reanuda para comprobarlo en la cadena (nunca duplica)."
              : idle
                ? view?.schedule
                  ? "Está programado: se lanzará a su hora y este Live se abrirá solo cuando el token exista."
                  : "La comprobación está en marcha o quedó sin lanzar. Vuelve al asistente para verlo."
                : checking
                  ? "Comprobando saldos, metadatos y la simulación. Si todo está en verde la creación sale sola; si no, no se envía nada. Aquí podrás operar en cuanto el token exista."
                  : "Crear el token y el dev buy van en la misma transacción. El gráfico aparece aquí en cuanto se confirma."}
        </p>
        {view && (view.sells ?? []).length > 0 && (
          <div className="mt-4 rounded-[var(--radius-sm)] border border-line bg-surface-2/40 px-3 pb-3">
            <LaunchSells view={view} max="max-h-32" />
            {(view.sells ?? []).some((s) => s.status === "PENDING") && (
              <button onClick={() => cancelSells(view.id, refresh)} className="btn mt-3 h-8 gap-1.5 border-sell/40 px-2.5 text-[12px] text-sell">
                <Ban className="size-3.5" aria-hidden /> Cancelar las ventas programadas
              </button>
            )}
          </div>
        )}
        <div className="mt-5 flex gap-2">
          {paused && view && (
            <button onClick={() => resumeLaunch(view.id, refresh)} className="btn h-9 px-3 text-[13px]">
              <Play className="size-3.5" aria-hidden /> Reanudar
            </button>
          )}
          <Link href={(failed || idle) && draftId ? `/launch/new?draft=${encodeURIComponent(draftId)}&step=5` : "/launches"} className="btn h-9 px-3 text-[13px]">
            {failed || idle ? "Volver al asistente" : "Ver lanzamientos"}
          </Link>
        </div>
      </div>
    </div>
  );
}

/** Tira compacta sobre el Live con el estado del lanzamiento y sus compras; se despliega para ver detalles. */
export function LaunchStrip({ view, refresh, onClose }: { view: LaunchView; refresh: () => void; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const selling = sellsLive(view);
  const active = ACTIVE.includes(view.status) || selling;
  const now = useNow(active);
  const ok = view.buys.filter((b) => b.status === "OK").length;
  const sells = view.sells ?? [];
  const pendingSells = sells.filter((s) => s.status === "PENDING").length;
  return (
    <section aria-label="Lanzamiento en curso" className="isle shrink-0 px-3 py-1.5">
      <div className="flex items-center gap-3 text-[12.5px]">
        {view.status === "DONE" ? <CheckCircle2 className="size-4 shrink-0 text-buy" aria-hidden /> : view.status === "PAUSED" ? <PauseCircle className="size-4 shrink-0 text-warn" aria-hidden /> : view.status === "FAILED" ? <TriangleAlert className="size-4 shrink-0 text-sell" aria-hidden /> : <Rocket className="size-4 shrink-0 animate-pulse text-accent-b" aria-hidden />}
        <span className="shrink-0 font-medium">
          ${view.symbol} · {STATUS[view.status] ?? view.status}
        </span>
        {view.feeShare && <Link href="/rewards" className="shrink-0 text-accent-b underline" title={view.feeShare.state?.error}>{view.feeShare.state?.status === "OK" ? "Reparto fijado" : view.feeShare.state?.status === "FAILED" ? "Reintentar reparto" : view.feeShare.state?.status === "RUNNING" ? "Fijando reparto…" : "Reparto pendiente"}</Link>}
        {view.mode !== "manual" && <span className="num shrink-0 text-muted">compras {ok}/{view.buys.length}</span>}
        <ul className="scroll-thin flex min-w-0 flex-1 gap-1.5 overflow-x-auto" aria-label="Compras">
          {view.buys.map((b) => {
            const st = buyState(b, now);
            return (
              <li key={b.ord} className="chip h-6 shrink-0 gap-1.5 px-2 text-[11px]" title={`${b.label}: ${st.text}`}>
                {st.icon}
                <span className="max-w-[90px] truncate">{b.label}</span>
                <span className={`num ${st.tone}`}>{b.status === "OK" && b.sentAfterMs != null ? `T+${fmtMs(b.sentAfterMs)}` : st.short}</span>
              </li>
            );
          })}
          {sells.map((s) => {
            const st = sellState(s, now);
            return (
              <li key={`sell-${s.walletId}`} className="chip h-6 shrink-0 gap-1.5 border-sell/30 px-2 text-[11px]" title={`${s.role === "dev" ? "Dev · " : ""}${s.label ?? "Wallet"}: ${st.text}`}>
                {st.icon}
                {s.role === "dev" && <span className="font-semibold text-[var(--c-purple)]">dev</span>}
                <span className="max-w-[90px] truncate">{s.label ?? "—"}</span>
                <span className={`num ${st.tone}`}>{st.short}</span>
              </li>
            );
          })}
        </ul>
        {pendingSells > 0 && (
          <button onClick={() => cancelSells(view.id, refresh)} className="btn h-7 shrink-0 gap-1.5 border-sell/40 px-2.5 text-[12px] text-sell" title="Las ventas que aún no han salido dejan de ejecutarse">
            <Ban className="size-3.5" aria-hidden /> Cancelar {pendingSells === 1 ? "la venta" : `${pendingSells} ventas`}
          </button>
        )}
        {view.status === "PAUSED" && (
          <button onClick={() => resumeLaunch(view.id, refresh)} className="btn h-7 shrink-0 px-2.5 text-[12px]">
            <Play className="size-3.5" aria-hidden /> Reanudar
          </button>
        )}
        {view.mode !== "manual" && (
          <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="btn btn-ghost h-7 shrink-0 px-2 text-[12px]">
            {open ? "Ocultar" : "Detalles"}
          </button>
        )}
        {!active && (
          <button onClick={onClose} aria-label="Cerrar el aviso del lanzamiento" className="btn-ghost grid size-7 shrink-0 place-items-center rounded">
            <X className="size-3.5" />
          </button>
        )}
      </div>
      {open && (
        <div className="mt-1 border-t border-line pt-1">
          <LaunchBuys view={view} max="max-h-40" />
          <LaunchSells view={view} max="max-h-32" />
        </div>
      )}
    </section>
  );
}
