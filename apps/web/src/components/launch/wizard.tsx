"use client";

// Asistente de lanzamiento en 5 pasos (Metadatos · Modo · Wallets · Parámetros · Revisar y lanzar): raíl a la izquierda (token, CA, pasos y coste por lanzamiento),
// el paso en el centro (en Metadatos, las opciones de Pump.fun a la derecha) y un pie fijo con la navegación.
// «Lanzar» es un solo clic: el servidor comprueba y lanza en la misma llamada (sin dry-run aparte).
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, RotateCcw, Save, TriangleAlert, X } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { applyLaunchPreset, listPresets, REVIEW_LABEL } from "@/lib/presets";
import { toast } from "@/lib/toast";
import { PresetMenu } from "./preset-menu";
import { TokenPreview } from "./token-preview";
import { useLaunchRun } from "@/lib/launch-run";
import { useLaunchData } from "./use-launch-data";
import { StepToken } from "./step-token";
import { StepMode } from "./step-mode";
import { StepWallets } from "./step-wallets";
import { StepParams } from "./step-params";
import { StepReview } from "./step-review";
import { PumpOptions } from "./pump-options";
import { LaunchRail, useLaunchBlockers } from "./summary";

const STEPS = ["Metadatos", "Modo", "Wallets", "Parámetros", "Revisar y lanzar"];

