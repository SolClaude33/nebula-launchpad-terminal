"use client";

// Paso 1 · Cadena, en dos columnas para que quepa sin scroll: a la izquierda la blockchain y el launchpad (solo
// Solana y Pump.fun, decisión de Nicol, 2026-11-07) y las opciones del pad —Classic o Mayhem y el destino de las
// comisiones (irreversible)—; a la derecha, la dirección del token (mint personalizado) y el
// atajo para clonar los metadatos de otro token. Las tarjetas son `.pick`: la elegida lleva una marca azul.
import { Copy, Crown, Flame, TrendingUp, TriangleAlert, Users } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { SolanaGlyph } from "@/components/shell/topbar";
import { GroupLabel, PickCard } from "./ui";
import { VanityMint } from "./vanity-mint";
import { CloneSuggestion, type useClone } from "./step-token";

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

export function StepChain({ clone, onClone }: { clone: ReturnType<typeof useClone>; onClone: () => void }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <section aria-label="Cadena y launchpad" className="border-line lg:border-r">
          <p className="sec-head px-6">Cadena y launchpad</p>
          <div className="space-y-4 px-6 py-4">
            <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius-md)] bg-surface-1 px-4 py-3">
              <div>
                <dt className="text-[12px] text-muted">Red</dt>
                <dd className="mt-1 flex items-center gap-2 text-[15px] font-semibold"><SolanaGlyph className="size-4" mono /> Solana</dd>
              </div>
              <div className="border-l border-line-strong pl-4">
                <dt className="text-[12px] text-muted">Launchpad</dt>
                <dd className="mt-1 flex items-center gap-2 text-[15px] font-semibold"><PumpGlyph className="size-5" /> Pump.fun</dd>
              </div>
            </dl>

            <div>
              <GroupLabel id="pad-mode-label">Modo de Pump.fun</GroupLabel>
              <div role="radiogroup" aria-labelledby="pad-mode-label" className="grid grid-cols-2 gap-3">
                <PickCard on={d.mode === "classic"} onClick={() => set({ mode: "classic" })} title="Classic" sub="Curva estándar en SOL" icon={<TrendingUp className="size-5" strokeWidth={2.3} />} />
                <PickCard on={d.mode === "mayhem"} onClick={() => set({ mode: "mayhem" })} title="Mayhem" sub="Curva con Mayhem" icon={<Flame className="size-5" strokeWidth={2.3} />} />
              </div>
            </div>

            <div>
              <GroupLabel id="pad-fees-label">Destino de las comisiones</GroupLabel>
              <div role="radiogroup" aria-labelledby="pad-fees-label" className="grid grid-cols-2 gap-3">
                <PickCard on={d.feeMode === "creator"} onClick={() => set({ feeMode: "creator" })} title="Creator Fees" sub="Van a la wallet dev" icon={<Crown className="size-5" strokeWidth={2.3} />} />
                <PickCard on={d.feeMode === "holders"} onClick={() => set({ feeMode: "holders" })} title="Holder Rewards" sub="Para los holders" icon={<Users className="size-5" strokeWidth={2.3} />} />
              </div>
              <p className="mt-3 flex items-start gap-2 text-[12.5px] leading-snug text-muted" aria-live="polite">
                <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" aria-hidden />
                {d.feeMode === "creator" ? "Después de lanzar no podrás cambiar el destino de las comisiones." : "Tras el lanzamiento no podrás cambiar el destino ni reclamar estas comisiones."}
              </p>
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
              <p className="mb-2 text-[13px] font-medium text-muted">{clone.suggestion ? "Sustituir metadatos del borrador" : "¿Partes de un token que ya existe?"}</p>
              {clone.suggestion ? <CloneSuggestion clone={clone} /> : <button type="button" onClick={onClone} disabled={clone.busy} className="btn h-9 gap-2 px-3.5 text-[12.5px]" title="Lee el CA del portapapeles y copia los metadatos al borrador. No lanza nada.">
                <Copy className="size-3.5" aria-hidden /> Clonar sus metadatos
              </button>}
              <p aria-live="polite" className="mt-2 text-[12px] text-faint">{clone.error ?? (clone.busy ? "Cargando metadatos…" : "Con permiso, detectamos el CA al entrar aquí o en Metadatos y al volver a la ventana.")}</p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
