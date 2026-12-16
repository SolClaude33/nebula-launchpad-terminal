"use client";

import { ShareList } from "./fee-shares";

// Paso 6 · Revisar y lanzar: el token tal cual se verá (imagen incluida) con su estimación, el plan, la línea de
// tiempo de solo lectura, el panel de un solo botón (sin dry-run aparte) y lo que cuesta. Cabe sin scroll de página
// desde 1920 × 1080; a 1280 × 720 el panel con la lista y «Lanzar» queda arriba a la derecha, sin desplazarse.
import { useState } from "react";
import { ExternalLink, ImageOff, Pencil } from "lucide-react";
import { bundleAmounts, buysAfterCreate, delayTimeline, fmtAfter, fmtMc, fmtMs, planAmounts, sellList, sellOf, sellOk, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { useLaunchData } from "./use-launch-data";
import { PlanChart, PlanStack, PlanViewSwitch, type PlanView } from "./plan-chart";
import { LaunchCostBreakdown, LaunchEstimates, LaunchPanel } from "./summary";

const MODE = { quick: "Quick", pro: "Pro", manual: "Manual" } as const;

/** Botón de editar: con texto, o solo el lápiz (`label=""`) con el destino en el título. */
function Edit({ onClick, what, label = "Editar" }: { onClick: () => void; what: string; label?: string }) {
  return (
    <button onClick={onClick} className={`btn btn-ghost h-8 shrink-0 gap-1.5 text-[12px] text-accent ${label ? "px-2.5" : "w-8 px-0"}`} aria-label={`Editar ${what}`} title={label ? undefined : `Editar ${what}`}>
      <Pencil className="size-3" aria-hidden /> {label}
    </button>
  );
}

/** Una cifra del plan, con el importe en primer plano. */
function Stat({ label, value, sub, active = true }: { label: string; value: string; sub?: string; active?: boolean }) {
  return (
    <div className="rounded-[var(--radius-md)] bg-fill px-3.5 py-2.5">
      <p className="flex items-center gap-2 text-[12px] font-semibold text-muted">
        {label}
      </p>
      <p className={`num mt-1 text-[20px] leading-none font-semibold tracking-[-0.02em] ${active ? "" : "text-faint"}`}>{value}</p>
      {sub && <p className="mt-1 line-clamp-3 text-[12px] leading-snug text-muted">{sub}</p>}
    </div>
  );
}

export function StepReview({ goto }: { goto: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const { byId } = useLaunchData();
  const buys = buysAfterCreate(d);
  const bundle = buys ? (d.bundle ?? []) : [];
  const plan = buys ? d.plan : [];
  const bTotal = bundleAmounts(d).reduce((a, l) => a + l, 0n);
  const sTotal = planAmounts(d).reduce((a, l) => a + l, 0n);
  const sells = sellList(d);
  const sellTimes = sells.flatMap((s) => ("afterMs" in s && s.afterMs !== undefined ? [s.afterMs] : [])).sort((a, b) => a - b);
  const sellMcs = sells.flatMap((s) => ("mcUsd" in s && s.mcUsd !== undefined ? [s.mcUsd] : [])).sort((a, b) => a - b);
  const sellSub = [sellTimes.length ? (sellTimes.length === 1 ? `T+${fmtAfter(sellTimes[0])}` : `${sellTimes.length} de T+${fmtAfter(sellTimes[0])} a T+${fmtAfter(sellTimes.at(-1)!)}`) : "", sellMcs.length ? (sellMcs.length === 1 ? `a ${fmtMc(sellMcs[0])}` : `${sellMcs.length} de ${fmtMc(sellMcs[0])} a ${fmtMc(sellMcs.at(-1)!)}`) : ""].filter(Boolean).join(" · ");
  const name = (id: string) => byId.get(id)?.label ?? "N/D";
  // la venta de la dev, si Nicol la programó: se dice junto a su compra para que no pase desapercibida
  const devSell = d.devWalletId ? sellOf(d, d.devWalletId) : null;
  const devSellText = sellOk(devSell) ? ` · vende el ${devSell.pct.toLocaleString("es-ES")} % ${devSell.kind === "time" ? `en T+${fmtAfter(devSell.afterMs)}` : `a ${fmtMc(devSell.mcUsd)}`}` : "";
  const links = [
    ["X", d.links.x],
    ["Telegram", d.links.telegram],
    ["Web", d.links.web],
  ].filter(([, url]) => url) as [string, string][];
  const video = d.image?.type.startsWith("video");

  return (
    // Izquierda: el token (con la estimación) y el plan arriba, y la línea de tiempo, que ocupa el resto y hace scroll
    // propio si hay muchas wallets. Derecha: el panel con la lista de lo que falta y «Lanzar» (nunca dentro de un
    // scroll) y, debajo, el coste.
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,1fr)_380px] min-[106rem]:grid-cols-[minmax(0,1fr)_440px]">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="grid shrink-0 grid-cols-1 gap-2 min-[106rem]:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
          {/* ── El token como se verá */}
          <section aria-labelledby="review-token" className="isle flex min-w-0 flex-col p-[calc(16px+var(--air)/3)]">
            <div className="flex items-start gap-4">
              <div className="relative grid size-[calc(88px+var(--air)*1.5)] shrink-0 place-items-center overflow-hidden rounded-[var(--radius-xl)] bg-surface-2">
                {d.image?.url ? (
                  video ? (
                    <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline aria-label={`Vídeo de ${d.name || "el token"}`} />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={d.image.url} alt={`Imagen de ${d.name || "el token"}`} className="size-full object-cover" />
                  )
                ) : (
                  <span className="flex flex-col items-center gap-1.5 px-2 text-center text-[11px] text-faint">
                    <ImageOff className="size-5" aria-hidden />
                    {d.image ? (d.upload.status === "done" ? "Subida. La vista previa no se guardó en este equipo." : d.image.name) : "Sin imagen"}
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="telemetry">Tu token</p>
                    <h2 id="review-token" className="font-display mt-0.5 truncate text-[24px] leading-[1.1]">
                      {d.name || <span className="text-faint">Sin nombre</span>}
                    </h2>
                    <p className="num mt-0.5 text-[14px] font-medium text-muted">{d.symbol ? `$${d.symbol}` : "Sin símbolo"}</p>
                  </div>
                  <Edit onClick={() => goto(1)} what="los metadatos" />
                </div>
                <p className={`mt-2 line-clamp-2 max-w-[60ch] text-[13px] leading-relaxed ${d.description ? "text-muted" : "text-faint"}`}>{d.description || "Sin descripción."}</p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="chip h-6 text-[11px]">{d.mode === "classic" ? "Classic" : "Mayhem"}</span>
              <span className="chip h-6 text-[11px]">{d.feeMode === "shared" ? "Reparto permanente" : d.feeMode === "creator" ? "Creator Fees" : "Holder Rewards"}</span>
              <span className={`chip h-6 text-[11px] ${d.upload.status === "done" ? "border-buy/30 text-buy" : "border-warn/35 text-warn"}`}>{d.upload.status === "done" ? "Imagen subida" : "Imagen pendiente"}</span>
              {links.map(([label, url]) => (
                <a key={label} href={url} target="_blank" rel="noreferrer noopener" className="chip h-6 gap-1 text-[11px] hover:text-fg" title={url}>
                  {label} <ExternalLink className="size-3" aria-hidden />
                </a>
              ))}
              {links.length === 0 && <span className="text-[11.5px] text-faint">Sin enlaces</span>}
            </div>
            {d.feeMode === "shared" && <ShareList shares={d.feeShares} />}
            {/* lo que resulta para el token: abajo, en el alto que deja libre el plan de al lado */}
            <div className="mt-auto pt-3">
              <LaunchEstimates />
            </div>
          </section>

          {/* ── El plan */}
          <section aria-labelledby="review-plan" className="isle min-w-0 space-y-3 p-[calc(14px+var(--air)/3)]">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 id="review-plan" className="mr-1 text-[15px] font-semibold">
                Plan de compra
              </h2>
              <span className="chip h-6 text-[11px]">Modo {MODE[d.launchMode]}</span>
              <span className="chip h-6 text-[11px]">{buys && d.guardEnabled ? `Launch Guard · ${d.guardSol} SOL en ${d.guardSec} s` : "Sin Launch Guard"}</span>
              <span className="chip h-6 text-[11px]">Slippage {d.slippage} %</span>
              {/* tres lápices (Modo, Wallets, Parámetros): con el texto no caben en la misma línea que el título */}
              <span className="ml-auto flex gap-0.5">
                <Edit onClick={() => goto(2)} what="el modo" label="" />
                <Edit onClick={() => goto(3)} what="las wallets" label="" />
                <Edit onClick={() => goto(4)} what="los parámetros" label="" />
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Stat label="Dev" value={fmtLamports(toLamports(d.devBuy), 3)} sub={d.devWalletId ? `${name(d.devWalletId)} · crea el token${devSellText}` : "Falta elegir la wallet dev"} />
              <Stat label="Bundle" value={bundle.length ? fmtLamports(bTotal, 3) : "0 SOL"} sub={bundle.length ? `${bundle.length} wallet${bundle.length === 1 ? "" : "s"} · mismo bloque que la creación` : "Sin wallets"} active={bundle.length > 0} />
              <Stat label="Snipe" value={plan.length ? fmtLamports(sTotal, 3) : "0 SOL"} sub={plan.length ? `${plan.length} wallet${plan.length === 1 ? "" : "s"}${d.launchMode === "pro" ? ` · última en T+${fmtMs(delayTimeline(d).at(-1) ?? 0)}` : " · una tras otra"}` : d.launchMode === "manual" ? "Manual: solo el dev" : "Sin wallets"} active={plan.length > 0} />
              <Stat label="Ventas programadas" value={String(sells.length)} sub={sells.length ? `${sellSub}${devSellText ? " · incluye la dev" : ""}` : "Ninguna wallet vende sola"} active={sells.length > 0} />
            </div>
          </section>
        </div>

        <PlanArea />
      </div>

      {/* ── Derecha: lanzar y lo que cuesta (sin scroll propio: las burbujas de ayuda del coste no se recortan) */}
      <div className="flex min-w-0 flex-col gap-2">
        <LaunchPanel goto={goto} />
        <LaunchCostBreakdown />
      </div>
    </div>
  );
}

/** Revisar: el plan como línea de tiempo (con el gráfico en lo que sobre debajo) o como gráfico a toda la altura. */
function PlanArea() {
  const [view, setView] = useState<PlanView>("timeline");
  const switcher = <PlanViewSwitch view={view} onChange={setView} />;
  return (
    // h-0 + flex-auto: ocupa el alto que queda en la columna sin alargar la página
    <div className="flex h-0 min-h-[290px] flex-auto flex-col">
      {view === "chart" ? <PlanChart fill switcher={switcher} /> : <PlanStack readOnly switcher={switcher} />}
    </div>
  );
}
