"use client";

// Costes, estimaciones y el panel de lanzamiento de un solo botón: al pulsar «Lanzar» se abre el Live del token en ese
// mismo clic y el servidor comprueba saldos, metadatos y la simulación y lanza en la misma llamada. Sin dry-run aparte:
// si algo falla, no se envía nada y se ve qué y cómo corregirlo. (La tira del token es ahora `LaunchHeader`.)
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, AlertCircle, CalendarClock, Check, CheckCircle2, CircleDashed, CloudOff, Info, Loader2, PauseCircle, Rocket, Table2, XCircle } from "lucide-react";
import { Address } from "@/components/address";
import { api } from "@/lib/api";
import { bundleAmounts, buysAfterCreate, issues, planAmounts, toLamports, toConfig, useDraft, shareCost, HOLDER_BUFFER, DEV_BUFFER, sellList } from "@/lib/draft";
import { useLaunchRun, type LaunchView } from "@/lib/launch-run";
import { fmtLamports, useChain, useBundleTip, useJitoTip } from "@/lib/chain";
import { useLaunchData } from "./use-launch-data";
import { LaunchBuys, LaunchSells } from "./launch-buys";

/** `align="right"`: la burbuja crece hacia la izquierda (para columnas pegadas al borde derecho). */
export function Tip({ text, align = "left" }: { text: string; align?: "left" | "right" }) {
  const id = useId();
  return (
    <span className="group relative inline-flex">
      <button type="button" aria-describedby={id} aria-label="Ver cómo se calcula" className="grid size-4 place-items-center rounded text-faint hover:text-fg">
        <Info className="size-3" />
      </button>
      <span role="tooltip" id={id} className={`pointer-events-none invisible absolute bottom-full ${align === "right" ? "right-0" : "left-0"} z-50 mb-1.5 w-64 rounded-[var(--radius-sm)] border border-line-strong bg-surface-3 p-2.5 text-[11.5px] leading-relaxed text-fg opacity-0 shadow-[var(--shadow-float)] transition-opacity group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100`}>
        {text}
      </span>
    </span>
  );
}

export function SaveChip() {
  const save = useDraft((s) => s.save);
  const map = {
    unsaved: { icon: <CircleDashed className="size-3" aria-hidden />, text: "Sin guardar", cls: "" },
    saving: { icon: <Loader2 className="size-3 animate-spin" aria-hidden />, text: "Guardando…", cls: "" },
    saved: { icon: <Check className="size-3" aria-hidden />, text: "Guardado", cls: "text-buy border-buy/25" },
    error: { icon: <CloudOff className="size-3" aria-hidden />, text: "Error al guardar", cls: "text-sell border-sell/30" },
  }[save];
  return (
    <span aria-live="polite" className={`chip h-6 ${map.cls}`}>
      {map.icon}
      {map.text}
    </span>
  );
}

type Quote = { devTokens: string; buyTokens: string[]; supply: string; marketCapLamports: string; graduationPct: number; padFeeBps: number };
const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 1_000_000n) / whole) / 10_000 : 0);

