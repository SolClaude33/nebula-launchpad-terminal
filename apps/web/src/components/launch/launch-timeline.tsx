"use client";

// Línea de tiempo del lanzamiento: en qué momento compra cada wallet y, si la tiene, cuándo vende.
// T+0 = la creación con el dev buy (y el bundle, que entra atómico en el mismo envío). El snipe compra después:
// en Pro, con la espera fija de cada wallet contada desde que SALE la compra anterior (se arrastra o se ajusta con
// las flechas); en Quick, una tras otra al confirmarse la anterior (tiempos orientativos, no se arrastran).
// Las ventas programadas van a una hora fija desde T+0. Como suelen caer mucho después que las compras, el eje se
// parte en dos tramos con escalas distintas: «compras» (milisegundos) y «ventas» (segundos o minutos).
import { useRef, useState } from "react";
import { Diamond, Layers, Square, Zap } from "lucide-react";
import { MAX_DELAY_MS, MAX_SELL_MS, QUICK_GAP_MS, bundleAmounts, buysAfterCreate, delayOf, delayTimeline, fmtAfter, fmtMc, fmtMs, planAmounts, sellOf, sellOk, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports, useChain } from "@/lib/chain";
import { useLaunchData } from "./use-launch-data";

const STEP_MS = 50;
/** Parte del ancho que ocupa el tramo de compras cuando hay ventas más allá. */
const SPLIT = 0.52;

