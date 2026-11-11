"use client";

// Paso 5 · Revisar y lanzar: el token tal cual se verá (imagen incluida), el plan en una línea de tiempo de solo
// lectura, lo que cuesta y el panel de un solo botón (sin dry-run aparte).
import { ExternalLink, ImageOff, Pencil } from "lucide-react";
import { bundleAmounts, buysAfterCreate, delayTimeline, fmtAfter, fmtMc, fmtMs, planAmounts, sellList, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { SectionTitle } from "./ui";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";
import { LaunchCostBreakdown, LaunchEstimates, LaunchPanel } from "./summary";

const MODE = { quick: "Quick", pro: "Pro", manual: "Manual" } as const;

function Edit({ onClick, what, label = "Editar" }: { onClick: () => void; what: string; label?: string }) {
  return (
    <button onClick={onClick} className="btn btn-ghost h-8 shrink-0 gap-1.5 px-2.5 text-[12px] text-accent-b" aria-label={`Editar ${what}`}>
      <Pencil className="size-3" aria-hidden /> {label}
    </button>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-[var(--radius-md)] border border-line bg-surface-2/40 px-3.5 py-3">
      <p className="telemetry">{label}</p>
      <p className={`num mt-1 text-[17px] leading-tight font-medium ${tone ?? ""}`}>{value}</p>
      {sub && <p className="mt-0.5 truncate text-[11.5px] text-muted">{sub}</p>}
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
  const name = (id: string) => byId.get(id)?.label ?? "—";
  const links = [
    ["X", d.links.x],
    ["Telegram", d.links.telegram],
    ["Web", d.links.web],
  ].filter(([, url]) => url) as [string, string][];
  const video = d.image?.type.startsWith("video");

  return (
    <div className="rise">
      <SectionTitle index="Paso 5 de 5 · Revisar y lanzar" title="Todo a la vista" body="Así saldrá. Un clic en Lanzar comprueba saldos, metadatos y la creación, y lanza en el mismo paso. Si algo no cuadra no se envía nada y verás qué corregir." />
      <div className="space-y-6">
        {/* ── El token, como se verá, junto al botón de lanzar */}
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
          <section aria-labelledby="review-token" className="panel reticle p-5">
            <div className="flex items-start gap-5">
              <div className="relative grid size-[132px] shrink-0 place-items-center overflow-hidden rounded-[22px] border border-line-strong bg-surface-2">
                {d.image?.url ? (
                  video ? (
                    <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline aria-label={`Vídeo de ${d.name || "el token"}`} />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={d.image.url} alt={`Imagen de ${d.name || "el token"}`} className="size-full object-cover" />
                  )
                ) : (
                  <span className="flex flex-col items-center gap-1.5 px-3 text-center text-[11.5px] text-faint">
                    <ImageOff className="size-6" aria-hidden />
                    {d.image ? (d.upload.status === "done" ? "Subida. La vista previa no se guardó en este equipo." : d.image.name) : "Sin imagen"}
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="telemetry">Tu token</p>
                    <h2 id="review-token" className="font-display mt-1 truncate text-[26px] leading-tight">
                      {d.name || <span className="text-faint">Sin nombre</span>}
                    </h2>
                    <p className="num mt-0.5 text-[14px] text-accent-b">${d.symbol || "—"}</p>
                  </div>
                  <Edit onClick={() => goto(1)} what="los metadatos" />
                </div>
                <p className={`mt-2.5 line-clamp-3 max-w-[60ch] text-[13px] leading-relaxed ${d.description ? "text-muted" : "text-faint"}`}>{d.description || "Sin descripción."}</p>
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="chip h-6 text-[11px]">{d.mode === "classic" ? "Classic" : "Mayhem"}</span>
                  <span className="chip h-6 text-[11px]">{d.feeMode === "creator" ? "Creator Fees" : "Holder Rewards"}</span>
                  <span className={`chip h-6 text-[11px] ${d.upload.status === "done" ? "border-buy/30 text-buy" : "border-warn/35 text-warn"}`}>{d.upload.status === "done" ? "Imagen subida" : "Imagen pendiente"}</span>
                  {links.map(([label, url]) => (
                    <a key={label} href={url} target="_blank" rel="noreferrer noopener" className="chip h-6 gap-1 text-[11px] hover:text-fg" title={url}>
                      {label} <ExternalLink className="size-3" aria-hidden />
                    </a>
                  ))}
                  {links.length === 0 && <span className="text-[11.5px] text-faint">Sin enlaces</span>}
                </div>
              </div>
            </div>
          </section>
          <LaunchPanel goto={goto} />
        </div>

        {/* ── El plan */}
        <section aria-labelledby="review-plan" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="review-plan" className="text-[15px] font-semibold">
              El plan
            </h2>
            <span className="chip h-6 border-accent-a/40 text-[11px] text-accent-a">Modo {MODE[d.launchMode]}</span>
            <span className="chip h-6 text-[11px]">{buys && d.guardEnabled ? `Launch Guard · ${d.guardSol} SOL en ${d.guardSec} s` : "Sin Launch Guard"}</span>
            <span className="chip h-6 text-[11px]">Slippage {d.slippage} %</span>
            <span className="ml-auto flex gap-1">
              <Edit onClick={() => goto(2)} what="el modo" label="Modo" />
              <Edit onClick={() => goto(3)} what="las wallets" label="Wallets" />
              <Edit onClick={() => goto(4)} what="los parámetros" label="Parámetros" />
            </span>
          </div>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Dev" value={fmtLamports(toLamports(d.devBuy), 3)} sub={d.devWalletId ? `${name(d.devWalletId)} · crea el token` : "Falta elegir la wallet dev"} tone="text-accent-a" />
            <Stat label="Bundle" value={bundle.length ? fmtLamports(bTotal, 3) : "—"} sub={bundle.length ? `${bundle.length} wallet${bundle.length === 1 ? "" : "s"} · mismo bloque que la creación` : "Sin wallets"} tone={bundle.length ? "text-accent-b" : "text-faint"} />
            <Stat label="Snipe" value={plan.length ? fmtLamports(sTotal, 3) : "—"} sub={plan.length ? `${plan.length} wallet${plan.length === 1 ? "" : "s"}${d.launchMode === "pro" ? ` · última en T+${fmtMs(delayTimeline(d).at(-1) ?? 0)}` : " · una tras otra"}` : d.launchMode === "manual" ? "Manual: solo el dev" : "Sin wallets"} tone={plan.length ? "text-buy" : "text-faint"} />
            <Stat label="Ventas programadas" value={sells.length ? String(sells.length) : "—"} sub={sells.length ? sellSub : "Ninguna wallet vende sola"} tone={sells.length ? "text-sell" : "text-faint"} />
          </div>
          <LaunchTimeline readOnly />
        </section>

        {/* ── Lo que cuesta y lo que resulta */}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <LaunchCostBreakdown />
          <LaunchEstimates />
        </div>
      </div>
    </div>
  );
}
