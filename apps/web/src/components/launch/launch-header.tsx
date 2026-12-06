"use client";

// La única cabecera del asistente (2026-11-12; antes se apilaban tres franjas: la tira del token, el aviso amarillo
// del perfil cargado y la cabecera del paso). A la izquierda, el paso en el que estás; a la derecha, el token (foto,
// nombre y CA), lo que cuesta el lanzamiento (el desglose se abre al pasar o enfocar) y, solo si hay algo pendiente,
// UN contador que abre la lista: lo que falta para lanzar y lo que conviene revisar tras cargar un perfil, cada cosa
// con su salto al campo.
import { useEffect, useId, useRef, useState } from "react";
import { ArrowRight, CheckCircle2, ChevronDown, TriangleAlert } from "lucide-react";
import { Address } from "@/components/address";
import { api } from "@/lib/api";
import { buysAfterCreate, useDraft } from "@/lib/draft";
import { REVIEW_LABEL } from "@/lib/presets";
import { fmtLamports } from "@/lib/chain";
import { useLaunchRun } from "@/lib/launch-run";
import { TokenGlyph } from "@/components/live/token-header";
import { SaveChip, useLaunchBlockers, useLaunchCosts } from "./summary";

export type StepMeta = { name: string; title: string; lead: string; icon: React.ComponentType<{ className?: string; strokeWidth?: number }>; tone: string };

/** Lo pendiente del borrador: lo que bloquea «Lanzar» y, tras cargar un perfil, lo que conviene revisar. */
export function usePendings() {
  const d = useDraft((s) => s.draft);
  const blockers = useLaunchBlockers();
  // la confirmación de comisiones ya sale como bloqueo: no se cuenta dos veces
  const review = (d.review ?? []).filter((r) => r !== "feeAck" || !blockers.some((b) => b.id === "feeAck"));
  // en el orden de los pasos, para leer la lista de arriba abajo como se recorre el asistente
  const items = [...blockers.map((b) => ({ key: b.id, step: b.step as number, field: b.field as string | undefined, text: b.message, kind: "blocker" as const })), ...review.map((r) => ({ key: `review-${r}`, step: REVIEW_LABEL[r].step as number, field: r as string | undefined, text: `Revisa ${REVIEW_LABEL[r].label}.`, kind: "review" as const }))].sort((a, b) => a.step - b.step);
  return { items, blockers, review };
}

function CostPill() {
  const d = useDraft((s) => s.draft);
  const c = useLaunchCosts();
  const id = useId();
  const buys = buysAfterCreate(d);
  const rows: [string, string][] = [["Dev buy", c.devBuy > 0n ? fmtLamports(c.devBuy, 3) : "—"], ...(buys ? ([[`Compras (${c.bundleCount + c.snipeCount})`, fmtLamports(c.buys, 3)]] as [string, string][]) : []), ["Fees, propinas y rent", `≈ ${fmtLamports(c.extra, 4)}`]];
  return (
    <span className="group relative inline-flex">
      <button type="button" aria-describedby={id} className="flex h-8 items-center gap-2 rounded-full bg-fill px-3 transition-colors hover:bg-[var(--fill-hi)]">
        <span className="telemetry text-[9.5px]">Coste</span>
        <span className="num text-[13.5px] font-semibold">≈ {fmtLamports(c.total, 3)}</span>
      </button>
      <span role="tooltip" id={id} className="pointer-events-none invisible absolute top-full right-0 z-40 mt-2 w-[270px] rounded-[var(--radius-md)] border border-line-strong bg-surface-3 p-3 opacity-0 shadow-[var(--shadow-float)] transition-opacity group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
        <span className="telemetry mb-2 block text-[9.5px]">Coste por lanzamiento</span>
        <span className="num block space-y-1 text-[12.5px]">
          {rows.map(([k, v]) => (
            <span key={k} className="flex justify-between gap-3">
              <span className="text-muted">{k}</span>
              <span>{v}</span>
            </span>
          ))}
          <span className="!mt-2 flex justify-between gap-3 border-t border-line pt-2 font-semibold">
            <span>Total</span>
            <span>≈ {fmtLamports(c.total, 3)}</span>
          </span>
        </span>
        <span className="mt-2 block text-[11px] leading-snug text-faint">Estimado: firmas, cuentas de token, rent de la creación y propinas de Jito si están activas. El desglose completo, en Revisar.</span>
      </span>
    </span>
  );
}

