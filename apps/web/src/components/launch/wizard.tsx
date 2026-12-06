"use client";

// Asistente de lanzamiento en 6 pasos: Cadena · Metadatos · Modo · Wallets · Parámetros · Revisar y lanzar.
// Sin raíl: las pestañas de pasos van centradas arriba, cada una con su estado (marca verde si está completo, punto
// naranja si le falta algo), y el paso ocupa una columna reglada bajo UNA sola cabecera (`LaunchHeader`: el paso, el
// token, el coste y el contador de pendientes), con un pie fijo para la navegación.
// «Lanzar» es un solo clic: el servidor comprueba y lanza en la misma llamada (sin dry-run aparte).
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, Check, Palette, Rocket, RotateCcw, Save, Send, Settings2, SlidersHorizontal, Wallet, X } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { applyLaunchPreset, listPresets } from "@/lib/presets";
import { toast } from "@/lib/toast";
import { useAmbient, useImageTint } from "@/lib/token-image";
import { PresetMenu } from "./preset-menu";
import { useLaunchRun } from "@/lib/launch-run";
import { useLaunchData } from "./use-launch-data";
import { StepChain } from "./step-chain";
import { StepToken } from "./step-token";
import { StepMode } from "./step-mode";
import { StepWallets } from "./step-wallets";
import { StepParams } from "./step-params";
import { StepReview } from "./step-review";
import { LaunchHeader, usePendings, type StepMeta } from "./launch-header";

/** Los pasos: nombre de la pestaña y lo que dice la cabecera (título, qué se decide ahí, icono y color). */
const STEP_META: StepMeta[] = [
  { name: "Cadena", title: "Nuevo lanzamiento", lead: "La cadena, el launchpad y las opciones del pad.", icon: Rocket, tone: "var(--c-blue)" },
  { name: "Metadatos", title: "Datos del token", lead: "Cómo se ve tu token en el launchpad, los exploradores y las wallets.", icon: Palette, tone: "var(--c-pink)" },
  { name: "Modo", title: "Modo de lanzamiento", lead: "Cómo entran las compras de tus wallets respecto a la creación.", icon: Settings2, tone: "var(--c-purple)" },
  { name: "Wallets", title: "Wallets", lead: "Un papel por wallet (dev, bundle o snipe) y cuánto compra cada una.", icon: Wallet, tone: "var(--c-teal)" },
  { name: "Parámetros", title: "Parámetros", lead: "Cuándo entra cada wallet y, si quieres, cuándo vende.", icon: SlidersHorizontal, tone: "var(--c-orange)" },
  { name: "Revisar y lanzar", title: "Revisar y lanzar", lead: "Un clic en Lanzar comprueba y lanza. Si algo no cuadra, no se envía nada.", icon: Send, tone: "var(--c-green)" },
];
const STEPS = STEP_META.map((s) => s.name);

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
  // ?step=6: el Live devuelve aquí («Volver a Revisar») cuando la comprobación del lanzamiento encontró algo
  const stepParam = Number(params.get("step"));
  const [step, setStep] = useState(Number.isInteger(stepParam) && stepParam >= 1 && stepParam <= STEPS.length ? stepParam : 1);
  const { items: pendings } = usePendings();
  // en cuanto el token tiene imagen, la luz de fondo del asistente toma su color (los vídeos no)
  useAmbient(useImageTint(d.image?.url && !d.image.type.startsWith("video") ? d.image.url : null));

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

  // Estado de cada pestaña: lo pendiente de ese paso; «Revisar y lanzar» no tiene pendientes propios y se da por
  // completo cuando no falta nada en ningún paso
  const pending = (n: number) => (n < STEPS.length ? pendings.filter((i) => i.step === n).length : pendings.length);

  return (
    <div className="flex min-h-[calc(var(--vh100)-var(--topbar-h)-var(--status-h)-var(--banner-h))] flex-col">
      {/* Pestañas de pasos, centradas */}
      <div className="sticky top-11 z-20 grid h-10 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 border-b border-line bg-bg px-4">
        <span aria-hidden />
        <nav aria-label="Pasos del lanzamiento">
          <ol className="flex items-center gap-0.5">
            {STEPS.map((name, i) => {
              const n = i + 1;
              const p = pending(n);
              return (
                <li key={name}>
                  <button onClick={() => goto(n)} aria-current={n === step ? "step" : undefined} className="mtab pl-2">
                    {/* estado del paso, en lugar del número: marca verde si está completo, punto naranja si le falta algo */}
                    <span aria-hidden className="grid size-4 shrink-0 place-items-center">
                      {p > 0 ? n < STEPS.length ? <span className="size-[7px] rounded-full bg-warn shadow-[0_0_0_3px_var(--warn-soft)]" /> : <span className="size-[7px] rounded-full border border-[var(--text-faint)]" /> : <span className="grid size-4 place-items-center rounded-full bg-buy text-[#04130a]"><Check className="size-2.5" strokeWidth={3.5} /></span>}
                    </span>
                    {name}
                    <span className="sr-only">{n === STEPS.length ? (p > 0 ? " · aún faltan cosas en otros pasos" : " · todo listo") : p > 0 ? ` · ${p} pendiente${p === 1 ? "" : "s"}` : " · completo"}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        <div className="flex items-center justify-end gap-1">
          <PresetMenu />
          <button onClick={() => router.push("/launches/drafts")} className="btn btn-ghost size-8 p-0" aria-label="Cerrar asistente (el borrador se conserva)" title="Cerrar · Esc">
            <X className="size-4" />
          </button>
        </div>
      </div>

      {/* Columna reglada */}
      <div className="mx-auto flex w-full max-w-[1180px] flex-1 flex-col border-line min-[1420px]:border-x min-[106rem]:max-w-[1500px]">
        <LaunchHeader step={step} meta={STEP_META[step - 1]} names={STEPS} goto={goto} />

        <main key={step} className="flex-1">
          {step === 1 && <StepChain goto={goto} />}
          {step === 2 && <StepToken />}
          {step === 3 && <StepMode />}
          {step === 4 && <StepWallets />}
          {step === 5 && <StepParams goto={goto} />}
          {step === 6 && <StepReview goto={goto} />}
        </main>

        <footer className="sticky bottom-[var(--status-h)] z-20 flex items-center gap-2 border-t border-line bg-bg px-6 py-2">
          <button
            onClick={async () => {
              await flush();
              router.push("/launches/drafts");
            }}
            className="btn h-8 px-3 text-[12.5px]"
          >
            <Save className="size-3.5" aria-hidden /> Guardar y cerrar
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
            className="btn btn-ghost h-8 text-[12.5px]"
          >
            <RotateCcw className="size-3.5" aria-hidden /> Descartar
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => goto(step - 1)} disabled={step === 1} className="btn btn-ghost h-8 px-3 text-[13px]">
              <ArrowLeft className="size-4" aria-hidden /> Atrás
            </button>
            {step < STEPS.length && (
              <button onClick={() => goto(step + 1)} className="btn btn-primary h-8 px-5 text-[13px] font-semibold">
                {STEPS[step]} <ArrowRight className="size-4" aria-hidden />
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
