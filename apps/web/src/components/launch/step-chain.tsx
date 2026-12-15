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
    // Las dos islas llegan al pie del asistente. El aire que sobra separa los grupos y agranda las tarjetas (con
    // tope); el aviso de irreversibilidad y el atajo de clonar quedan anclados abajo.
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
      <section aria-label="Cadena y launchpad" className="isle flex flex-col">
        <p className="sec-head">Cadena y launchpad</p>
        <div className="launch-body flex flex-auto flex-col">
          <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius-md)] bg-fill px-4 py-[calc(12px+var(--air)/2)]">
            <div>
              <dt className="text-[12px] text-muted">Red</dt>
              <dd className="mt-1 flex items-center gap-2 text-[15px] font-semibold"><SolanaGlyph className="size-4" mono /> Solana</dd>
            </div>
            <div className="pl-4">
              <dt className="text-[12px] text-muted">Launchpad</dt>
              <dd className="mt-1 flex items-center gap-2 text-[15px] font-semibold"><PumpGlyph className="size-5" /> Pump.fun</dd>
            </div>
          </dl>

          <div>
            <GroupLabel id="pad-mode-label">Modo de Pump.fun</GroupLabel>
            <div role="radiogroup" aria-labelledby="pad-mode-label" className="grid grid-cols-2 gap-3">
              <PickCard large on={d.mode === "classic"} onClick={() => set({ mode: "classic" })} title="Classic" sub="Curva estándar en SOL" icon={<TrendingUp className="size-5" strokeWidth={2.3} />} />
              <PickCard large on={d.mode === "mayhem"} onClick={() => set({ mode: "mayhem" })} title="Mayhem" sub="Curva con Mayhem" icon={<Flame className="size-5" strokeWidth={2.3} />} />
            </div>
          </div>

          <div>
            <GroupLabel id="pad-fees-label">Destino de las comisiones</GroupLabel>
            <div role="radiogroup" aria-labelledby="pad-fees-label" className="grid grid-cols-2 gap-3">
              <PickCard large on={d.feeMode === "creator"} onClick={() => set({ feeMode: "creator" })} title="Creator Fees" sub="Van a la wallet dev" icon={<Crown className="size-5" strokeWidth={2.3} />} />
              <PickCard large on={d.feeMode === "holders"} onClick={() => set({ feeMode: "holders" })} title="Holder Rewards" sub="Para los holders" icon={<Users className="size-5" strokeWidth={2.3} />} />
            </div>
          </div>

          <p className="mt-auto flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--warn-soft)] px-3.5 py-[calc(10px+var(--air)/3)] text-[12.5px] leading-snug text-fg" aria-live="polite">
            <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" aria-hidden />
            {d.feeMode === "creator" ? "Después de lanzar no podrás cambiar el destino de las comisiones." : "Tras el lanzamiento no podrás cambiar el destino ni reclamar estas comisiones."}
          </p>
        </div>
      </section>

      <section aria-label="Dirección del token" className="isle flex flex-col">
        <p className="sec-head">
          Dirección del token <span className="tracking-normal text-faint normal-case">· opcional</span>
        </p>
        <div className="launch-body flex flex-auto flex-col">
          <div className="rounded-[var(--radius-md)] bg-fill p-[calc(12px+var(--air)/2)]">
            <VanityMint draftId={d.draftId} />
          </div>
          <div className="mt-auto rounded-[var(--radius-md)] bg-fill p-[calc(12px+var(--air)/2)]">
            <p className="flex items-center gap-2 text-[14px] font-semibold">
              <Copy className="size-4 text-muted" aria-hidden /> {clone.suggestion ? "Sustituir metadatos del borrador" : "¿Partes de un token que ya existe?"}
            </p>
            <p className="mt-1 hidden text-[12.5px] leading-snug text-muted tall:block">Copia el nombre, el símbolo, la descripción, la imagen y los enlaces de otro token al borrador. No lanza nada.</p>
            {clone.suggestion ? <div className="mt-2.5"><CloneSuggestion clone={clone} /></div> : <button type="button" onClick={onClone} disabled={clone.busy} className="btn mt-2.5 h-9 gap-2 px-3.5 text-[12.5px]" title="Lee el CA del portapapeles y copia los metadatos al borrador. No lanza nada.">
              <Copy className="size-3.5" aria-hidden /> Clonar sus metadatos
            </button>}
            <p aria-live="polite" className="mt-2 text-[12px] text-faint">{clone.error ?? (clone.busy ? "Cargando metadatos…" : "Con permiso, detectamos el CA al entrar aquí o en Metadatos y al volver a la ventana.")}</p>
          </div>
        </div>
      </section>
    </div>
  );
}