/** REQ-LAUNCH-011: estimaciones calculadas por el adaptador (sin constantes de demostración). */
export function useQuote(devBuy: bigint, buys: bigint[]) {
  const [q, setQ] = useState<Quote | null>(null);
  const key = `${devBuy}|${buys.join(",")}`;
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      api<Quote>("/launches/quote", { method: "POST", body: { devBuyLamports: devBuy.toString(), buys: buys.map(String) } })
        .then((r) => alive && setQ(r))
        .catch(() => alive && setQ(null));
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` resume devBuy y buys
  }, [key]);
  return q;
}

/** Coste por lanzamiento: dev buy, compras del bundle y del snipe, y lo extra (fees, propinas, rent estimado). */
export function useLaunchCosts() {
  const d = useDraft((s) => s.draft);
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const devBuy = toLamports(d.devBuy);
  const bAmounts = buysAfterCreate(d) ? bundleAmounts(d) : [];
  const sAmounts = buysAfterCreate(d) ? planAmounts(d) : [];
  const buys = [...bAmounts, ...sAmounts].reduce((a, l) => a + l, 0n);
  const n = bAmounts.length + sAmounts.length;
  const tips = jitoTip > 0n ? (bAmounts.length ? bundleTip : jitoTip) + jitoTip * BigInt(sAmounts.length) : 0n;
  // firmas (5.000 por firma) + cuentas de token de cada comprador + rent de creación estimado + propinas
  const sharing = shareCost(d);
  const extra = sharing.total + 5_000n * BigInt(2 + n) + (HOLDER_BUFFER - 500_000n) * BigInt(n) + (DEV_BUFFER - 10_000_000n) + tips;
  return { devBuy, buys, extra, tips, sharing, total: devBuy + buys + extra, bundleCount: bAmounts.length, snipeCount: sAmounts.length, amounts: [...bAmounts, ...sAmounts] };
}

/**
 * Coste desglosado antes del clic único (sin dry-run aparte, esto es lo que se ve antes de mover dinero), como una
 * barra apilada: un tramo por concepto, con una escala de grises para gastos y verdes para compras, con su leyenda debajo, que es a la vez la tabla de cifras.
 */
export function LaunchCostBreakdown() {
  const d = useDraft((s) => s.draft);
  const c = useLaunchCosts();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const [prioSol, setPrioSol] = useState<number | null>(null);
  useEffect(() => {
    api<{ priorityFeeSol: number }>("/settings").then((s) => setPrioSol(s.priorityFeeSol), () => {});
  }, []);
  // cada venta programada es una transacción más, con su priority fee y su propina
  const sellCount = sellList(d).length;
  const txs = 1 + c.sharing.txs + c.bundleCount + c.snipeCount + sellCount;
  const prio = prioSol === null ? null : BigInt(Math.round(prioSol * 1e9)) * BigInt(txs);
  const sumOf = (l: bigint[]) => l.reduce((a, x) => a + x, 0n);
  const bundleBuys = sumOf(c.amounts.slice(0, c.bundleCount));
  const snipeBuys = sumOf(c.amounts.slice(c.bundleCount));
  const TIP = "var(--text-muted)";
  type Row = { k: string; v: bigint | null; t: string; tone: string };
  const rows: Row[] = [
    { k: "Dev buy", v: c.devBuy, t: "Va en la misma transacción que la creación.", tone: "color-mix(in oklab, var(--buy) 52%, var(--surface-2))" },
    ...(c.bundleCount > 0 ? [{ k: `Compras del bundle (${c.bundleCount})`, v: bundleBuys, t: "Lo que compran las wallets del bundle, en el mismo bloque que la creación.", tone: "color-mix(in oklab, var(--buy) 76%, var(--surface-2))" }] : []),
    ...(c.snipeCount > 0 ? [{ k: `Compras del snipe (${c.snipeCount})`, v: snipeBuys, t: "Suma de lo que compra cada wallet del snipe, en orden.", tone: "var(--buy)" }] : []),
    ...(jitoTip > 0n && c.bundleCount > 0 ? [{ k: "Propina del bundle", v: bundleTip, t: "Una sola, en la última compra del bundle. Se cambia en Ajustes › Jito. Solo se paga si el bundle aterriza.", tone: TIP }] : []),
    ...(jitoTip > 0n && c.snipeCount > 0 ? [{ k: `Propinas de snipe (${c.snipeCount} × ${fmtLamports(jitoTip, 6)})`, v: jitoTip * BigInt(c.snipeCount), t: "Cada compra del snipe lleva la propina general de Jito.", tone: TIP }] : []),
    ...(jitoTip > 0n && c.bundleCount === 0 ? [{ k: "Propina de la creación", v: jitoTip, t: "La creación sale con la propina general si cabe en la transacción.", tone: TIP }] : []),
    ...(jitoTip > 0n && sellCount > 0 ? [{ k: `Propinas de las ventas (${sellCount} × ${fmtLamports(jitoTip, 6)})`, v: jitoTip * BigInt(sellCount), t: "Cada venta programada lleva la propina general de Jito, solo si esa venta entra.", tone: TIP }] : []),
    { k: `Priority fee (${txs} tx)`, v: prio, t: sellCount ? "La de Ajustes, por cada transacción (creación, compras y ventas programadas)." : "La de Ajustes, por cada transacción.", tone: "var(--text)" },
    ...(c.sharing.txs ? [{ k: "Reparto · firmas y rent", v: c.sharing.total, t: "Estimación para la configuración y todas las cuentas de GitHub. Si ya existen, pagarás menos.", tone: "var(--c-gray)" }] : []),
    { k: "Firmas y rent (estimado)", v: c.extra - c.tips - c.sharing.total, t: "5.000 lamports por firma, cuentas de token de cada comprador y rent de la creación (mint y curva). El rent de las cuentas de token se recupera al cerrarlas.", tone: "var(--c-gray)" },
  ];
  const total = rows.reduce((a, r) => a + (r.v ?? 0n), 0n);
  const share = (v: bigint | null) => (v && total > 0n ? (Number(v) / Number(total)) * 100 : 0);
  const pctText = (v: bigint | null) => {
    const p = share(v);
    return p === 0 ? "" : p < 0.1 ? "< 0,1 %" : `${p.toLocaleString("es-ES", { maximumFractionDigits: p < 10 ? 1 : 0 })} %`;
  };
  const compras = c.devBuy + bundleBuys + snipeBuys;
  return (
    <div className="isle overflow-visible p-4">
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="telemetry">Coste de este lanzamiento</p>
          <p className="mt-1 text-[12px] text-muted">
            <span className="num text-fg">{fmtLamports(compras, 3)}</span> en compras · <span className="num text-fg">≈ {fmtLamports(total - compras, 4)}</span> en fees, propinas y rent
          </p>
        </div>
        <p className="font-display num shrink-0 text-[22px] leading-none whitespace-nowrap">≈ {fmtLamports(total, 4)}</p>
      </div>
      {/* la barra: decorativa para lectores de pantalla, que tienen las mismas cifras en la lista de debajo */}
      <div aria-hidden className="costbar mt-3">
        {rows.map((r) => (r.v && r.v > 0n ? <span key={r.k} title={`${r.k}: ${fmtLamports(r.v, r.v < 10_000_000n ? 6 : 3)}`} style={{ flexGrow: Number(r.v), flexBasis: 0, "--tc": r.tone } as React.CSSProperties} /> : null))}
      </div>
      <dl className="mt-3 space-y-1.5 text-[12.5px]">
        {rows.map((r) => (
          <div key={r.k} className="flex items-center gap-2">
            <span aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: r.tone }} />
            <dt className="flex min-w-0 flex-1 items-center gap-1 text-muted">
              <span className="truncate">{r.k}</span> <Tip text={r.t} />
            </dt>
            <dd className="num flex items-baseline gap-2">
              <span className="w-[52px] text-right text-[11.5px] text-faint">{pctText(r.v)}</span>
              <span className="min-w-[92px] text-right">{r.v === null ? "N/D" : fmtLamports(r.v, r.v < 10_000_000n ? 6 : 3)}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * Estimaciones del adaptador para la revisión: market cap, supply del dev y de tus wallets, fee del pad y graduación.
 * Va dentro de la isla del token en Revisar (es lo que resulta para ese token), las cuatro cifras en una fila.
 */
export function LaunchEstimates() {
  const c = useLaunchCosts();
  const q = useQuote(c.devBuy, c.amounts);
  const supply = q ? BigInt(q.supply) : 0n;
  const devTokens = q ? BigInt(q.devTokens) : 0n;
  const holderTokens = q ? q.buyTokens.reduce((a, t) => a + BigInt(t), 0n) : 0n;
  const rows: [string, string, string][] = [
    ["Market cap", q ? fmtLamports(BigInt(q.marketCapLamports), 2) : "N/D", "Tras el dev buy y las compras del plan: reservas de la curva calculadas por el adaptador de Pump.fun."],
    ["Dev", q ? `${pct(devTokens, supply).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %` : "N/D", "Supply del dev: tokens del dev buy ÷ supply total, con las fees del programa."],
    ["Tus wallets", q ? `${pct(holderTokens, supply).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %` : "N/D", "Supply de tus wallets: suma de las compras del bundle y del snipe, en orden, sobre la misma curva."],
    ["Fee del pad", q ? `${(q.padFeeBps / 100).toLocaleString("es-ES")} %` : "N/D", "Incluida en cada compra."],
  ];
  return (
    <section aria-labelledby="review-estimates" className="rounded-[var(--radius-md)] bg-fill px-3.5 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 id="review-estimates" className="text-[13px] font-semibold">
          Estimación
        </h3>
        <p className="flex min-w-0 flex-1 items-center justify-end gap-2 text-[11.5px] text-muted">
          <span className="shrink-0">Hacia la graduación</span>
          <span aria-hidden className="h-1.5 max-w-[120px] flex-1 overflow-hidden rounded-full bg-surface-3">
            <span className="block h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${q?.graduationPct ?? 0}%` }} />
          </span>
          <span className="num shrink-0 text-fg">{q ? `${q.graduationPct.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %` : "N/D"}</span>
        </p>
      </div>
      <dl className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-2 text-[12.5px]">
        {rows.map(([k, v, t], i) => (
          <div key={k} className="shrink-0">
            <dt className="flex items-center gap-1 text-[12px] text-muted">
              <span className="whitespace-nowrap">{k}</span> <Tip text={t} align={i > 1 ? "right" : "left"} />
            </dt>
            <dd className="num mt-0.5 text-[14px] font-medium">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Lista de lo que falta (validación local) para habilitar «Lanzar». */
export function useLaunchBlockers() {
  const d = useDraft((s) => s.draft);
  const { balances, addressOf } = useLaunchData();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const bundleTransport = useChain((s) => s.status?.jito?.bundle);
  return issues(d, { balances, addressOf, tipLamports: jitoTip, bundleTipLamports: bundleTip, bundleTransport });
}

const liveHref = (mint: string, id: string) => `/t/${mint}?launch=${encodeURIComponent(id)}`;

/**
 * Lanzar (un clic) y estar en el Live del token en ese mismo clic, sin esperar al servidor: el mint del borrador se
 * reserva al llegar a «Revisar» (`reserve`), así que al pulsar se abre `/t/<mint>?launch=<id>` y la petición de
 * «comprobar y lanzar» viaja mientras tanto. El Live pinta «Lanzando…» hasta que el token existe; si la comprobación
 * encuentra algo, no se envía nada y esa pantalla lo dice, con un botón que vuelve aquí. La ruta y el gráfico se
 * precargan antes del clic.
 */
export function useLaunchAction({ tab = false }: { /** ventana de relanzar: el Live se abre en una pestaña aparte y esta ventana espera el resultado */ tab?: boolean } = {}) {
  const d = useDraft((s) => s.draft);
  const flush = useDraft((s) => s.flush);
  const launch = useLaunchRun((s) => s.launch);
  const reserve = useLaunchRun((s) => s.reserve);
  const busy = useLaunchRun((s) => s.busy);
  const view = useLaunchRun((s) => s.view);
  const ready = useLaunchRun((s) => s.ready === d.draftId);
  const reserved = useLaunchRun((s) => (s.mint?.draftId === d.draftId ? s.mint.mint : null));
  // este borrador ya tiene un clic en vuelo (o aceptado): ni doble clic ni «atrás y otra vez». Si aquel lanzamiento
  // acabó fallando en la cadena (FAILED), se puede volver a intentar.
  const inFlight = useLaunchRun((s) => s.pending?.id === d.draftId && (s.pending.phase === "checking" || (s.pending.phase === "sent" && s.view?.status !== "FAILED")));
  const chainOff = useChain((s) => s.status?.mode === "off");
  const blockers = useLaunchBlockers();
  const router = useRouter();
  const launched = !!view && view.status !== "PREPARED" && view.status !== "FAILED";
  const canLaunch = blockers.length === 0 && ready && !launched && !inFlight && !chainOff && busy === null;

  // Con todo listo: mint reservado, ruta del Live y gráfico precargados (el clic ya no espera a nada)
  const armed = blockers.length === 0 && ready && !launched && !chainOff;
  // se pide cada vez que se llega aquí con todo listo: el mint pudo cambiar en Token (vanity) desde la última vez
  useEffect(() => {
    if (armed) void reserve(d.draftId);
  }, [armed, reserve, d.draftId]);
  useEffect(() => {
    if (tab || !armed || !reserved) return;
    router.prefetch(liveHref(reserved, d.draftId));
    void import("@/components/live/price-chart");
  }, [tab, armed, reserved, router, d.draftId]);

  const run = () => {
    const st = useLaunchRun.getState();
    // el estado del almacén, no el del último render: dos clics seguidos solo cuentan una vez
    if (!canLaunch || st.busy !== null) return;
    const go = (mint: string) => {
      let live: Window | null = null;
      void launch(toConfig(d), mint).then((v) => {
        // el servidor manda: si el mint cambió entre la reserva y el clic (p. ej. un vanity recién ligado), se corrige
        if (!v || v.mint === mint) return;
        if (live) live.location.replace(liveHref(v.mint, v.id));
        else router.replace(liveHref(v.mint, v.id));
      });
      // la ficha `pending` ya existe: la pestaña nueva la pide por `launch-share`. Si el navegador la bloquea, aquí mismo
      if (tab) live = window.open(liveHref(mint, d.draftId), "_blank");
      if (!live) router.push(liveHref(mint, d.draftId));
      // el borrador queda guardado tal cual se lanzó (si hay que volver a Revisar, está intacto)
      void flush();
    };
    if (reserved) return go(reserved);
    // sin reserva todavía (clic inmediato al llegar): se pide y se sigue; el botón queda ocupado mientras
    useLaunchRun.setState({ busy: "launch" });
    void reserve(d.draftId).then((m) => {
      useLaunchRun.setState({ busy: null });
      if (m) go(m);
    });
  };
  return { run, canLaunch, busy: busy === "launch" || inFlight, launched, chainOff, blockers };
}

/** Panel de lanzamiento del último paso: lo que falta, lo que falló al comprobar, programar y el estado del lanzamiento. */
/** Los cuatro pasos que se comprueban antes de lanzar (la numeración de `Issue.step`). */
const PREFLIGHT = ["Token y comisiones", "Modo", "Wallets", "Parámetros"];

/** Por qué no salió el último intento: comprobaciones que no pasaron (no se envió nada), error de la petición o fallo en cadena. */
export function LaunchFailure() {
  const devWalletId = useDraft((s) => s.draft.devWalletId);
  const view = useLaunchRun((s) => s.view);
  const error = useLaunchRun((s) => s.error);
  const busy = useLaunchRun((s) => s.busy);
  const createAlt = useLaunchRun((s) => s.createAlt);
  const launched = !!view && view.status !== "PREPARED" && view.status !== "FAILED";
  const failed = view && !launched && view.preflight && !view.preflight.ok ? view.preflight.checks.filter((c) => !c.ok) : [];
  return (
    <>
      {failed.length > 0 && (
        <div className="mt-3 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3">
          <p className="text-[12.5px] font-medium text-sell">No se lanzó: la comprobación encontró esto (no se envió nada).</p>
          <ul className="mt-1.5 space-y-1.5 text-[12px]">
            {failed.map((c, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <XCircle className="size-3.5 text-sell" aria-hidden />
                <span className="font-medium">{c.label}</span>
                {c.reason && <span className="basis-full pl-5 text-muted">{c.reason}</span>}
                {c.action === "create-alt" && (
                  <button onClick={() => createAlt(devWalletId)} disabled={busy !== null} className="btn ml-5 h-7 px-2.5 text-[12px]">
                    {busy === "alt" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Table2 className="size-3.5" aria-hidden />}
                    Crear la tabla ahora
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="mt-3 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-2.5 text-[12.5px] text-sell">{error}</p>}
      {view?.status === "FAILED" && view.error && failed.length === 0 && <p className="mt-3 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-2.5 text-[12.5px] text-sell">El último intento falló: {view.error} Corrige si hace falta y vuelve a pulsar Lanzar.</p>}
    </>
  );
}

export function LaunchPanel({ goto }: { goto: (step: number, field?: string) => void }) {
  const view = useLaunchRun((s) => s.view);
  const { run, canLaunch, busy: launching, launched, chainOff, blockers } = useLaunchAction();
  const costs = useLaunchCosts();
  const resume = async () => {
    if (!view) return;
    await api(`/launches/${view.id}/resume`, { method: "POST", body: {} });
    await useLaunchRun.getState().load(view.id);
  };
  if (launched) return <div className="isle p-4">{<LaunchResult />}</div>;
  return (
    <div className="isle p-4" aria-live="polite">
      {/* Prevuelo: los cuatro pasos, cada uno con su marca; lo que falta, con su «Corregir» */}
      <p className="telemetry mb-2.5">{blockers.length ? `Falta para lanzar · ${blockers.length}` : "Listo para lanzar"}</p>
      <ul className="space-y-1.5">
        {PREFLIGHT.map((name, i) => {
          const mine = blockers.filter((b) => b.step === i + 1);
          return (
            <li key={name} className="text-[12.5px]">
              <p className="flex items-center gap-2">
                {mine.length ? <AlertCircle className="size-4 shrink-0 text-warn" aria-hidden /> : <CheckCircle2 className="size-4 shrink-0 text-buy" aria-hidden />}
                <span className={mine.length ? "font-medium" : "text-muted"}>{name}</span>
              </p>
              {mine.map((b) => (
                <p key={b.id} className="mt-0.5 flex items-start gap-2 pl-6 text-[12px] text-muted">
                  <span className="flex-1">{b.message}</span>
                  <button onClick={() => goto(b.step, b.field)} className="shrink-0 text-accent hover:underline">
                    Corregir
                  </button>
                </p>
              ))}
            </li>
          );
        })}
      </ul>

      <LaunchFailure />

      {view?.schedule ? (
        <ScheduledCard />
      ) : (
        <>
          <p className="mt-4 flex items-end justify-between gap-3 pt-1">
            <span className="telemetry pb-0.5">Coste total</span>
            <span className="font-display num text-[25px] leading-none">≈ {fmtLamports(costs.total, 3)}</span>
          </p>
          {/* con todo listo, la corona gira en el borde del botón: es el momento de la app */}
          <button onClick={run} disabled={!canLaunch} className={`cta mt-3 flex h-12 w-full items-center justify-center gap-2 text-[15px] font-semibold ${canLaunch && !launching ? "corona" : ""}`}>
            {launching ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Rocket className="size-4" aria-hidden />}
            {launching ? "Comprobando y lanzando…" : "Lanzar"}
          </button>
          <p className="mt-2 text-center text-[11.5px] text-faint">{chainOff ? "Sin RPC configurado." : blockers.length ? "Resuelve la lista para habilitar el lanzamiento." : "Se comprueba el plan antes de enviar cualquier transacción."}</p>
          <ScheduleForm disabled={blockers.length > 0 || chainOff} />
        </>
      )}
      {view?.status === "PAUSED" && (
        <button onClick={resume} className="btn mt-3 h-9 w-full">
          <PauseCircle className="size-4" aria-hidden /> Reanudar el lanzamiento
        </button>
      )}
    </div>
  );
}

export function LaunchResult() {
  const view = useLaunchRun((s) => s.view)! as LaunchView;
  const steps = view.status === "PAUSED" ? "En pausa" : view.status === "DONE" ? "Lanzado" : view.status === "CREATING" ? "Creando el token…" : view.status === "BUYING" ? "Compras de holders…" : "Confirmación pendiente…";
  return (
    <div aria-live="polite">
      <p className="telemetry mb-2">Lanzamiento</p>
      <p className={`flex items-center gap-2 text-[14px] font-semibold ${view.status === "DONE" ? "text-buy" : view.status === "PAUSED" ? "text-warn" : ""}`}>
        {view.status === "DONE" ? <CheckCircle2 className="size-4" aria-hidden /> : view.status === "PAUSED" ? <PauseCircle className="size-4" aria-hidden /> : <Loader2 className="size-4 animate-spin" aria-hidden />}
        {steps}
      </p>
      <dl className="mt-3 space-y-1.5 text-[12px]">
        <div className="flex justify-between gap-2">
          <dt className="text-muted">Mint</dt>
          <dd>
            <Address value={view.mint} kind="token" head={6} tail={6} />
          </dd>
        </div>
        {view.createSignature && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Creación + dev buy</dt>
            <dd>
              <Address value={view.createSignature} kind="tx" head={6} tail={4} />
            </dd>
          </div>
        )}
      </dl>
      {view.mode !== "manual" && <LaunchBuys view={view} />}
      <LaunchSells view={view} />
      {["CREATED", "BUYING", "DONE", "PAUSED"].includes(view.status) && view.createSignature && (
        <Link href={`/t/${view.mint}?launch=${encodeURIComponent(view.id)}`} className="cta mt-4 flex h-11 w-full items-center justify-center gap-2 text-[13.5px] font-semibold">
          <Activity className="size-4" aria-hidden /> Abrir en Live
        </Link>
      )}
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const toLocalInput = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** REQ-LAUNCH-015: programar. Se comprueba al programar y otra vez a su hora. */
function ScheduleForm({ disabled }: { disabled: boolean }) {
  const d = useDraft((s) => s.draft);
  const busy = useLaunchRun((s) => s.busy);
  const schedule = useLaunchRun((s) => s.schedule);
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState(() => toLocalInput(Date.now() + 5 * 60_000));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const at = new Date(when).getTime();
  const tooSoon = !Number.isFinite(at) || at < now + 20_000;
  if (!open)
    return (
      <button onClick={() => setOpen(true)} disabled={disabled} className="btn mt-2 h-9 w-full text-[12.5px]">
        <CalendarClock className="size-3.5" aria-hidden /> Programar para más tarde
      </button>
    );
  return (
    <div className="mt-3 rounded-[var(--radius-md)] bg-fill p-3">
      <label htmlFor="launch-at" className="mb-1.5 block text-[12px] font-medium">
        Lanzar a esta hora (local)
      </label>
      <input id="launch-at" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="field num h-9 text-[12.5px]" aria-invalid={tooSoon} />
      <p className="mt-1.5 text-[11px] text-faint">Se comprueba ahora y otra vez a su hora. Se lanza aunque se reinicie el servidor. Cancelable hasta 10 s antes.</p>
      <div className="mt-2.5 flex gap-2">
        <button onClick={() => setOpen(false)} className="btn h-8 flex-1 text-[12px]">
          Cancelar
        </button>
        <button onClick={() => schedule(toConfig(d), at)} disabled={disabled || tooSoon || busy !== null} className="cta flex h-8 flex-1 items-center justify-center gap-1.5 text-[12px] font-semibold">
          {busy === "schedule" && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Programar
        </button>
      </div>
    </div>
  );
}

function ScheduledCard() {
  const view = useLaunchRun((s) => s.view)!;
  const busy = useLaunchRun((s) => s.busy);
  const cancel = useLaunchRun((s) => s.cancelSchedule);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = view.schedule!;
  const left = Math.max(0, Math.round((s.at - now) / 1000));
  const canCancel = s.state !== "WAITING" || now < s.cancellableUntil;
  return (
    <div aria-live="polite" className={`mt-4 rounded-[var(--radius-md)] border p-3 ${s.state === "FAILED" ? "border-sell/30 bg-[var(--sell-soft)]" : s.state === "PAUSED" ? "border-warn/30 bg-[var(--warn-soft)]" : "border-accent-b/30 bg-surface-2/60"}`}>
      <p className="flex items-center gap-2 text-[13px] font-semibold">
        <CalendarClock className="size-4 text-accent" aria-hidden />
        {s.state === "WAITING" ? "Programado" : s.state === "PAUSED" ? "Programado · en pausa" : "No se lanzó a su hora"}
      </p>
      <p className="num mt-1 text-[12px] text-muted">{new Date(s.at).toLocaleString("es-ES", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" })}</p>
      {s.state === "WAITING" && (
        <p className="num mt-2 text-[22px] leading-none">
          {pad(Math.floor(left / 3600))}:{pad(Math.floor((left % 3600) / 60))}:{pad(left % 60)}
        </p>
      )}
      {s.state === "PAUSED" && <p className="mt-2 text-[12px] text-warn">{s.error ?? "En pausa."} Confírmalo desde el aviso de tareas en pausa o desde Lanzamientos: se lanzará al momento.</p>}
      {s.state === "FAILED" && s.error && <p className="mt-2 text-[12px] text-sell">{s.error}</p>}
      <button onClick={() => cancel(view.id)} disabled={!canCancel || busy !== null} className="btn mt-3 h-8 w-full text-[12px]">
        {busy === "schedule" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <XCircle className="size-3.5" aria-hidden />}
        {canCancel ? (s.state === "WAITING" ? "Cancelar la programación" : "Quitar la programación") : "Ya no se puede cancelar"}
      </button>
    </div>
  );
}