const niceTotal = (ms: number) => {
  const raw = Math.max(2000, ms * 1.18 + 400);
  const unit = raw <= 4000 ? 500 : raw <= 12000 ? 1000 : 2000;
  return Math.ceil(raw / unit) * unit;
};
const SELL_UNITS = [1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];
/** Fin del tramo de ventas y separación de sus marcas (4–5 marcas redondas). */
const sellScale = (from: number, last: number) => {
  const span = Math.max(2000, (last - from) * 1.15);
  const unit = SELL_UNITS.find((u) => span / u <= 5) ?? 900_000;
  // el final cae en un múltiplo redondo de la unidad, con algo de aire tras la última venta
  return { unit, end: Math.min(MAX_SELL_MS, Math.max(Math.ceil((last * 1.08) / unit) * unit, (Math.floor(from / unit) + 1) * unit)) };
};
const tick = (ms: number) => {
  if (ms === 0) return "T+0";
  if (ms < 60_000) return `+${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: ms % 1000 ? 1 : 0 })} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `+${m}:${String(s).padStart(2, "0")}`;
};

type Scale = { buyEnd: number; sellEnd: number; split: boolean; sellUnit: number };

export function LaunchTimeline({ readOnly = false }: { readOnly?: boolean }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const { byId } = useLaunchData();
  const sendPerSec = useChain((s) => s.status?.sendPerSec ?? 0);
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [frozen, setFrozen] = useState<Scale | null>(null);
  const pro = d.launchMode === "pro";
  const buys = buysAfterCreate(d);
  const bundle = buys ? (d.bundle ?? []) : [];
  const plan = buys ? d.plan : [];
  const bAmounts = bundleAmounts(d);
  const sAmounts = planAmounts(d);
  const cum = pro ? delayTimeline(d) : plan.map((_, i) => (i + 1) * QUICK_GAP_MS);
  // por tiempo: tienen sitio en el eje; por market cap: no tienen hora, van fijas al borde derecho
  const valid = [...bundle, ...plan].flatMap((id) => {
    const s = sellOf(d, id);
    return sellOk(s) ? [[id, s] as const] : [];
  });
  const sells = new Map(valid.flatMap(([id, s]) => (s.kind === "time" ? [[id, { afterMs: s.afterMs, pct: s.pct }] as const] : [])));
  const mcSells = new Map(valid.flatMap(([id, s]) => (s.kind === "mc" ? [[id, { mcUsd: s.mcUsd, pct: s.pct }] as const] : [])));
  const lastSell = Math.max(0, ...[...sells.values()].map((s) => s.afterMs));

  const buyEnd0 = niceTotal(cum.at(-1) ?? 0);
  const live: Scale = lastSell > buyEnd0 ? { buyEnd: buyEnd0, split: true, ...(({ unit, end }) => ({ sellEnd: end, sellUnit: unit }))(sellScale(buyEnd0, lastSell)) } : { buyEnd: buyEnd0, sellEnd: buyEnd0, split: false, sellUnit: 0 };
  const sc = frozen ?? live;
  /** Posición (0–1) de un momento en el eje partido. */
  const x = (ms: number) => {
    if (!sc.split) return Math.min(1, ms / sc.buyEnd);
    if (ms <= sc.buyEnd) return (ms / sc.buyEnd) * SPLIT;
    return Math.min(1, SPLIT + ((ms - sc.buyEnd) / (sc.sellEnd - sc.buyEnd)) * (1 - SPLIT));
  };
  const pct = (ms: number) => `${x(ms) * 100}%`;
  const msAt = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    if (!sc.split) return f * sc.buyEnd;
    return f <= SPLIT ? (f / SPLIT) * sc.buyEnd : sc.buyEnd + ((f - SPLIT) / (1 - SPLIT)) * (sc.sellEnd - sc.buyEnd);
  };

  const maxSol = [toLamports(d.devBuy), ...bAmounts, ...sAmounts].reduce((a, b) => (b > a ? b : a), 1n);
  const size = (l: bigint) => 14 + Math.round(14 * Math.sqrt(Number(l) / Number(maxSol)));
  const label = (id: string) => byId.get(id)?.label ?? "—";
  const minGap = sendPerSec > 0 ? Math.ceil(1000 / sendPerSec) : 0;

  const buyUnit = sc.buyEnd <= 4000 ? 500 : sc.buyEnd <= 12000 ? 1000 : 2000;
  const ticks: number[] = [];
  // con el eje partido, la última marca de compras deja sitio al corte
  for (let t = 0; t <= sc.buyEnd - (sc.split ? buyUnit : 0); t += buyUnit * (sc.split && sc.buyEnd / buyUnit > 5 ? 2 : 1)) ticks.push(t);
  const sellTicks: number[] = [];
  // múltiplos redondos de la unidad (5 s, 10 s…), dejando sitio junto al corte
  if (sc.split) for (let t = (Math.floor(sc.buyEnd / sc.sellUnit) + 1) * sc.sellUnit; t <= sc.sellEnd; t += sc.sellUnit) if (x(t) - SPLIT > 0.05) sellTicks.push(t);

  // Siempre sobre el borrador actual (dos pulsaciones o movimientos seguidos no pisan el valor anterior)
  const setDelay = (id: string, v: number) => {
    const cur = useDraft.getState().draft.delaysMs;
    set({ delaysMs: { ...cur, [id]: String(Math.max(0, Math.min(MAX_DELAY_MS, v))) } });
  };
  /** Fija la espera de la wallet i para que salga en `at` (ms desde la creación), sin mover las anteriores. */
  const setAt = (i: number, at: number) => {
    const prev = i === 0 ? 0 : cum[i - 1];
    setDelay(plan[i], Math.round((at - prev) / STEP_MS) * STEP_MS);
  };
  /** Fija la hora de la venta de una wallet (nunca antes de 1 s tras su compra). */
  const setSellAt = (id: string, at: number) => {
    const cur = useDraft.getState().draft;
    const s = sellOf(cur, id);
    if (!s || s.kind !== "time") return;
    const snap = at < 10_000 ? 100 : at < 60_000 ? 500 : 1000;
    const ms = Math.max(Math.ceil(s.minMs / 100) * 100, Math.min(MAX_SELL_MS, Math.round(at / snap) * snap));
    set({ sells: { ...cur.sells, [id]: { ...cur.sells[id], ms: String(ms) } } });
  };
  const dragWith = (key: string, apply: (ms: number) => void) => (e: React.PointerEvent) => {
    if (readOnly) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    setDrag(key);
    setFrozen(sc);
    const move = (ev: PointerEvent) => apply(msAt(ev.clientX));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      setDrag(null);
      setFrozen(null);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const onKey = (i: number) => (e: React.KeyboardEvent) => {
    if (!pro || readOnly) return;
    const step = e.shiftKey ? 500 : STEP_MS;
    const own = delayOf(useDraft.getState().draft, plan[i]) || 0;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      setDelay(plan[i], own + step);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      setDelay(plan[i], own - step);
    }
  };
  const onSellKey = (id: string) => (e: React.KeyboardEvent) => {
    if (readOnly) return;
    const s = sellOf(useDraft.getState().draft, id);
    if (!s || s.kind !== "time" || Number.isNaN(s.afterMs)) return;
    const step = e.shiftKey ? 5000 : 500;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      setSellAt(id, s.afterMs + step);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      setSellAt(id, s.afterMs - step);
    }
  };

  const lane = (key: string, { children, name, sub, tone }: { children: React.ReactNode; name: string; sub: string; tone: "dev" | "bundle" | "snipe" }) => (
    <div key={key} className="grid grid-cols-[150px_minmax(0,1fr)] items-center gap-3">
      <div className="min-w-0">
        <p className="truncate text-[12.5px] font-medium">{name}</p>
        <p className={`telemetry truncate text-[9px] ${tone === "dev" ? "text-accent-a" : tone === "bundle" ? "text-accent-b" : "text-buy"}`}>{sub}</p>
      </div>
      <div className="relative h-9">
        <span aria-hidden className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-line/70" />
        {children}
      </div>
    </div>
  );

  const marker = ({ at, l, tone, text, i, id }: { at: number; l: bigint; tone: "dev" | "bundle" | "snipe"; text: string; i?: number; id?: string }) => {
    const s = size(l);
    const draggable = tone === "snipe" && pro && i !== undefined && !readOnly;
    const color = tone === "dev" ? "from-accent-a to-accent-b" : tone === "bundle" ? "from-accent-b to-accent-b" : "from-buy to-buy";
    const active = i !== undefined && drag === plan[i];
    const sell = id ? sells.get(id) : undefined;
    const mcSell = id ? mcSells.get(id) : undefined;
    // con venta en la misma fila, la etiqueta de la compra se queda en lo justo para no pisarla
    const short = sell || mcSell ? text.split(" · ").slice(0, 2).join(" · ") : text;
    return (
      <>
        {tone === "snipe" && i !== undefined && (
          <span aria-hidden className={`absolute top-1/2 h-[3px] -translate-y-1/2 rounded-full ${pro ? "bg-buy/35" : "border-t border-dashed border-buy/40 bg-transparent"}`} style={{ left: pct(i === 0 ? 0 : cum[i - 1]), width: `calc(${pct(at)} - ${pct(i === 0 ? 0 : cum[i - 1])})` }} />
        )}
        {sell && id && <span aria-hidden className="absolute top-1/2 h-[2px] -translate-y-1/2 bg-sell/30" style={{ left: pct(at), width: `calc(${pct(sell.afterMs)} - ${pct(at)})` }} />}
        {draggable ? (
          <button
            type="button"
            role="slider"
            aria-label={`Momento de la compra de ${label(plan[i])}`}
            aria-valuemin={0}
            aria-valuemax={MAX_DELAY_MS}
            aria-valuenow={delayOf(d, plan[i]) || 0}
            aria-valuetext={`espera ${fmtMs(delayOf(d, plan[i]) || 0)}, sale en T+${fmtMs(at)}`}
            onPointerDown={dragWith(plan[i], (ms) => setAt(i, ms))}
            onKeyDown={onKey(i)}
            className={`group absolute top-1/2 z-[2] grid -translate-x-1/2 -translate-y-1/2 cursor-ew-resize place-items-center rounded-full bg-gradient-to-br ${color} shadow-[0_0_0_3px_var(--bg)] transition-transform focus-visible:ring-2 focus-visible:ring-accent-b ${active ? "scale-110" : "hover:scale-110"}`}
            style={{ left: pct(at), width: s, height: s }}
          >
            <span className="sr-only">{text}</span>
          </button>
        ) : (
          <span aria-hidden className={`absolute top-1/2 z-[2] -translate-x-1/2 -translate-y-1/2 rounded-full bg-gradient-to-br ${color} shadow-[0_0_0_3px_var(--bg)]`} style={{ left: pct(at), width: s, height: s }} />
        )}
        <span className={`num pointer-events-none absolute top-1/2 ml-3 -translate-y-1/2 text-[11px] whitespace-nowrap ${active ? "text-fg" : "text-muted"}`} style={{ left: `min(${pct(at)}, calc(100% - 150px))` }}>
          {short}
        </span>
        {sell && id && sellMarker(id, sell)}
        {mcSell && (
          <>
            <span aria-hidden className="absolute top-1/2 right-0 h-px -translate-y-1/2 border-t border-dashed border-sell/35" style={{ left: pct(at) }} />
            <span className="num absolute top-1/2 right-0 z-[2] flex -translate-y-1/2 items-center gap-1.5 rounded-full border border-sell/40 bg-[color-mix(in_oklab,var(--sell)_14%,var(--surface-1))] px-2 py-0.5 text-[11px] whitespace-nowrap text-sell">
              <span aria-hidden className="size-2 rotate-45 rounded-[2px] bg-sell" />
              vende {mcSell.pct.toLocaleString("es-ES")} % a {fmtMc(mcSell.mcUsd)}
            </span>
          </>
        )}
      </>
    );
  };

  /** La venta: un cuadrado (no un círculo) para que no dependa solo del color. */
  const sellMarker = (id: string, sell: { afterMs: number; pct: number }) => {
    const key = `sell:${id}`;
    const active = drag === key;
    const text = `vende ${sell.pct.toLocaleString("es-ES")} % · T+${fmtAfter(sell.afterMs)}`;
    // la etiqueta va a la izquierda del cuadrado cuando cae en la mitad derecha (no se sale del panel)
    const left = x(sell.afterMs) > 0.62;
    return (
      <>
        {readOnly ? (
          <span aria-hidden className="absolute top-1/2 z-[2] size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-sell shadow-[0_0_0_3px_var(--bg)]" style={{ left: pct(sell.afterMs) }} />
        ) : (
          <button
            type="button"
            role="slider"
            aria-label={`Momento de la venta de ${label(id)}`}
            aria-valuemin={0}
            aria-valuemax={MAX_SELL_MS}
            aria-valuenow={sell.afterMs}
            aria-valuetext={`vende el ${sell.pct} % en T+${fmtAfter(sell.afterMs)}`}
            onPointerDown={dragWith(key, (ms) => setSellAt(id, ms))}
            onKeyDown={onSellKey(id)}
            className={`absolute top-1/2 z-[3] size-3.5 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize rounded-[3px] bg-sell shadow-[0_0_0_3px_var(--bg)] transition-transform focus-visible:ring-2 focus-visible:ring-sell ${active ? "scale-125" : "hover:scale-125"}`}
            style={{ left: pct(sell.afterMs) }}
          >
            <span className="sr-only">{text}</span>
          </button>
        )}
        <span
          className={`num pointer-events-none absolute top-1/2 -translate-y-1/2 text-[11px] whitespace-nowrap ${active ? "text-fg" : "text-sell"}`}
          style={left ? { right: `calc(100% - ${pct(sell.afterMs)} + 12px)` } : { left: `calc(${pct(sell.afterMs)} + 12px)` }}
        >
          {text}
        </span>
      </>
    );
  };

  const sellTimes = [...sells.values()].map((s) => s.afterMs).sort((a, b) => a - b);

  return (
    <section aria-labelledby={readOnly ? "timeline-title-ro" : "timeline-title"} className="panel reticle overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
        <h3 id={readOnly ? "timeline-title-ro" : "timeline-title"} className="text-[13.5px] font-medium">
          Línea de tiempo
        </h3>
        {!readOnly && (
          <span className="text-[12px] text-faint">
            {!buys ? "Manual: solo la creación con el dev buy." : pro ? "Arrastra cada compra del snipe y cada venta por tiempo (o usa ← →; con Mayús, saltos grandes)." : sells.size ? "Quick: compras con tiempos orientativos. Las ventas por tiempo sí van a su hora: arrástralas." : "Quick: cada compra sale al confirmarse la anterior. Tiempos orientativos."}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3 text-[11px] text-muted">
          <span className="flex items-center gap-1">
            <Diamond className="size-3 text-accent-a" aria-hidden /> creación
          </span>
          {bundle.length > 0 && (
            <span className="flex items-center gap-1">
              <Layers className="size-3 text-accent-b" aria-hidden /> bundle
            </span>
          )}
          {plan.length > 0 && (
            <span className="flex items-center gap-1">
              <Zap className="size-3 text-buy" aria-hidden /> snipe
            </span>
          )}
          {sells.size > 0 && (
            <span className="flex items-center gap-1">
              <Square className="size-3 fill-sell text-sell" aria-hidden /> venta por tiempo
            </span>
          )}
          {mcSells.size > 0 && (
            <span className="flex items-center gap-1">
              <span aria-hidden className="size-2 rotate-45 rounded-[2px] bg-sell" /> venta por market cap
            </span>
          )}
        </span>
      </div>

      <div className="space-y-1.5 px-4 pt-4 pb-3">
        <div ref={track} className="relative ml-[162px] h-5">
          {ticks.map((t) => (
            <span key={t} className="num absolute -translate-x-1/2 text-[10px] whitespace-nowrap text-faint" style={{ left: pct(t) }}>
              {tick(t)}
            </span>
          ))}
          {sellTicks.map((t) => (
            <span key={`s${t}`} className={`num absolute text-[10px] whitespace-nowrap text-sell/80 ${t === sc.sellEnd ? "-translate-x-full" : "-translate-x-1/2"}`} style={{ left: pct(t) }}>
              {tick(t)}
            </span>
          ))}
        </div>
        <div className="relative">
          {/* rejilla vertical de las marcas y, con el eje partido, el tramo de ventas */}
          <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 left-[162px]">
            {sc.split && (
              <>
                <span className="absolute inset-y-0 right-0 rounded-r-[6px] bg-sell/[0.045]" style={{ left: `${SPLIT * 100}%` }} />
                <span className="absolute inset-y-0 w-px border-l border-dashed border-sell/45" style={{ left: `${SPLIT * 100}%` }} />
              </>
            )}
            {ticks.map((t) => (
              <span key={t} className="absolute inset-y-0 w-px bg-line/40" style={{ left: pct(t) }} />
            ))}
            {sellTicks.map((t) => (
              <span key={`s${t}`} className="absolute inset-y-0 w-px bg-sell/15" style={{ left: pct(t) }} />
            ))}
            <span className="absolute inset-y-0 w-0.5 bg-gradient-to-b from-accent-a/70 to-accent-b/30" style={{ left: 0 }} />
          </div>
          <div className="space-y-1">
            {lane("dev", { name: d.devWalletId ? label(d.devWalletId) : "Sin wallet dev", sub: "dev · creación", tone: "dev", children: marker({ at: 0, l: toLamports(d.devBuy), tone: "dev", text: `T+0 · ${fmtLamports(toLamports(d.devBuy), 3)}` }) })}
            {bundle.map((id, i) => lane(`b-${id}`, { name: label(id), sub: "bundle · atómico", tone: "bundle", children: marker({ at: 0, l: bAmounts[i], tone: "bundle", id, text: `T+0 · ${fmtLamports(bAmounts[i], 3)} · atómico` }) }))}
            {plan.map((id, i) => lane(`s-${id}`, { name: label(id), sub: `snipe ${i + 1}${pro ? ` · +${fmtMs(delayOf(d, id) || 0)}` : ""}`, tone: "snipe", children: marker({ at: cum[i], l: sAmounts[i], tone: "snipe", i, id, text: `${pro ? "" : "≈ "}T+${fmtMs(cum[i])} · ${fmtLamports(sAmounts[i], 3)}` }) }))}
          </div>
        </div>
        {sc.split && (
          <div aria-hidden className="relative ml-[162px] h-4">
            <span className="telemetry absolute text-[9px] text-faint" style={{ left: 0 }}>
              compras
            </span>
            <span className="telemetry absolute text-[9px] text-sell/80" style={{ left: `calc(${SPLIT * 100}% + 8px)` }}>
              ventas · otra escala
            </span>
          </div>
        )}
        {buys && plan.length === 0 && bundle.length === 0 && <p className="py-3 text-center text-[12.5px] text-muted">Aún no hay wallets en el bundle ni en el snipe. Asígnalas en el paso Wallets.</p>}
      </div>

      {buys && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line bg-surface-2/30 px-4 py-2.5 text-[11.5px] text-muted">
          <span>
            Primera compra del snipe: <span className="num text-fg">{plan.length ? `T+${fmtMs(cum[0])}` : "—"}</span>
          </span>
          <span>
            Última: <span className="num text-fg">{plan.length ? `T+${fmtMs(cum.at(-1)!)}` : "—"}</span>
          </span>
          {sellTimes.length > 0 && (
            <span>
              Ventas por tiempo: <span className="num text-sell">{sellTimes.length === 1 ? `T+${fmtAfter(sellTimes[0])}` : `${sellTimes.length} · de T+${fmtAfter(sellTimes[0])} a T+${fmtAfter(sellTimes.at(-1)!)}`}</span>
            </span>
          )}
          {mcSells.size > 0 && (
            <span>
              Por market cap: <span className="num text-sell">{[...mcSells.values()].map((m) => m.mcUsd).sort((a, b) => a - b).map(fmtMc).join(" · ")}</span>
            </span>
          )}
          {pro && minGap > 0 && plan.some((id, i) => i > 0 && (delayOf(d, id) || 0) < minGap) && (
            <span className="text-warn">
              Tu RPC admite {sendPerSec} envío{sendPerSec === 1 ? "" : "s"}/s: entre dos compras habrá al menos {fmtMs(minGap)}.
            </span>
          )}
          <span className="ml-auto text-faint">T+0 = la creación entra en un bloque. Las confirmaciones no frenan la siguiente compra.</span>
        </div>
      )}
    </section>
  );
}
