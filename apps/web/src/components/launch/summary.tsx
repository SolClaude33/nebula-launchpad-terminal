"use client";

// Raíl izquierdo del asistente (token, CA, pasos, coste por lanzamiento) y panel de lanzamiento de un solo botón:
// al pulsar «Lanzar» el servidor comprueba saldos, metadatos y la simulación y lanza en la misma llamada.
// Sin dry-run aparte: si algo falla, no se envía nada y aquí se ve qué y cómo corregirlo.
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, AlertCircle, CalendarClock, Check, CheckCircle2, CircleDashed, CloudOff, Info, Loader2, PauseCircle, Rocket, Table2, XCircle } from "lucide-react";
import { Address } from "@/components/address";
import { api } from "@/lib/api";
import { bundleAmounts, buysAfterCreate, issues, planAmounts, toLamports, useDraft, HOLDER_BUFFER, DEV_BUFFER, type Issue, sellList } from "@/lib/draft";
import { useLaunchRun, type LaunchView } from "@/lib/launch-run";
import { fmtLamports, useChain, useBundleTip, useJitoTip } from "@/lib/chain";
import { TokenGlyph } from "@/components/live/token-header";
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
  const extra = 5_000n * BigInt(2 + n) + (HOLDER_BUFFER - 500_000n) * BigInt(n) + (DEV_BUFFER - 10_000_000n) + tips;
  return { devBuy, buys, extra, tips, total: devBuy + buys + extra, bundleCount: bAmounts.length, snipeCount: sAmounts.length, amounts: [...bAmounts, ...sAmounts] };
}

type D = ReturnType<typeof useDraft.getState>["draft"];
const STEP_META: { n: number; title: string; sub: (d: D, devLabel?: string) => string }[] = [
  { n: 1, title: "Metadatos", sub: (d) => (d.name && d.symbol ? `$${d.symbol} · ${d.mode === "mayhem" ? "Mayhem" : "Classic"}` : "Nombre, símbolo e imagen") },
  { n: 2, title: "Modo", sub: (d) => (d.launchMode === "quick" ? "Quick" : d.launchMode === "pro" ? "Pro · esperas por wallet" : "Manual · solo crear") + (d.guardEnabled && d.launchMode !== "manual" ? " · Guard" : "") },
  { n: 3, title: "Wallets", sub: (_d, devLabel) => devLabel ?? "Sin wallet dev" },
  { n: 4, title: "Parámetros", sub: (d) => `Dev buy ${d.devBuy || "—"} SOL${d.launchMode === "manual" ? "" : ` · ${d.amountMode === "fixed" ? `${d.fixedAmount} por wallet` : d.amountMode === "range" ? `${d.rangeMin}–${d.rangeMax}` : "por wallet"}`}` },
  { n: 5, title: "Revisar y lanzar", sub: () => "Un clic: comprueba y lanza" },
];

