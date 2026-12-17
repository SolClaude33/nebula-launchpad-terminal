"use client";

// Modo compacto opcional de una pantalla para usuarios avanzados (Nox v0.8.0, Req 5).
// Reutiliza exactamente el mismo estado (`useDraft`), validaciones (`useLaunchBlockers`),
// guardas de seguridad (`GuardPanel`), prevención de doble envío (`useLaunchAction`) y prevuelo (`LaunchPanel`).
import { useState } from "react";
import { Rocket, Timer, Zap } from "lucide-react";
import { buysAfterCreate, fieldErrors, num, useDraft } from "@/lib/draft";
import { StepToken, type useClone } from "./step-token";
import { StepWallets } from "./step-wallets";
import { GuardPanel } from "./step-config";
import { ProfileBar } from "./profile-bar";
import { PlanChart, PlanStack, PlanViewSwitch, type PlanView } from "./plan-chart";
import { LaunchCostBreakdown, LaunchEstimates, LaunchPanel } from "./summary";
import { Field, Suffix } from "./ui";

const MODES = [
  ["quick", "Quick", "Compras seguidas", Zap],
  ["pro", "Pro", "Espera por wallet", Timer],
  ["manual", "Manual", "Solo la dev", Rocket],
] as const;

export function LaunchCompact({ clone, onFallbackGuided }: { clone: ReturnType<typeof useClone>; onFallbackGuided: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const buys = buysAfterCreate(d);
  const [planView, setPlanView] = useState<PlanView>("chart");

  // En modo compacto, «Corregir» enfoca el campo si está montado aquí; si no existe (p. ej. #devWallet, #bundle, #funding),
  // cambia automáticamente a Guiado en el paso correcto para que nunca sea un no-op.
  const focusHere = (step: number, field?: string) => {
    const el = field ? document.getElementById(field) : null;
    if (el) {
      el.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
      (el.matches("input,textarea,select,button,[tabindex]") ? el : el.querySelector<HTMLElement>("input,textarea,select,button"))?.focus({ preventScroll: true });
      return;
    }
    onFallbackGuided(step, field);
  };

  return (
    <div className="grid grid-cols-1 gap-2 pb-4 lg:grid-cols-[minmax(0,1fr)_340px] xl:grid-cols-[minmax(0,1fr)_380px] min-[106rem]:grid-cols-[minmax(0,1fr)_420px]">
      <div className="flex min-w-0 flex-col gap-2">
        {/* 1. Token y comisiones */}
        <StepToken clone={clone} />

        {/* 2. Modo, Slippage, Launch Guard y Perfiles */}
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
          <section aria-label="Modo y parámetros rápidos" className="isle flex flex-col gap-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[14px] font-semibold">Modo y slippage</h3>
              <div role="radiogroup" aria-label="Modo de lanzamiento" className="seg">
                {MODES.map(([id, name, title, Icon]) => (
                  <button key={id} type="button" role="radio" aria-checked={d.launchMode === id} onClick={() => set({ launchMode: id })} title={title} className="flex h-7 items-center gap-1.5 px-2.5 text-[12px] font-medium">
                    <Icon className="size-3.5" aria-hidden /> {name}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-start gap-4">
              <div className="w-[140px]">
                <Field id="slippage" label="Slippage" error={fe.slippage} hint={num(d.slippage) === 100 ? "Hasta el doble." : "0,1 a 100 %"}>
                  <div className="relative">
                    <input id="slippage" inputMode="decimal" value={d.slippage} onChange={(e) => set({ slippage: e.target.value })} aria-invalid={!!fe.slippage} className="field num h-8 pr-8 text-[12.5px]" />
                    <Suffix>%</Suffix>
                  </div>
                </Field>
              </div>
              <div className="min-w-[200px] flex-1">
                {buys ? <GuardPanel /> : <p className="rounded-[var(--radius-sm)] bg-fill p-3 text-[12px] text-muted">Manual: solo compra la wallet dev.</p>}
              </div>
            </div>
          </section>

          <section aria-label="Perfiles" className="isle p-4">
            <h3 className="mb-2 text-[14px] font-semibold">Perfiles guardados</h3>
            <ProfileBar />
          </section>
        </div>

        {/* 3. Tabla compacta de wallets (con edición múltiple segura que protege la dev y saldo insuficiente) */}
        <StepWallets compact />

        {/* 4. Simulación ampliable / línea de tiempo */}
        <div className="min-h-[300px]">
          {planView === "chart" ? (
            <PlanChart switcher={<PlanViewSwitch view={planView} onChange={setPlanView} />} />
          ) : (
            <PlanStack readOnly switcher={<PlanViewSwitch view={planView} onChange={setPlanView} />} />
          )}
        </div>
      </div>

      {/* Columna derecha fija: estimaciones, prevuelo único (LaunchPanel) y desglose de costes */}
      <aside aria-label="Prevuelo y costes" className="flex min-w-0 flex-col gap-2 lg:sticky lg:top-[96px] lg:self-start">
        <LaunchPanel goto={focusHere} />
        <div className="isle p-3">
          <LaunchEstimates />
        </div>
        <LaunchCostBreakdown />
        <button type="button" onClick={() => onFallbackGuided(5)} className="sr-only">
          Ver en modo guiado
        </button>
      </aside>
    </div>
  );
}
