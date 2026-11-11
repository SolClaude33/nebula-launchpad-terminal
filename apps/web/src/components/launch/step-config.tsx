"use client";

// Launch Guard (REQ-LAUNCH-014), en el paso Modo del asistente.
import { ShieldAlert } from "lucide-react";
import { fieldErrors, useDraft } from "@/lib/draft";
import { Field, Suffix } from "./ui";


/** REQ-LAUNCH-014 · Launch Guard: «Complete Early» sin Nuke. Solo omite compras propias; nunca vende. */
export function GuardPanel() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  return (
    <fieldset className="panel p-4">
      <legend className="sr-only">Launch Guard</legend>
      <label className="flex cursor-pointer items-start gap-3">
        <input type="checkbox" checked={d.guardEnabled} onChange={(e) => set({ guardEnabled: e.target.checked })} className="mt-1 accent-[var(--accent-b)]" />
        <span>
          <span className="flex items-center gap-2 text-[13.5px] font-medium">
            <ShieldAlert className="size-4 text-accent-b" aria-hidden /> Launch Guard
          </span>
          <span className="mt-0.5 block text-[12.5px] text-muted">Si otros compran más de un umbral mientras compran tus holders, se detienen las compras planificadas que quedan («Complete Early»). No vende nada.</span>
        </span>
      </label>
      {d.guardEnabled && (
        <div className="mt-3 grid grid-cols-[160px_160px_minmax(0,1fr)] gap-3">
          <Field id="guardSol" label="Umbral de compras externas" error={fe.guardSol}>
            <div className="relative">
              <input id="guardSol" inputMode="decimal" value={d.guardSol} onChange={(e) => set({ guardSol: e.target.value })} aria-invalid={!!fe.guardSol} className="field num h-9 pr-12" />
              <Suffix>SOL</Suffix>
            </div>
          </Field>
          <Field id="guardSec" label="Ventana tras crear" error={fe.guardSec}>
            <div className="relative">
              <input id="guardSec" inputMode="numeric" value={d.guardSec} onChange={(e) => set({ guardSec: e.target.value })} aria-invalid={!!fe.guardSec} className="field num h-9 pr-8" />
              <Suffix>s</Suffix>
            </div>
          </Field>
          <Field id="guardWhitelist" label="Lista blanca (no cuentan como externas)" error={fe.guardWhitelist}>
            <textarea id="guardWhitelist" rows={2} placeholder="Direcciones separadas por comas o líneas" value={d.guardWhitelist} onChange={(e) => set({ guardWhitelist: e.target.value })} aria-invalid={!!fe.guardWhitelist} className="field num min-h-9 resize-y text-[12px]" />
          </Field>
        </div>
      )}
    </fieldset>
  );
}
