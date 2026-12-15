"use client";

// Paso 3 · Modo: tres tarjetas compactas (Quick, Pro, Manual), debajo «Cómo funciona» el modo elegido —un esquema
// de fichas y un párrafo— y el Launch Guard. A la derecha, el plan de compra en solo lectura con las wallets que ya
// están asignadas. Los perfiles no van aquí (están en Parámetros y en el menú «Perfiles»).
import { useEffect, useRef } from "react";
import { Rocket, Timer, Zap } from "lucide-react";
import { QUICK_GAP_MS, bundleAmounts, buysAfterCreate, delayTimeline, fmtAfter, planAmounts, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { PickCard } from "./ui";
import { GuardPanel } from "./step-config";
import { useLaunchData } from "./use-launch-data";

type ModeId = "quick" | "pro" | "manual";

const MODES: { id: ModeId; title: string; tag: string; icon: typeof Rocket }[] = [
  { id: "quick", title: "Quick", tag: "Compras seguidas", icon: Zap },
  { id: "pro", title: "Pro", tag: "Espera por wallet", icon: Timer },
  { id: "manual", title: "Manual", tag: "Solo la dev", icon: Rocket },
];

const chip = "diagram-chip mode-pulse inline-flex items-center rounded-[var(--radius-xs)] border tabular-nums whitespace-nowrap";

/** Esquema del modo: fichas en fila, con un corchete bajo lo que va junto. */
/** Duración del recorrido del cabezal en «Cómo funciona» (la parte visible del ciclo de 3,6 s de `.mode-head`). */
const SWEEP_S = 3.6 * 0.88;

function HowItWorks({ id }: { id: ModeId }) {
  const m = MODES.find((x) => x.id === id)!;
  // Cada pastilla se enciende cuando el cabezal pasa por ella: su retardo sale de su posición en el esquema
  const diagram = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = diagram.current;
    if (!el) return;
    const place = () => {
      const w = el.offsetWidth || 1;
      for (const c of el.querySelectorAll<HTMLElement>(".mode-pulse")) {
        let x = c.offsetWidth / 2;
        for (let n: HTMLElement | null = c; n && n !== el; n = n.offsetParent as HTMLElement | null) x += n.offsetLeft;
        c.style.setProperty("--d", `${((x / w) * SWEEP_S).toFixed(2)}s`);
      }
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [id]);
  const Icon = m.icon;
  const group = (label: string, children: React.ReactNode, tone = "border-line-strong") => (
    <div className="flex flex-col items-center gap-1">
      <div className="flex gap-1">{children}</div>
      <span aria-hidden className={`h-1.5 w-full rounded-b-[3px] border-x border-b ${tone}`} />
      <span className="diagram-caption whitespace-nowrap text-faint">{label}</span>
    </div>
  );
  const wait = (t: string) => (
    <span aria-hidden className="diagram-wait num flex items-center gap-1 self-start whitespace-nowrap text-faint">
      <span className="h-px w-2 bg-line-strong" />
      {t}
      <span className="h-px w-2 bg-line-strong" />
    </span>
  );
  return (
    <section aria-label={`Cómo funciona ${m.title}`} className="rounded-[var(--radius-md)] bg-fill p-[calc(12px+var(--air)/2)]">
      <p className="flex items-center gap-2 text-[length:calc(13px+var(--air)/12)]">
        <Icon className="size-4" aria-hidden />
        <span className="font-semibold">{m.title}</span>
        <span className="text-muted">Cómo funciona</span>
      </p>
      <div className="scroll-thin mt-[calc(10px+var(--air)/2)] overflow-x-auto rounded-[var(--radius-sm)] bg-[var(--field)] px-3 pt-[calc(12px+var(--air)*1.5)] pb-[calc(8px+var(--air)*1.5)]">
        {/* La animación (solo CSS, en bucle, sin movimiento con prefers-reduced-motion) recorre el plan en orden */}
        <div key={id} ref={diagram} className="relative mx-auto flex w-fit shrink-0 items-start gap-1.5">
          <span aria-hidden className="mode-head" />
          {group("una transacción", <span className={`${chip} border-line-strong bg-surface-2 font-medium text-fg`}>Creación + dev buy</span>)}
          {id !== "manual" &&
            group(
              "mismo bloque · atómico",
              <>
                <span className={`${chip} border-line-strong bg-surface-2 text-fg`}>B1</span>
                <span className={`${chip} border-line-strong bg-surface-2 text-fg`}>B2</span>
              </>,
              "border-line-strong",
            )}
          {id === "quick" && (
            <>
              {wait("al confirmar")}
              {group(
                "snipe · una tras otra",
                <>
                  {["S1", "S2", "S3"].map((x) => (
                    <span key={x} className={`${chip} border-buy/40 bg-[var(--buy-soft)] text-buy`}>
                      {x}
                    </span>
                  ))}
                </>,
                "border-buy/40",
              )}
            </>
          )}
          {id === "pro" && (
            <>
              {wait("+150 ms")}
              <span className={`${chip} border-buy/40 bg-[var(--buy-soft)] text-buy`}>S1</span>
              {wait("+400 ms")}
              <span className={`${chip} border-buy/40 bg-[var(--buy-soft)] text-buy`}>S2</span>
              {wait("+2 s")}
              <span className={`${chip} border-buy/40 bg-[var(--buy-soft)] text-buy`}>S3</span>
            </>
          )}
          {id === "manual" && (
            <>
              {wait("cuando quieras")}
              <span className={`${chip} border-dashed border-line-strong text-muted`}>Compras a mano desde el Live</span>
            </>
          )}
        </div>
      </div>
      <p className="mt-[calc(8px+var(--air)/2)] max-w-[110ch] text-[length:calc(12.5px+var(--air)/12)] leading-snug text-muted">
        {id === "quick" && (
          <>
            Crear el token y el dev buy van en <strong className="text-fg">la misma transacción</strong>; el bundle (hasta 4 wallets, opcional) entra atómico en ese bloque. Después compra el snipe, <strong className="text-fg">una wallet tras otra</strong>, sin esperas que configurar.
          </>
        )}
        {id === "pro" && (
          <>
            Igual que Quick, pero <strong className="text-fg">tú decides el milisegundo</strong> de cada wallet del snipe: una espera fija de 0 a 10 s desde que sale la compra anterior. Sin azar: es lo que verás en la línea de tiempo.
          </>
        )}
        {id === "manual" && (
          <>
            Solo se crea el token con el dev buy, en <strong className="text-fg">una única transacción</strong>. Tus demás wallets no compran solas: lo haces después, cuando quieras, desde el Live. Si quieres, la dev puede llevar una venta programada (en Parámetros).
          </>
        )}
      </p>
    </section>
  );
}

/** El plan de compra tal como está ahora mismo (solo lectura): quién compra, cuánto y cuándo. */
function BuyPlan() {
  const d = useDraft((s) => s.draft);
  const { byId } = useLaunchData();
  const buys = buysAfterCreate(d);
  const bundle = buys ? (d.bundle ?? []) : [];
  const plan = buys ? d.plan : [];
  const bA = bundleAmounts(d);
  const sA = planAmounts(d);
  const cum = d.launchMode === "pro" ? delayTimeline(d) : plan.map((_, i) => (i + 1) * QUICK_GAP_MS);
  const rows: { key: string; role: string; tone: string; name: string; amount: bigint; when: string }[] = [
    { key: "dev", role: "Dev", tone: "text-[var(--c-purple)]", name: d.devWalletId ? (byId.get(d.devWalletId)?.label ?? "N/D") : "sin elegir", amount: toLamports(d.devBuy), when: "T+0" },
    ...bundle.map((id, i) => ({ key: `b${id}`, role: `Bundle ${i + 1}`, tone: "text-[var(--c-mint)]", name: byId.get(id)?.label ?? "N/D", amount: bA[i], when: "T+0" })),
    ...plan.map((id, i) => ({ key: `s${id}`, role: `Snipe ${i + 1}`, tone: "text-[var(--c-green)]", name: byId.get(id)?.label ?? "N/D", amount: sA[i], when: `${d.launchMode === "pro" ? "" : "≈ "}T+${fmtAfter(cum[i] ?? 0)}` })),
  ];
  const total = rows.reduce((a, r) => a + r.amount, 0n);
  return (
    <aside aria-label="Plan de compra" className="flex flex-col isle">
      <p className="sec-head">Plan de compra</p>
      <ul className="scroll-thin h-0 min-h-[220px] flex-auto overflow-y-auto">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center gap-3 px-4 py-[calc(6px+var(--air)/1.5)] text-[13px]">
            <span className="min-w-0 flex-1">
              <span className={`telemetry block text-[9.5px] ${r.tone}`}>{r.role}</span>
              <span className={`block truncate ${r.name === "sin elegir" ? "text-faint" : ""}`}>{r.name}</span>
            </span>
            <span className="num text-right leading-tight">
              <span className="block">{fmtLamports(r.amount, 3)}</span>
              <span className="block text-[10.5px] text-faint">{r.when}</span>
            </span>
          </li>
        ))}
        {buys && bundle.length + plan.length === 0 && <li className="px-4 py-4 text-[12.5px] text-muted">Elige las wallets del bundle y del snipe en el paso siguiente.</li>}
        {!buys && <li className="px-4 py-4 text-[12.5px] text-muted">Manual: solo compra la wallet dev, al crear el token.</li>}
      </ul>
      <p className="flex items-baseline justify-between px-4 py-2 text-[12.5px]">
        <span className="text-muted">
          {rows.length} wallet{rows.length === 1 ? "" : "s"} · compras
        </span>
        <span className="num text-[14px]">{fmtLamports(total, 3)}</span>
      </p>
    </aside>
  );
}

export function StepMode() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_340px] min-[106rem]:grid-cols-[minmax(0,1fr)_30%]">
        <div className="isle flex flex-col">
          <p className="sec-head">Lanzamiento</p>
          <div className="launch-body flex flex-auto flex-col">
            <div role="radiogroup" aria-label="Modo de lanzamiento" className="grid grid-cols-3 gap-2.5">
              {MODES.map((m) => {
                const on = d.launchMode === m.id;
                const Icon = m.icon;
                return (
                  <PickCard key={m.id} large on={on} onClick={() => set({ launchMode: m.id })} title={m.title} sub={m.tag} icon={<Icon className="size-5" />} />
                );
              })}
            </div>

            <HowItWorks id={d.launchMode} />

            {/* el Launch Guard, anclado al pie de la isla: lo que sobra de alto queda encima, no dentro de las cajas */}
            <div className="mt-auto">{buysAfterCreate(d) ? <GuardPanel /> : <p className="rounded-[var(--radius-md)] bg-fill p-4 text-[12.5px] text-muted">En Manual solo se crea el token con el dev buy: no hay compras de tus wallets que proteger con el Launch Guard.</p>}</div>
          </div>
        </div>
        <BuyPlan />
    </div>
  );
}
