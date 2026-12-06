"use client";

// Paso 3 · Modo: tres tarjetas compactas (Quick, Pro, Manual), debajo «Cómo funciona» el modo elegido —un esquema
// de fichas y un párrafo— y el Launch Guard. A la derecha, el plan de compra en solo lectura con las wallets que ya
// están asignadas. Los perfiles no van aquí (están en Parámetros y en el menú «Perfiles»).
import { Rocket, Timer, Zap } from "lucide-react";
import { QUICK_GAP_MS, bundleAmounts, buysAfterCreate, delayTimeline, fmtAfter, planAmounts, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { GuardPanel } from "./step-config";
import { useLaunchData } from "./use-launch-data";

type ModeId = "quick" | "pro" | "manual";

const MODES: { id: ModeId; title: string; tag: string; icon: typeof Rocket; tone: string }[] = [
  { id: "quick", title: "Quick", tag: "Compran nada más crear", icon: Zap, tone: "var(--c-green)" },
  { id: "pro", title: "Pro", tag: "Tú marcas el milisegundo", icon: Timer, tone: "var(--c-purple)" },
  { id: "manual", title: "Manual", tag: "Solo crear el token", icon: Rocket, tone: "var(--c-orange)" },
];

const chip = "inline-flex h-[26px] items-center rounded-[var(--radius-xs)] border px-2 text-[12px] tabular-nums whitespace-nowrap";

/** Esquema del modo: fichas en fila, con un corchete bajo lo que va junto. */
function HowItWorks({ id }: { id: ModeId }) {
  const m = MODES.find((x) => x.id === id)!;
  const Icon = m.icon;
  const group = (label: string, children: React.ReactNode, tone = "border-line-strong") => (
    <div className="flex flex-col items-center gap-1">
      <div className="flex gap-1">{children}</div>
      <span aria-hidden className={`h-1.5 w-full rounded-b-[3px] border-x border-b ${tone}`} />
      <span className="text-[10.5px] whitespace-nowrap text-faint">{label}</span>
    </div>
  );
  const wait = (t: string) => (
    <span aria-hidden className="num flex h-[26px] items-center gap-1 self-start text-[10px] whitespace-nowrap text-faint">
      <span className="h-px w-2 bg-line-strong" />
      {t}
      <span className="h-px w-2 bg-line-strong" />
    </span>
  );
  return (
    <section aria-label={`Cómo funciona ${m.title}`} className="rounded-[var(--radius-md)] border border-line bg-surface-1 p-3">
      <p className="flex items-center gap-2 text-[13px]">
        <Icon className="size-4" style={{ color: m.tone }} aria-hidden />
        <span className="font-semibold">{m.title}</span>
        <span className="text-muted">Cómo funciona</span>
      </p>
      <div className="scroll-thin mt-2.5 overflow-x-auto rounded-[var(--radius-sm)] border border-line bg-[var(--field)] px-3 pt-3 pb-2">
        <div className="mx-auto flex w-fit items-start gap-1.5">
          {group("una transacción", <span className={`${chip} border-line-strong bg-surface-2 font-medium text-fg`}>Creación + dev buy</span>)}
          {id !== "manual" &&
            group(
              "mismo bloque · atómico",
              <>
                <span className={`${chip} border-accent-b/40 bg-[color-mix(in_oklab,var(--accent-b)_10%,transparent)] text-accent-b`}>B1</span>
                <span className={`${chip} border-accent-b/40 bg-[color-mix(in_oklab,var(--accent-b)_10%,transparent)] text-accent-b`}>B2</span>
              </>,
              "border-accent-b/40",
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
      <p className="mt-2 text-[12.5px] leading-snug text-muted">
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
    { key: "dev", role: "Dev", tone: "text-[var(--c-purple)]", name: d.devWalletId ? (byId.get(d.devWalletId)?.label ?? "—") : "sin elegir", amount: toLamports(d.devBuy), when: "T+0" },
    ...bundle.map((id, i) => ({ key: `b${id}`, role: `Bundle ${i + 1}`, tone: "text-[var(--c-mint)]", name: byId.get(id)?.label ?? "—", amount: bA[i], when: "T+0" })),
    ...plan.map((id, i) => ({ key: `s${id}`, role: `Snipe ${i + 1}`, tone: "text-[var(--c-green)]", name: byId.get(id)?.label ?? "—", amount: sA[i], when: `${d.launchMode === "pro" ? "" : "≈ "}T+${fmtAfter(cum[i] ?? 0)}` })),
  ];
  const total = rows.reduce((a, r) => a + r.amount, 0n);
  return (
    <aside aria-label="Plan de compra" className="flex flex-col border-t border-line lg:border-t-0 lg:border-l">
      <p className="sec-head">Plan de compra</p>
      <ul className="flex-1">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center gap-3 border-b border-line px-6 py-1.5 text-[12.5px]">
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
        {buys && bundle.length + plan.length === 0 && <li className="px-6 py-4 text-[12.5px] text-muted">Aún no hay wallets en el bundle ni en el snipe: se eligen en el paso siguiente.</li>}
        {!buys && <li className="px-6 py-4 text-[12.5px] text-muted">Manual: solo compra la wallet dev, al crear el token.</li>}
      </ul>
      <p className="flex items-baseline justify-between border-t border-line px-6 py-2 text-[12.5px]">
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
    <div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_340px]">
        <div>
          <p className="sec-head px-6">Lanzamiento</p>
          <div className="space-y-3 px-6 pt-4 pb-5">
            <div role="radiogroup" aria-label="Modo de lanzamiento" className="grid grid-cols-3 gap-2.5">
              {MODES.map((m) => {
                const on = d.launchMode === m.id;
                const Icon = m.icon;
                return (
                  <button key={m.id} type="button" role="radio" aria-checked={on} onClick={() => set({ launchMode: m.id })} style={{ "--pc": m.tone, "--tc": m.tone } as React.CSSProperties} className="pick flex min-h-[72px] items-center gap-3 py-2.5 pr-9 pl-3 text-left">
                    <span aria-hidden className={`tile size-10 ${on ? "" : "tile-off"}`}>
                      <Icon className="size-5" strokeWidth={2.3} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[16px] leading-tight font-semibold text-fg">{m.title}</span>
                      <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">{m.tag}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            <HowItWorks id={d.launchMode} />

            {buysAfterCreate(d) ? <GuardPanel /> : <p className="rounded-[var(--radius-md)] border border-line bg-surface-1 p-4 text-[12.5px] text-muted">En Manual solo se crea el token con el dev buy: no hay compras de tus wallets que proteger con el Launch Guard.</p>}
          </div>
        </div>
        <BuyPlan />
      </div>
    </div>
  );
}
