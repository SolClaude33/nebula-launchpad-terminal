"use client";

// Paso 1 · Token: lo que antes era el paso Cadena, dentro del mismo paso que los metadatos (Nicol, 2026-12-15).
// Solo Solana y Pump.fun (decisión de Nicol, 2026-11-07), así que la red va como texto en la cabecera de la isla, y
// las dos elecciones del pad —Classic o Mayhem y el destino de las comisiones (irreversible)— van lado a lado. Las
// tarjetas son `.pick`: la elegida lleva una marca azul.
import { Crown, Flame, TrendingUp, TriangleAlert, Users } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { SolanaGlyph } from "@/components/shell/topbar";
import { GroupLabel, PickCard } from "./ui";

/** La pastilla de Pump.fun, dibujada (sin logotipo ajeno). */
function PumpGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={className} aria-hidden>
      <g transform="rotate(-45 10 10)">
        <rect x="2" y="6" width="16" height="8" rx="4" fill="currentColor" />
        <path d="M10 6h4a4 4 0 0 1 0 8h-4Z" fill="var(--surface-1)" fillOpacity="0.55" />
      </g>
    </svg>
  );
}

export function LaunchpadIsle() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <section aria-label="Launchpad" className="isle flex flex-auto flex-col">
      <div className="sec-head justify-between">
        <span>Launchpad</span>
        <span className="flex items-center gap-3 text-[12.5px] font-medium text-muted">
          <span className="flex items-center gap-1.5"><SolanaGlyph className="size-3.5" mono /> Solana</span>
          <span className="flex items-center gap-1.5"><PumpGlyph className="size-4" /> Pump.fun</span>
        </span>
      </div>
      <div className="flex flex-auto flex-col gap-3 px-4 pt-1 pb-3">
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <div>
            <GroupLabel id="pad-mode-label">Modo de Pump.fun</GroupLabel>
            <div role="radiogroup" aria-labelledby="pad-mode-label" className="grid grid-cols-2 gap-2">
              <PickCard large on={d.mode === "classic"} onClick={() => set({ mode: "classic" })} title="Classic" sub="Curva estándar" icon={<TrendingUp className="size-5" strokeWidth={2.3} />} />
              <PickCard large on={d.mode === "mayhem"} onClick={() => set({ mode: "mayhem" })} title="Mayhem" sub="Curva Mayhem" icon={<Flame className="size-5" strokeWidth={2.3} />} />
            </div>
          </div>
          <div>
            <GroupLabel id="pad-fees-label">Destino de las comisiones</GroupLabel>
            <div role="radiogroup" aria-labelledby="pad-fees-label" className="grid grid-cols-2 gap-2">
              <PickCard large on={d.feeMode === "creator"} onClick={() => set({ feeMode: "creator" })} title="Creator Fees" sub="A la wallet dev" icon={<Crown className="size-5" strokeWidth={2.3} />} />
              <PickCard large on={d.feeMode === "holders"} onClick={() => set({ feeMode: "holders" })} title="Holder Rewards" sub="A los holders" icon={<Users className="size-5" strokeWidth={2.3} />} />
            </div>
          </div>
        </div>
        <p className="mt-auto flex items-start gap-2 text-[12.5px] leading-snug text-muted" aria-live="polite">
          <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" aria-hidden />
          {d.feeMode === "creator" ? "Después de lanzar no podrás cambiar el destino de las comisiones." : "Tras el lanzamiento no podrás cambiar el destino ni reclamar estas comisiones."}
        </p>
      </div>
    </section>
  );
}