export function LaunchWizard() {
  const router = useRouter();
  const params = useSearchParams();
  const draftParam = params.get("draft");
  const fresh = params.get("new") === "1";
  // «Quick Launch» (REQ-LAUNCH-018): borrador nuevo con un preset aplicado
  const presetParam = params.get("preset");
  const hydrate = useDraft((s) => s.hydrate);
  const hydrated = useDraft((s) => s.hydrated);
  const reset = useDraft((s) => s.reset);
  const flush = useDraft((s) => s.flush);
  const d = useDraft((s) => s.draft);
  const resetRun = useLaunchRun((s) => s.reset);
  const loadRun = useLaunchRun((s) => s.load);
  const { wallets, loaded } = useLaunchData();
  const set = useDraft((s) => s.set);
  const [step, setStep] = useState(1);
  const list = useLaunchBlockers();

  useEffect(() => {
    void hydrate(draftParam, fresh);
    resetRun();
  }, [hydrate, resetRun, draftParam, fresh]);

  // Quick Launch: aplica el preset una sola vez y deja la URL apuntando al borrador (recargar no lo reaplica)
  useEffect(() => {
    if (!hydrated || !presetParam || !loaded) return;
    let alive = true;
    listPresets("launch").then(
      async (items) => {
        if (!alive) return;
        const p = items.find((x) => x.id === presetParam);
        if (p) {
          const { patch } = applyLaunchPreset(useDraft.getState().draft, p.data, new Set(wallets.filter((w) => !w.archived).map((w) => w.id)));
          set(patch);
          toast({ tone: "info", title: `Quick Launch · «${p.name}»`, body: "Pon el nombre, el símbolo y la imagen, y revisa lo resaltado." });
        }
        // Guardar YA: al cambiar la URL el asistente relee el borrador del servidor
        await useDraft.getState().flush();
        if (alive) router.replace(`/launch/new?draft=${encodeURIComponent(useDraft.getState().draft.draftId)}`);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [hydrated, presetParam, loaded, wallets, set, router]);

  // Si este borrador ya se lanzó (o está en curso), se muestra su estado real
  useEffect(() => {
    if (hydrated) void loadRun(d.draftId);
  }, [hydrated, d.draftId, loadRun]);

  // Esc cierra sin perder nada: el borrador ya está autoguardado (REQ-LAUNCH-004)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("[role=dialog]")) router.push("/launches/drafts");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router]);

  const goto = (s: number, field?: string) => {
    setStep(Math.min(STEPS.length, Math.max(1, s)));
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (field)
      setTimeout(() => {
        const el = document.getElementById(field);
        el?.scrollIntoView({ block: "center", behavior: "smooth" });
        (el?.matches("input,textarea,select,button") ? el : el?.querySelector<HTMLElement>("input,textarea,select,button"))?.focus({ preventScroll: true });
      }, 60);
  };

  if (!hydrated) return <div className="skeleton m-6 h-[70vh]" aria-busy="true" />;

  return (
    <div className="grid min-h-[calc(100dvh-64px)] grid-cols-[264px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]">
      <LaunchRail step={step} goto={goto} list={list} />

      <div className="flex min-w-0 flex-col">
        <header className="flex items-center gap-4 border-b border-line px-6 py-3">
          <div className="shrink-0">
            <h1 className="text-[15px] font-semibold whitespace-nowrap">Crear lanzamiento</h1>
            <p className="text-[11.5px] whitespace-nowrap text-faint">El borrador se guarda solo</p>
          </div>
          {/* progreso: un tramo por paso (decorativo; la navegación es el raíl) */}
          <div aria-hidden className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            {STEPS.map((name, i) => (
              <span key={name} className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className={`h-[3px] rounded-full ${i + 1 < step ? "bg-accent-a/70" : i + 1 === step ? "bg-gradient-to-r from-accent-a to-accent-b" : "bg-surface-3"}`} />
                <span className={`telemetry truncate text-[9px] ${i + 1 === step ? "text-fg" : ""}`}>
                  {String(i + 1).padStart(2, "0")} {name}
                </span>
              </span>
            ))}
          </div>
          <PresetMenu />
          <button onClick={() => router.push("/launches/drafts")} className="btn btn-ghost size-9 p-0" aria-label="Cerrar asistente (el borrador se conserva)" title="Cerrar · Esc">
            <X className="size-4" />
          </button>
        </header>

        <main className="flex-1 px-6 pt-6 pb-10">
          {d.review?.length > 0 && (
            <div role="status" className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[var(--radius-sm)] border border-warn/30 bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-warn">
              <TriangleAlert className="size-4 shrink-0" aria-hidden />
              <span>Perfil cargado. Revisa antes de lanzar:</span>
              {d.review.map((r, i) => (
                <button key={r} onClick={() => goto(REVIEW_LABEL[r].step, r)} className="underline-offset-2 hover:underline">
                  {REVIEW_LABEL[r].label}
                  {i < d.review.length - 1 ? "," : ""}
                </button>
              ))}
            </div>
          )}
          <div key={step} className="mx-auto max-w-[1180px]">
            {step === 1 && (
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
                <div className="panel reticle p-6">
                  <StepToken />
                </div>
                <div className="space-y-6">
                  <TokenPreview />
                  <section aria-label="Opciones de Pump.fun">
                    <PumpOptions />
                  </section>
                </div>
              </div>
            )}
            {step === 2 && <StepMode />}
            {step === 3 && <StepWallets />}
            {step === 4 && <StepParams />}
            {step === 5 && <StepReview goto={goto} />}
          </div>
        </main>

        <footer className="sticky bottom-0 z-20 flex items-center gap-2 border-t border-line bg-[color-mix(in_oklab,var(--bg)_88%,transparent)] px-6 py-3 backdrop-blur">
          <button
            onClick={async () => {
              await flush();
              router.push("/launches/drafts");
            }}
            className="btn h-10 px-4 text-[13px]"
          >
            <Save className="size-4" aria-hidden /> Guardar y cerrar
          </button>
          <button
            onClick={() => {
              if (confirm("¿Descartar este borrador y empezar uno nuevo? Un lanzamiento ya hecho no se ve afectado.")) {
                void reset().then(() => {
                  resetRun();
                  setStep(1);
                  if (draftParam) router.replace("/launch/new?new=1");
                });
              }
            }}
            className="btn btn-ghost h-10 text-[12.5px]"
          >
            <RotateCcw className="size-3.5" aria-hidden /> Descartar
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => goto(step - 1)} disabled={step === 1} className="btn h-10 px-4">
              <ArrowLeft className="size-4" aria-hidden /> Anterior
            </button>
            {step < STEPS.length && (
              <button onClick={() => goto(step + 1)} className="btn btn-primary h-10 px-5 text-[13px]">
                <span className="flex items-center gap-2">
                  Siguiente: {STEPS[step]} <ArrowRight className="size-4" aria-hidden />
                </span>
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