/** Raíl izquierdo: el token, su CA, los pasos y lo que cuesta cada lanzamiento. */
export function LaunchRail({ step, goto, list }: { step: number; goto: (s: number, field?: string) => void; list: Issue[] }) {
  const d = useDraft((s) => s.draft);
  const view = useLaunchRun((s) => s.view);
  const { byId } = useLaunchData();
  const c = useLaunchCosts();
  const [vanity, setVanity] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ bound: string | null }>(`/launches/${d.draftId}/vanity`).then((v) => alive && setVanity(v.bound), () => {});
    return () => {
      alive = false;
    };
  }, [d.draftId, step]);
  const ca = view?.mint ?? vanity;
  const dev = byId.get(d.devWalletId);
  const devSub = dev ? `${dev.label}${buysAfterCreate(d) ? ` · ${c.bundleCount} bundle · ${c.snipeCount} snipe` : " · Manual"}` : undefined;
  const pending = (n: number) => list.filter((i) => i.step === n).length;

  return (
    <aside aria-label="Lanzamiento" className="sticky top-[64px] flex h-[calc(100dvh-80px)] flex-col border-r border-line">
      <div className="p-4">
        <div className="flex items-center gap-3">
          {d.image?.url && !d.image.type.startsWith("video") ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={d.image.url} alt="" className="size-12 shrink-0 rounded-[14px] border border-line-strong object-cover" />
          ) : (
            <TokenGlyph symbol={d.symbol || "?"} size={48} />
          )}
          <div className="min-w-0">
            <p className={`truncate text-[15px] font-semibold ${d.name ? "" : "text-muted"}`}>{d.name || "Sin nombre"}</p>
            <p className="num truncate text-[12px] text-muted">{d.symbol ? `$${d.symbol}` : "$—"} · Pump.fun</p>
          </div>
        </div>
        <div className="mt-3 rounded-[var(--radius-sm)] border border-line bg-surface-1 px-3 py-2">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="telemetry text-[9.5px]">CA</span>
            {ca ? <Address value={ca} kind="token" head={6} tail={6} className="text-[12px]" /> : <span className="text-faint">se reserva al lanzar</span>}
          </div>
          <p className="mt-0.5 text-[11px] text-faint">{vanity ? "Mint personalizado reservado para ti" : ca ? "Reservado para este borrador" : "O elige uno personalizado en Metadatos"}</p>
        </div>
        <div className="mt-3">
          <SaveChip />
        </div>
      </div>

      <nav aria-label="Pasos del lanzamiento" className="px-2">
        <ol className="relative space-y-1">
          {/* línea de recorrido detrás de las insignias */}
          <span aria-hidden className="absolute top-6 bottom-6 left-[25px] w-px bg-line-strong" />
          {STEP_META.map((m) => {
            const current = m.n === step;
            const p = m.n < STEP_META.length ? pending(m.n) : 0;
            const done = m.n < step && p === 0;
            return (
              <li key={m.n}>
                <button
                  onClick={() => goto(m.n)}
                  aria-current={current ? "step" : undefined}
                  className={`relative flex w-full items-center gap-3 rounded-[var(--radius-md)] px-3 py-2.5 text-left transition-colors ${current ? "bg-surface-2 text-fg shadow-[0_0_0_1px_var(--border-strong)_inset]" : "text-muted hover:bg-surface-1 hover:text-fg"}`}
                >
                  <span
                    className={`num grid size-7 shrink-0 place-items-center rounded-full border text-[12px] ${
                      current ? "border-transparent bg-gradient-to-br from-accent-a to-accent-b text-white shadow-[0_0_0_4px_var(--glow)]" : done ? "border-buy/40 bg-[color-mix(in_oklab,var(--buy)_16%,var(--surface-1))] text-buy" : "border-line-strong bg-surface-1"
                    }`}
                  >
                    {done ? <Check className="size-3.5" aria-hidden /> : m.n}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13.5px] font-medium">{m.title}</span>
                    <span className="block truncate text-[11.5px] text-faint">{m.sub(d, devSub)}</span>
                  </span>
                  {p > 0 && m.n !== step && (
                    <span className="chip num h-5 border-warn/30 px-1.5 text-[10.5px] text-warn" aria-label={`${p} pendientes`}>
                      {p}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="mt-auto border-t border-line p-4">
        <p className="telemetry mb-2 text-[9.5px]">Por lanzamiento</p>
        <dl className="space-y-1.5 text-[12.5px]">
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Dev buy</dt>
            <dd className="num">{c.devBuy > 0n ? fmtLamports(c.devBuy, 3) : "Ninguno"}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Compras {buysAfterCreate(d) ? `(${c.bundleCount + c.snipeCount})` : ""}</dt>
            <dd className="num">{fmtLamports(c.buys, 3)}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="flex items-center gap-1 text-muted">
              Fees, propinas y rent <Tip text="Estimado: 5.000 lamports por firma, cuentas de token de cada comprador, rent de la creación (mint y curva) y las propinas de Jito si están activas. La priority fee sale de Ajustes." />
            </dt>
            <dd className="num">≈ {fmtLamports(c.extra, 4)}</dd>
          </div>
          <div className="!mt-2 flex justify-between gap-2 border-t border-line pt-2">
            <dt className="font-medium">Total</dt>
            <dd className="num text-[15px] font-medium">≈ {fmtLamports(c.total, 3)}</dd>
          </div>
        </dl>
      </div>
    </aside>
  );
}

/**
 * Coste desglosado antes del clic único (sin dry-run aparte, esto es lo que se ve antes de mover dinero):
 * propina del bundle y de cada snipe por separado y la priority fee de Ajustes por transacción.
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
  const txs = 1 + c.bundleCount + c.snipeCount + sellCount;
  const prio = prioSol === null ? null : BigInt(Math.round(prioSol * 1e9)) * BigInt(txs);
  const rows: [string, bigint | null, string][] = [
    ["Dev buy", c.devBuy, "Va en la misma transacción que la creación."],
    ...(buysAfterCreate(d) ? ([[`Compras (${c.bundleCount} bundle · ${c.snipeCount} snipe)`, c.buys, "Suma de lo que compra cada wallet, en orden."]] as [string, bigint, string][]) : []),
    ...(jitoTip > 0n && c.bundleCount > 0 ? ([["Propina del bundle", bundleTip, "Una sola, en la última compra del bundle. Se cambia en Ajustes › Jito. Solo se paga si el bundle aterriza."]] as [string, bigint, string][]) : []),
    ...(jitoTip > 0n && c.snipeCount > 0 ? ([[`Propinas de snipe (${c.snipeCount} × ${fmtLamports(jitoTip, 6)})`, jitoTip * BigInt(c.snipeCount), "Cada compra del snipe lleva la propina general de Jito."]] as [string, bigint, string][]) : []),
    ...(jitoTip > 0n && c.bundleCount === 0 ? ([["Propina de la creación", jitoTip, "La creación sale con la propina general si cabe en la transacción."]] as [string, bigint, string][]) : []),
    ...(jitoTip > 0n && sellCount > 0 ? ([[`Propinas de las ventas (${sellCount} × ${fmtLamports(jitoTip, 6)})`, jitoTip * BigInt(sellCount), "Cada venta programada lleva la propina general de Jito, solo si esa venta entra."]] as [string, bigint, string][]) : []),
    [`Priority fee (${txs} tx)`, prio, sellCount ? "La de Ajustes, por cada transacción (creación, compras y ventas programadas)." : "La de Ajustes, por cada transacción."],
    ["Firmas y rent (estimado)", c.extra - c.tips, "5.000 lamports por firma, cuentas de token de cada comprador y rent de la creación (mint y curva). El rent de las cuentas de token se recupera al cerrarlas."],
  ];
  const total = rows.reduce((a, [, v]) => a + (v ?? 0n), 0n);
  return (
    <div className="panel p-4">
      <p className="telemetry mb-2.5">Coste de este lanzamiento</p>
      <dl className="space-y-1.5 text-[12.5px]">
        {rows.map(([k, v, t]) => (
          <div key={k} className="flex items-center justify-between gap-2">
            <dt className="flex items-center gap-1 text-muted">
              {k} <Tip text={t} />
            </dt>
            <dd className="num">{v === null ? "—" : fmtLamports(v, v < 10_000_000n ? 6 : 3)}</dd>
          </div>
        ))}
        <div className="!mt-2.5 flex items-center justify-between border-t border-line pt-2.5">
          <dt className="font-medium">Total aproximado</dt>
          <dd className="num text-[16px] font-medium">≈ {fmtLamports(total, 4)}</dd>
        </div>
      </dl>
    </div>
  );
}

/** Estimaciones del adaptador para la revisión: market cap, supply del dev y de los holders, graduación. */
export function LaunchEstimates() {
  const c = useLaunchCosts();
  const q = useQuote(c.devBuy, c.amounts);
  const supply = q ? BigInt(q.supply) : 0n;
  const devTokens = q ? BigInt(q.devTokens) : 0n;
  const holderTokens = q ? q.buyTokens.reduce((a, t) => a + BigInt(t), 0n) : 0n;
  const rows: [string, string, string][] = [
    ["Market cap tras las compras", q ? fmtLamports(BigInt(q.marketCapLamports), 2) : "—", "Reservas de la curva tras el dev buy y las compras del plan, calculadas por el adaptador de Pump.fun."],
    ["Supply del dev", q ? `${pct(devTokens, supply).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %` : "—", "Tokens del dev buy ÷ supply total, con las fees del programa."],
    ["Supply de tus wallets", q ? `${pct(holderTokens, supply).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %` : "—", "Suma de las compras del bundle y del snipe, en orden, sobre la misma curva."],
    ["Fee del pad", q ? `${(q.padFeeBps / 100).toLocaleString("es-ES")} %` : "—", "Incluida en cada compra."],
  ];
  return (
    <div className="panel p-4">
      <p className="telemetry mb-2.5">Estimación</p>
      <dl className="space-y-1.5 text-[12.5px]">
        {rows.map(([k, v, t]) => (
          <div key={k} className="flex items-center justify-between gap-2">
            <dt className="flex items-center gap-1 text-muted">
              {k} <Tip text={t} align="right" />
            </dt>
            <dd className="num">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3">
        <div className="flex justify-between text-[11.5px] text-muted">
          <span>Hacia la graduación</span>
          <span className="num">{q ? `${q.graduationPct.toLocaleString("es-ES", { maximumFractionDigits: 1 })} %` : "—"}</span>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full rounded-full bg-gradient-to-r from-accent-a to-accent-b transition-[width] duration-300" style={{ width: `${q?.graduationPct ?? 0}%` }} />
        </div>
      </div>
    </div>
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

/** Lanzar (un clic) y abrir el Live del mint. El gráfico se precarga al pulsar para que aparezca sin espera. */
export function useLaunchAction() {
  const d = useDraft((s) => s.draft);
  const launch = useLaunchRun((s) => s.launch);
  const busy = useLaunchRun((s) => s.busy);
  const view = useLaunchRun((s) => s.view);
  const chainOff = useChain((s) => s.status?.mode === "off");
  const blockers = useLaunchBlockers();
  const router = useRouter();
  const launched = !!view && view.status !== "PREPARED" && view.status !== "FAILED";
  const canLaunch = blockers.length === 0 && !launched && !chainOff && busy === null;
  const run = async () => {
    if (!canLaunch) return;
    void import("@/components/live/price-chart");
    const v = await launch(d);
    if (v && v.mint && v.status !== "FAILED" && v.status !== "PREPARED") router.push(`/t/${v.mint}?launch=${encodeURIComponent(v.id)}`);
  };
  return { run, canLaunch, busy: busy === "launch", launched, chainOff, blockers };
}

/** Panel de lanzamiento del paso 3: lo que falta, lo que falló al comprobar, programar y el estado del lanzamiento. */
export function LaunchPanel({ goto }: { goto: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const view = useLaunchRun((s) => s.view);
  const error = useLaunchRun((s) => s.error);
  const busy = useLaunchRun((s) => s.busy);
  const createAlt = useLaunchRun((s) => s.createAlt);
  const { run, canLaunch, busy: launching, launched, chainOff, blockers } = useLaunchAction();
  const resume = async () => {
    if (!view) return;
    await api(`/launches/${view.id}/resume`, { method: "POST", body: {} });
    await useLaunchRun.getState().load(view.id);
  };
  // Comprobaciones del servidor que no pasaron en el último intento (no se envió nada)
  const failed = view && !launched && view.preflight && !view.preflight.ok ? view.preflight.checks.filter((c) => !c.ok) : [];

  if (launched) return <div className="panel p-4">{<LaunchResult />}</div>;
  return (
    <div className="panel reticle p-4" aria-live="polite">
      <p className="telemetry mb-2.5">{blockers.length ? `Falta para lanzar · ${blockers.length}` : "Listo para lanzar"}</p>
      {blockers.length === 0 ? (
        <p className="flex items-center gap-2 text-[12.5px] text-buy">
          <CheckCircle2 className="size-4" aria-hidden /> Todo listo. Al pulsar Lanzar se comprueban saldos y la creación, y se lanza en el mismo paso.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {blockers.map((b) => (
            <li key={b.id} className="flex items-start gap-2 text-[12.5px]">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
              <span className="flex-1 text-muted">{b.message}</span>
              <button onClick={() => goto(b.step, b.field)} className="shrink-0 text-[12px] text-accent-b hover:underline">
                Corregir
              </button>
            </li>
          ))}
        </ul>
      )}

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
                  <button onClick={() => createAlt(d.devWalletId)} disabled={busy !== null} className="btn ml-5 h-7 px-2.5 text-[12px]">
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

      {view?.schedule ? (
        <ScheduledCard />
      ) : (
        <>
          <button onClick={run} disabled={!canLaunch} className="cta cta-fill mt-4 flex h-12 w-full items-center justify-center gap-2 text-[14px] font-semibold">
            {launching ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Rocket className="size-4" aria-hidden />}
            {launching ? "Comprobando y lanzando…" : "Lanzar"}
          </button>
          <p className="mt-2 text-center text-[11.5px] text-faint">{chainOff ? "Sin RPC configurado." : blockers.length ? "Resuelve la lista para habilitar el lanzamiento." : "Crea el token con el dev buy y luego compran tus wallets."}</p>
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
        <Link href={`/t/${view.mint}?launch=${encodeURIComponent(view.id)}`} className="cta cta-fill mt-4 flex h-11 w-full items-center justify-center gap-2 text-[13.5px] font-semibold">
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
    <div className="mt-3 rounded-[var(--radius-md)] border border-line bg-surface-2/50 p-3">
      <label htmlFor="launch-at" className="mb-1.5 block text-[12px] font-medium">
        Lanzar a esta hora (local)
      </label>
      <input id="launch-at" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="field num h-9 text-[12.5px]" aria-invalid={tooSoon} />
      <p className="mt-1.5 text-[11px] text-faint">Se comprueba ahora y otra vez a su hora. Se lanza aunque reinicies la app, si la bóveda está abierta; si está bloqueada, queda en pausa hasta que confirmes. Cancelable hasta 10 s antes.</p>
      <div className="mt-2.5 flex gap-2">
        <button onClick={() => setOpen(false)} className="btn h-8 flex-1 text-[12px]">
          Cancelar
        </button>
        <button onClick={() => schedule(d, at)} disabled={disabled || tooSoon || busy !== null} className="cta cta-fill flex h-8 flex-1 items-center justify-center gap-1.5 text-[12px] font-semibold">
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
        <CalendarClock className="size-4 text-accent-b" aria-hidden />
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
