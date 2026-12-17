"use client";

// Asistente de lanzamiento en 5 pasos: Token · Modo · Wallets · Parámetros · Revisar y lanzar (hasta el 2026-12-15
// Cadena y Metadatos eran dos pasos; un `?step=6` antiguo abre Revisar).
// Sin raíl: las pestañas de pasos van centradas arriba, cada una con su estado (marca si está completo, punto
// naranja si le falta algo), y el paso ocupa una columna reglada bajo UNA sola cabecera (`LaunchHeader`: el paso, el
// token, el coste y el contador de pendientes), con un pie fijo para la navegación.
// «Lanzar» es un solo clic: el servidor comprueba y lanza en la misma llamada (sin dry-run aparte).
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, Check, Rocket, RotateCcw, Save, Send, Settings2, SlidersHorizontal, Wallet, X } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { userKey } from "@/lib/local-prefs";
import { applyLaunchPreset, listPresets } from "@/lib/presets";
import { useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { PresetMenu } from "./preset-menu";
import { useLaunchRun } from "@/lib/launch-run";
import { useLaunchData } from "./use-launch-data";
import { StepToken, useClone } from "./step-token";
import { StepMode } from "./step-mode";
import { StepWallets } from "./step-wallets";
import { LaunchHeader, usePendings, type StepMeta } from "./launch-header";

// La línea de tiempo y el gráfico simulado solo se necesitan en los dos últimos pasos.
const loading = () => <p role="status" className="p-4 text-sm text-muted">Cargando el plan…</p>;
const StepParams = dynamic(() => import("./step-params").then((m) => m.StepParams), { loading });
const StepReview = dynamic(() => import("./step-review").then((m) => m.StepReview), { loading });
const LaunchCompact = dynamic(() => import("./launch-compact").then((m) => m.LaunchCompact), { loading });

type WizardLayout = "guided" | "compact";

/** Los pasos: nombre de la pestaña y lo que dice la cabecera (título, qué se decide ahí, icono). */
const STEP_META: StepMeta[] = [
  { name: "Token", title: "Nuevo lanzamiento", lead: "Cómo se ve tu token, el modo del pad y a dónde van las comisiones.", icon: Rocket },
  { name: "Modo", title: "Modo de lanzamiento", lead: "Define el orden de las compras.", icon: Settings2 },
  { name: "Wallets", title: "Wallets", lead: "Un papel por wallet (dev, bundle o snipe) y cuánto compra cada una.", icon: Wallet },
  { name: "Parámetros", title: "Parámetros", lead: "Cuándo entra cada wallet y, si quieres, cuándo vende.", icon: SlidersHorizontal },
  { name: "Revisar y lanzar", title: "Revisar y lanzar", lead: "Comprueba el token, el plan y el coste total.", icon: Send },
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
  // ?step=5: el Live devuelve aquí («Volver a Revisar») cuando la comprobación del lanzamiento encontró algo
  const stepParam = Number(params.get("step"));
  const [step, setStep] = useState(Number.isInteger(stepParam) && stepParam >= 1 ? Math.min(stepParam, STEPS.length) : 1);
  const uid = useSession((s) => s.status?.user.id);
  const modeKey = userKey(uid, "launch.layout.v1");
  const [wizardLayout, setWizardLayoutState] = useState<WizardLayout>("guided");
  useEffect(() => {
    if (!modeKey) return;
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local del modo del asistente leída tras hidratar
      setWizardLayoutState(localStorage.getItem(modeKey) === "compact" ? "compact" : "guided");
    } catch {}
  }, [modeKey]);
  const setWizardLayout = (next: WizardLayout) => {
    setWizardLayoutState(next);
    if (!modeKey) return;
    try {
      localStorage.setItem(modeKey, next);
    } catch {}
  };
  const compact = wizardLayout === "compact";
  const clone = useClone(d.draftId, hydrated ? (compact ? 1 : step) : 0);
  const { blockers: pendings } = usePendings();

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
      if (e.key === "Escape" && !document.querySelector("[role=dialog], dialog[open]")) router.push("/launches/drafts");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router]);

  const goto = (s: number, field?: string) => {
    if (s > 1) clone.clear();
    setStep(Math.min(STEPS.length, Math.max(1, s)));
    window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    if (field)
      setTimeout(() => {
        const el = document.getElementById(field);
        el?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
        (el?.matches("input,textarea,select,button,[tabindex]") ? el : el?.querySelector<HTMLElement>("input,textarea,select,button"))?.focus({ preventScroll: true });
      }, 60);
  };

  if (!hydrated) return <div className="skeleton m-6 h-[70vh]" aria-busy="true" />;

  // Estado de cada pestaña: lo pendiente de ese paso; «Revisar y lanzar» no tiene pendientes propios y se da por
  // completo cuando no falta nada en ningún paso
  const pending = (n: number) => (n < STEPS.length ? pendings.filter((i) => i.step === n).length : pendings.length);

  return (
    <div className="launch-wizard app-fill flex flex-col">
      {/* Pestañas de pasos, centradas */}
      <div className="sticky top-11 z-20 grid h-10 shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 bg-bg px-4">
        <div className="flex items-center">
          <div role="radiogroup" aria-label="Formato del asistente" className="seg h-7">
            {(
              [
                ["guided", "Guiado"],
                ["compact", "Compacto"],
              ] as [WizardLayout, string][]
            ).map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={wizardLayout === id} onClick={() => setWizardLayout(id)} className="h-6 px-2.5 text-[11.5px] font-medium">
                {label}
              </button>
            ))}
          </div>
        </div>
        {compact ? (
          <p className="text-[12.5px] font-medium text-muted">Modo compacto · todo en una pantalla</p>
        ) : (
        <nav aria-label="Pasos del lanzamiento">
          <ol className="flex items-center gap-0.5">
            {STEPS.map((name, i) => {
              const n = i + 1;
              const p = pending(n);
              return (
                <li key={name}>
                  <button onClick={() => goto(n)} aria-current={n === step ? "step" : undefined} className="mtab pl-2">
                    {/* estado del paso, en lugar del número: marca si está completo, punto naranja si le falta algo */}
                    <span aria-hidden className="grid size-4 shrink-0 place-items-center">
                      {p > 0 ? n < STEPS.length ? <span className="size-[7px] rounded-full bg-warn" /> : <span className="size-[7px] rounded-full border border-[var(--text-faint)]" /> : <span className="grid size-4 place-items-center rounded-full bg-fill text-current"><Check className="size-2.5" strokeWidth={3.5} /></span>}
                    </span>
                    {name}
                    <span className="sr-only">{n === STEPS.length ? (p > 0 ? " · aún faltan cosas en otros pasos" : " · todo listo") : p > 0 ? ` · ${p} pendiente${p === 1 ? "" : "s"}` : " · completo"}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
        )}
        <div className="flex items-center justify-end gap-1">
          <PresetMenu />
          <button onClick={() => router.push("/launches/drafts")} className="btn btn-ghost size-8 p-0" aria-label="Cerrar asistente (el borrador se conserva)" title="Cerrar · Esc">
            <X className="size-4" />
          </button>
        </div>
      </div>

      {/* Columna reglada */}
      <div className="mx-auto flex w-full max-w-[1520px] flex-auto flex-col px-2 min-[128rem]:max-w-[1680px]">
        <LaunchHeader
          step={compact ? 5 : step}
          meta={compact ? { name: "Compacto", title: "Lanzamiento rápido", lead: "Configura token, wallets, plan y prevuelo en una sola pantalla.", icon: Rocket } : STEP_META[step - 1]}
          names={STEPS}
          goto={(s, field) => {
            const el = compact && field ? document.getElementById(field) : null;
            if (el) {
              el.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
              (el.matches("input,textarea,select,button,[tabindex]") ? el : el.querySelector<HTMLElement>("input,textarea,select,button"))?.focus({ preventScroll: true });
            } else {
              if (compact) setWizardLayout("guided");
              goto(s, field);
            }
          }}
        />

        <main key={compact ? "compact" : step} className="grid flex-auto grid-cols-[minmax(0,1fr)]">
          {compact ? (
            <LaunchCompact
              clone={clone}
              onFallbackGuided={(s, field) => {
                setWizardLayout("guided");
                goto(s, field);
              }}
            />
          ) : (
            <>
              {step === 1 && <StepToken clone={clone} />}
              {step === 2 && <StepMode />}
              {step === 3 && <StepWallets />}
              {step === 4 && <StepParams goto={goto} />}
              {step === 5 && <StepReview goto={goto} />}
            </>
          )}
        </main>

        <footer className="sticky bottom-[var(--status-h)] z-20 flex shrink-0 items-center gap-2 bg-bg px-4 py-2">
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
                  goto(1);
                  if (draftParam) router.replace("/launch/new?new=1");
                });
              }
            }}
            className="btn btn-ghost h-8 text-[12.5px]"
          >
            <RotateCcw className="size-3.5" aria-hidden /> Descartar
          </button>
          {!compact && (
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
          )}
        </footer>
      </div>
    </div>
  );
}
