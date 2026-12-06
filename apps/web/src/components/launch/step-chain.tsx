"use client";

// Paso 1 · Cadena, en dos columnas para que quepa sin scroll: a la izquierda la blockchain y el launchpad (solo
// Solana y Pump.fun, decisión de Nicol, 2026-11-07) y las opciones del pad —Classic o Mayhem y el destino de las
// comisiones con su confirmación (irreversible)—; a la derecha, la dirección del token (mint personalizado) y el
// atajo para clonar los metadatos de otro token. Las tarjetas son `.pick`: la elegida se tiñe y marca sus esquinas.
import { Copy, Crown, Flame, TrendingUp, TriangleAlert, Users } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { SolanaGlyph } from "@/components/shell/topbar";
import { GroupLabel, PickCard } from "./ui";
import { VanityMint } from "./vanity-mint";

/** La pastilla de Pump.fun, dibujada (sin logotipo ajeno). */
function PumpGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={className} aria-hidden>
      <g transform="rotate(-45 10 10)">
        <rect x="2" y="6" width="16" height="8" rx="4" fill="#fff" />
        <path d="M10 6h4a4 4 0 0 1 0 8h-4Z" fill="#0b3d24" fillOpacity="0.55" />
      </g>
    </svg>
  );
}

export function StepChain({ goto }: { goto: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <section aria-label="Cadena y launchpad" className="border-line lg:border-r">
          <p className="sec-head px-6">Cadena y launchpad</p>
          <div className="space-y-4 px-6 py-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <GroupLabel id="chain-label">Blockchain</GroupLabel>
                <div role="radiogroup" aria-labelledby="chain-label">
                  <PickCard on title="Solana" icon={<SolanaGlyph className="size-5" mono />} sub="La cadena de Pump.fun" tone="#9945ff" className="w-full" />
                </div>
              </div>
              <div>
                <GroupLabel id="pad-label">Launchpad</GroupLabel>
                <div role="radiogroup" aria-labelledby="pad-label">
                  <PickCard on title="Pump.fun" icon={<PumpGlyph className="size-6" />} sub="Curva en SOL, gradúa a PumpSwap" tone="var(--c-green)" className="w-full" />
                </div>
              </div>
            </div>

            <div>
              <GroupLabel id="pad-mode-label">Modo del pad</GroupLabel>
              <div role="radiogroup" aria-labelledby="pad-mode-label" className="grid grid-cols-2 gap-3">
                <PickCard on={d.mode === "classic"} onClick={() => set({ mode: "classic" })} title="Classic" sub="La curva estándar" icon={<TrendingUp className="size-5" strokeWidth={2.3} />} tone="var(--c-blue)" />
                <PickCard on={d.mode === "mayhem"} onClick={() => set({ mode: "mayhem" })} title="Mayhem" sub="La variante agresiva del pad" icon={<Flame className="size-5" strokeWidth={2.3} />} tone="var(--c-orange)" />
              </div>
            </div>

            <div>
              <GroupLabel id="pad-fees-label">Comisiones</GroupLabel>
              <div role="radiogroup" aria-labelledby="pad-fees-label" className="grid grid-cols-2 gap-3">
                <PickCard on={d.feeMode === "creator"} onClick={() => set({ feeMode: "creator", feeAck: false })} title="Creator Fees" sub="Van a la wallet dev" icon={<Crown className="size-5" strokeWidth={2.3} />} tone="var(--c-pink)" />
                <PickCard on={d.feeMode === "holders"} onClick={() => set({ feeMode: "holders", feeAck: false })} title="Holder Rewards" sub="Se reparten entre los holders" icon={<Users className="size-5" strokeWidth={2.3} />} tone="var(--c-mint)" />
              </div>
              <label
                id="feeAck"
                className={`mt-3 flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] border px-3 py-2 text-[12.5px] ${d.feeAck ? "border-line bg-surface-1" : "border-warn/35 bg-[var(--warn-soft)]"}${d.review?.includes("feeAck") ? " ring-2 ring-warn/60 ring-offset-2 ring-offset-[var(--bg)]" : ""}`}
              >
                <input type="checkbox" checked={d.feeAck} onChange={(e) => set({ feeAck: e.target.checked })} className="mt-0.5 size-4 shrink-0 accent-[var(--warn)]" />
                <span>
                  <TriangleAlert className="mr-1 inline size-3.5 -translate-y-px text-warn" aria-hidden />
                  <strong>{d.feeMode === "creator" ? "Creator Fees" : "Holder Rewards"}</strong> no se puede cambiar después de lanzar. {d.feeMode === "creator" ? "Las comisiones de creador van a la wallet dev." : "Se reparten entre holders; no podrás reclamarlas."}
                </span>
              </label>
            </div>
          </div>
        </section>

        <section aria-label="Dirección del token" className="border-t border-line lg:border-t-0">
          <p className="sec-head px-6">
            Dirección del token <span className="tracking-normal text-faint normal-case">· opcional</span>
          </p>
          <div className="space-y-4 px-6 py-4">
            <VanityMint draftId={d.draftId} />
            <div className="border-t border-line pt-4">
              <p className="telemetry mb-2">¿Partes de un token que ya existe?</p>
              <button onClick={() => goto(2, "clone-mint")} className="btn h-9 gap-2 px-3.5 text-[12.5px]" title="Copia nombre, símbolo, descripción, enlaces e imagen de un token que ya existe. No lanza nada.">
                <Copy className="size-3.5" aria-hidden /> Clonar sus metadatos
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