/** El contador de pendientes: uno solo; al pulsarlo, la lista con el salto a cada cosa. */
function Pendings({ goto, names }: { goto: (step: number, field?: string) => void; names: string[] }) {
  const { items, blockers } = usePendings();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Esc cierra la lista y nada más: sin esto llegaría también al asistente, que con Esc se cierra entero
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  if (!items.length)
    return (
      <span className="chip h-8 gap-1.5 px-3 text-[12px] text-buy">
        <CheckCircle2 className="size-3.5" aria-hidden /> Todo listo
      </span>
    );
  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="dialog" className="flex h-8 items-center gap-1.5 rounded-full bg-[var(--warn-soft)] px-3 text-[12.5px] font-semibold text-warn transition-colors hover:bg-[color-mix(in_oklab,var(--warn)_26%,transparent)]">
        <TriangleAlert className="size-3.5" aria-hidden />
        <span className="num">{items.length}</span> pendiente{items.length === 1 ? "" : "s"}
        <ChevronDown className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open && (
        <div role="dialog" aria-label="Pendientes del lanzamiento" className="absolute top-full right-0 z-40 mt-2 w-[400px] max-w-[calc(100vw-2rem)] rounded-[var(--radius-lg)] border border-line-strong bg-surface-3 p-2 shadow-[var(--shadow-float)]">
          <p className="telemetry px-2 pt-1.5 pb-2">{blockers.length ? `Falta para lanzar · ${blockers.length}` : "Antes de lanzar, revisa"}</p>
          <ul className="scroll-thin relative max-h-[min(60vh,420px)] space-y-0.5 overflow-y-auto">
            {items.map((it) => (
              <li key={it.key}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    goto(it.step, it.field);
                  }}
                  className="group/it flex w-full items-start gap-2.5 rounded-[var(--radius-sm)] px-2 py-2 text-left text-[12.5px] transition-colors hover:bg-[var(--fill)]"
                >
                  <span aria-hidden className={`mt-[5px] size-2 shrink-0 rounded-full ${it.kind === "blocker" ? "bg-warn" : "bg-[var(--c-yellow)]"}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11px] font-semibold text-muted">
                      {names[it.step - 1]}
                      {it.kind === "review" ? " · del perfil cargado" : ""}
                    </span>
                    <span className="block leading-snug">{it.text}</span>
                  </span>
                  <ArrowRight className="mt-1 size-3.5 shrink-0 text-faint transition-colors group-hover/it:text-accent" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function LaunchHeader({ step, meta, names, goto }: { step: number; meta: StepMeta; names: string[]; goto: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const view = useLaunchRun((s) => s.view);
  const reserved = useLaunchRun((s) => (s.mint?.draftId === d.draftId ? s.mint.mint : null));
  const [vanity, setVanity] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ bound: string | null }>(`/launches/${d.draftId}/vanity`).then((v) => alive && setVanity(v.bound), () => {});
    return () => {
      alive = false;
    };
  }, [d.draftId, step]);
  // ya lanzado: el suyo; si no, el vanity ligado manda sobre el preparado o el reservado
  const launched = !!view && view.status !== "PREPARED" && view.status !== "FAILED";
  const ca = launched ? view.mint : (vanity ?? view?.mint ?? reserved);
  const Icon = meta.icon;

  return (
    <header className="relative z-10 flex min-h-[52px] flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line px-6 py-2">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span aria-hidden className="tile size-7" style={{ "--tc": meta.tone } as React.CSSProperties}>
          <Icon className="size-4" strokeWidth={2.2} />
        </span>
        <h2 className="font-display text-[19px] leading-tight whitespace-nowrap">{meta.title}</h2>
        <p className="hidden min-w-0 truncate text-[13.5px] text-muted min-[1500px]:block">{meta.lead}</p>
      </div>

      <aside aria-label="Lanzamiento" className="flex shrink-0 items-center gap-2 text-[12.5px]">
        <div className="flex h-8 min-w-0 items-center gap-2 rounded-full bg-fill py-0.5 pr-3 pl-0.5" title={vanity ? "Mint personalizado reservado para ti" : ca ? "Dirección reservada para este borrador" : "La dirección se reserva al llegar a Revisar, o elige una personalizada en Cadena"}>
          {d.image?.url && !d.image.type.startsWith("video") ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={d.image.url} alt="" className="size-7 shrink-0 rounded-full object-cover" />
          ) : (
            <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-full">
              <TokenGlyph symbol={d.symbol || "?"} size={28} />
            </span>
          )}
          <span className={`max-w-[170px] truncate font-semibold ${d.name ? "" : "text-muted"}`}>{d.name || "Sin nombre"}</span>
          <span className="num text-muted">{d.symbol ? `$${d.symbol}` : "$—"}</span>
          {ca && (
            <span className="hidden items-center gap-1.5 border-l border-line-strong pl-2 xl:flex">
              <span className="telemetry text-[9.5px]">CA</span>
              <Address value={ca} kind="token" head={4} tail={4} className="text-[12px] text-fg" />
            </span>
          )}
        </div>
        <CostPill />
        <Pendings goto={goto} names={names} />
        <SaveChip />
      </aside>
    </header>
  );
}
