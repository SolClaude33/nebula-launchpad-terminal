"use client";

// Paso 2 · ¿Qué modo elegir? Quick, Pro o Manual (con un esquema de cómo entran las compras) y el Launch Guard.
// Sin montos ni wallets aquí: las wallets se eligen en el paso 3 y los montos, tiempos y perfiles en el 4.
import { Check, Layers, Rocket, Timer, Zap } from "lucide-react";
import { buysAfterCreate, useDraft } from "@/lib/draft";
import { SectionTitle } from "./ui";
import { GuardPanel } from "./step-config";

type ModeId = "quick" | "pro" | "manual";

const MODES: { id: ModeId; title: string; tag: string; body: string; steps: string[]; foot: string; icon: typeof Rocket }[] = [
  {
    id: "quick",
    title: "Quick",
    tag: "Lo más rápido",
    body: "Crea el token y tus wallets compran en cuanto entra la creación, una tras otra.",
    steps: ["Creación + dev buy", "Bundle en el mismo bloque (opcional, hasta 4)", "Snipe: cada compra al confirmarse la anterior"],
    foot: "Sin esperas que configurar",
    icon: Zap,
  },
  {
    id: "pro",
    title: "Pro",
    tag: "Tú marcas el milisegundo",
    body: "Como Quick, pero decides en qué milisegundo entra cada wallet del snipe.",
    steps: ["Creación + dev buy", "Bundle en el mismo bloque (opcional, hasta 4)", "Snipe: cada wallet a su hora, 0–10 s"],
    foot: "Sin azar · lo que ves en la línea de tiempo",
    icon: Timer,
  },
  {
    id: "manual",
    title: "Manual",
    tag: "Solo crear",
    body: "Solo crea el token con el dev buy. Compras después, cuando quieras, desde el Live.",
    steps: ["Creación + dev buy", "Tú compras después, a mano"],
    foot: "Una sola transacción",
    icon: Rocket,
  },
];

/** Esquema mini de cada modo: rombo = creación, barras = compras. */
function Schema({ id, on }: { id: ModeId; on: boolean }) {
  const c = on ? "var(--accent-b)" : "var(--text-faint)";
  const b = on ? "var(--buy)" : "var(--text-faint)";
  return (
    <svg viewBox="0 0 220 40" className="h-10 w-full" aria-hidden>
      <line x1="8" y1="20" x2="212" y2="20" stroke="var(--border)" strokeWidth="1" />
      <rect x="10" y="13" width="14" height="14" transform="rotate(45 17 20)" fill={on ? "var(--accent-a)" : "var(--text-faint)"} rx="2" />
      {id !== "manual" && (
        <>
          {[0, 1].map((k) => (
            <rect key={`b${k}`} x="13" y={4 + k * 26} width="8" height="6" rx="1.5" fill={c} opacity={0.8} />
          ))}
          {(id === "quick" ? [52, 82, 112, 142] : [44, 96, 118, 176]).map((x, k) => (
            <g key={x}>
              {id === "pro" && <line x1={k === 0 ? 24 : [44, 96, 118][k - 1]} y1="20" x2={x} y2="20" stroke={b} strokeWidth="2" opacity="0.35" />}
              <circle cx={x} cy="20" r={5} fill={b} />
            </g>
          ))}
        </>
      )}
    </svg>
  );
}

export function StepMode() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <div className="rise space-y-8">
      <SectionTitle index="Paso 2 de 5 · Modo" title="¿Qué modo elegir?" body="Cómo entran las compras de tus wallets respecto a la creación. Las wallets se eligen en el paso siguiente; los montos y los tiempos, después." />

      <div role="radiogroup" aria-label="Modo de lanzamiento" className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {MODES.map((m) => {
          const on = d.launchMode === m.id;
          const Icon = m.icon;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => set({ launchMode: m.id })}
              className={`hover-glow group relative flex flex-col rounded-[var(--radius-lg)] border p-4 text-left transition-colors ${
                on ? "border-accent/60 bg-[color-mix(in_oklab,var(--accent-a)_9%,var(--surface-1))] shadow-[0_0_0_4px_var(--glow)]" : "border-line bg-surface-1 hover:border-line-strong"
              }`}
            >
              <span className="flex items-start gap-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-[19px] leading-tight font-semibold tracking-[-0.01em]">{m.title}</span>
                  <span className={`mt-0.5 block text-[12.5px] ${on ? "text-accent" : "text-muted"}`}>{m.tag}</span>
                </span>
                <span className={`grid size-8 shrink-0 place-items-center rounded-[10px] border ${on ? "border-transparent bg-gradient-to-br from-accent-a to-accent-b text-white" : "border-line-strong bg-surface-2 text-muted"}`}>{on ? <Check className="size-4" aria-hidden /> : <Icon className="size-4" aria-hidden />}</span>
              </span>
              <span className="mt-3 rounded-[var(--radius-sm)] border border-line/70 bg-[var(--field)] px-2 py-1">
                <Schema id={m.id} on={on} />
              </span>
              <span className="mt-3 block space-y-1.5">
                {m.steps.map((p, k) => (
                  <span key={p} className={`flex items-baseline gap-2.5 rounded-[var(--radius-sm)] border px-2.5 py-2 ${on ? "border-line-strong bg-surface-2/70" : "border-line bg-surface-2/30"}`}>
                    <span className="step-no shrink-0">{String(k + 1).padStart(2, "0")}</span>
                    <span className={`text-[12.5px] leading-snug ${on ? "text-fg" : "text-muted"}`}>{p}</span>
                  </span>
                ))}
              </span>
              <span className="mt-2.5 block text-[12px] leading-relaxed text-muted">{m.body}</span>
              <span className={`telemetry mt-auto block pt-3 text-[9.5px] ${on ? "text-accent-b" : ""}`}>{m.foot}</span>
            </button>
          );
        })}
      </div>

      {buysAfterCreate(d) ? (
        <div>
          <p className="mb-2 flex items-center gap-2 text-[13px] font-medium">
            <Layers className="size-4 text-accent-b" aria-hidden /> Protección mientras compran tus wallets
          </p>
          <GuardPanel />
        </div>
      ) : (
        <p className="rounded-[var(--radius-md)] border border-line bg-surface-1 p-4 text-[12.5px] text-muted">En Manual solo se crea el token con el dev buy: no hay compras de tus wallets que proteger.</p>
      )}
    </div>
  );
}
