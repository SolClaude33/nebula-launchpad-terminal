"use client";

// Opciones del pad en el paso 1 (columna derecha): Pump.fun, modo, destino de las comisiones y mint personalizado.
// Solo Pump.fun (decisión de Nicol, 2026-11-07): no se muestran otros pads.
import { TriangleAlert } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { VanityMint } from "./vanity-mint";

function Segmented<T extends string>({ label, value, options, onChange, id }: { label: string; id: string; value: T; options: { v: T; t: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)] items-center gap-3">
      <span id={`${id}-label`} className="text-[12.5px] text-muted">
        {label}
      </span>
      <div role="radiogroup" aria-labelledby={`${id}-label`} className="grid grid-flow-col auto-cols-fr gap-1.5">
        {options.map((o) => (
          <button
            key={o.v}
            type="button"
            role="radio"
            aria-checked={value === o.v}
            onClick={() => onChange(o.v)}
            className={`h-9 rounded-[var(--radius-sm)] border px-2 text-[12.5px] font-medium whitespace-nowrap transition-colors ${
              value === o.v ? "border-accent/55 bg-[color-mix(in_oklab,var(--accent-a)_14%,var(--surface-1))] text-fg" : "border-line bg-surface-1 text-muted hover:border-line-strong hover:text-fg"
            }`}
          >
            {o.t}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PumpOptions() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <div className="space-y-5">
      <div>
        <p className="mb-2 text-[13px] font-medium">Launchpad</p>
        <div className="flex items-center gap-3 rounded-[var(--radius-md)] border border-accent/50 bg-[color-mix(in_oklab,var(--accent-a)_10%,var(--surface-1))] px-3.5 py-3">
          <span aria-hidden className="grid size-8 place-items-center rounded-[10px] bg-gradient-to-br from-accent-a to-accent-b text-[13px] font-semibold text-white">
            P
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-medium">Pump.fun</p>
            <p className="text-[11.5px] text-muted">Solana · bonding curve en SOL · gradúa a PumpSwap</p>
          </div>
          <span className="telemetry text-[9.5px] text-accent-b">Seleccionado</span>
        </div>
      </div>

      <div className="panel space-y-3 p-4">
        <Segmented id="pad-mode" label="Modo" value={d.mode} onChange={(v) => set({ mode: v })} options={[{ v: "classic", t: "Classic" }, { v: "mayhem", t: "Mayhem" }]} />
        <Segmented id="pad-fees" label="Comisiones" value={d.feeMode} onChange={(v) => set({ feeMode: v, feeAck: false })} options={[{ v: "creator", t: "Creator Fees" }, { v: "holders", t: "Holder Rewards" }]} />
        <p className="pl-[96px] text-[11.5px] text-faint">
          {d.mode === "mayhem" ? "Mayhem: variante del pad de Pump.fun." : "Classic: curva estándar de Pump.fun."} {d.feeMode === "creator" ? "Las comisiones de creador van a la wallet dev." : "Las comisiones se reparten entre holders; no podrás reclamarlas."}
        </p>
        <label
          id="feeAck"
          className={`flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] border p-2.5 text-[12px] ${d.feeAck ? "border-line bg-surface-2/40" : "border-warn/35 bg-[var(--warn-soft)]"}${d.review?.includes("feeAck") ? " ring-2 ring-warn/60 ring-offset-2 ring-offset-[var(--bg)]" : ""}`}
        >
          <input type="checkbox" checked={d.feeAck} onChange={(e) => set({ feeAck: e.target.checked })} className="mt-0.5 size-4 accent-[var(--warn)]" />
          <span>
            <TriangleAlert className="mr-1 inline size-3.5 -translate-y-px text-warn" aria-hidden />
            <strong>{d.feeMode === "creator" ? "Creator Fees" : "Holder Rewards"}</strong> no se puede cambiar después de lanzar.
          </span>
        </label>
      </div>

      <VanityMint draftId={d.draftId} />
    </div>
  );
}
