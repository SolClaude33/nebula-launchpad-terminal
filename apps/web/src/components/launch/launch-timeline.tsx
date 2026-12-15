"use client";

// Línea de tiempo del lanzamiento, como un calendario: una pista por wallet y, en ella, UN bloque de color que va
// desde su compra hasta su venta (lo que esa wallet aguanta el token). A la izquierda del bloque, lo que compra y
// cuándo; a la derecha, cuánto vende y cuándo. El color es el del papel: violeta el dev, menta el bundle, verde el
// snipe; hacia la venta el bloque pasa al rojo. Sin venta, el bloque se desvanece hacia la derecha («mantiene»).
// T+0 = la creación con el dev buy (y el bundle, que entra atómico en el mismo envío). El snipe compra después:
// en Pro, con la espera fija de cada wallet contada desde que SALE la compra anterior (se arrastra el extremo
// izquierdo del bloque o se ajusta con las flechas); en Quick, una tras otra (tiempos orientativos, no se arrastran).
// Las ventas por tiempo van a una hora fija desde T+0 (se arrastra el extremo derecho). Como suelen caer mucho
// después que las compras, el eje se parte en dos tramos con escalas distintas: «compras» (milisegundos) y «ventas»
// (segundos o minutos). Las ventas por market cap no tienen hora: el bloque llega hasta la columna de la derecha.
// Las ventas se programan aquí mismo, wallet por wallet: la columna «Venta» de cada pista tiene «+ Venta», que abre
// su editor (porcentaje y disparador: por tiempo o por market cap). Cada wallet lleva la suya, distinta de las demás.
// La dev también puede llevar una (Nicol, 2026-11-12): su pista tiene su «+ Venta» y su final arrastrable, y nunca
// viene activada por defecto.
// «Reproducir» recorre la pista con un cabezal y enciende cada compra y cada venta al llegar a su momento.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { GripVertical, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { MAX_DELAY_MS, MAX_SELL_MS, QUICK_GAP_MS, bundleAmounts, buysAfterCreate, delayOf, delayTimeline, fmtAfter, fmtMc, fmtMs, patchSell, planAmounts, sellOf, sellOk, sellRaw, toLamports, useDraft, type SellDraft } from "@/lib/draft";
import { useChain } from "@/lib/chain";
import { useLaunchData } from "./use-launch-data";

const STEP_MS = 50;
/** Parte del ancho que ocupa el tramo de compras cuando hay ventas más allá. */
const SPLIT = 0.5;
/** Lo que tarda «Reproducir» en recorrer la pista (ms); igual que la animación `.tl-head`. */
const PLAY_MS = 3200;
/** Ancho mínimo del bloque (px), igual que `.tl-block`: lo justo para leer la compra. */
const MIN_BLOCK = 96;
/** A partir de este ancho (px) la venta cabe dentro del bloque, junto a la compra; por debajo va a su derecha. */
const BOTH_INSIDE = 250;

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
  if (ms < 1000) return `+${ms} ms`;
  if (ms < 60_000) return `+${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: ms % 1000 ? 1 : 0 })} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `+${m}:${String(s).padStart(2, "0")}`;
};
/** Momento, corto: 850 ms · 2,5 s · 1m 30s. */
const short = (ms: number) => {
  if (ms < 60_000) return fmtAfter(ms);
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m}m ${s}s` : `${m} min`;
};
const solText = (l: bigint) => `${(Number(l) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 3 })} SOL`;

type Scale = { buyEnd: number; sellEnd: number; split: boolean; sellUnit: number };
type Tone = "dev" | "bundle" | "snipe";

/** El color de cada papel (el mismo en la tarjeta de la wallet, su bloque y la leyenda). */
const TONE: Record<Tone, { color: string; name: string }> = {
  dev: { color: "var(--c-purple)", name: "Dev" },
  bundle: { color: "var(--c-mint)", name: "Bundle" },
  snipe: { color: "var(--c-green)", name: "Snipe" },
};

/**
 * `fill` (Parámetros y Revisar): pistas de alto fijo (56 px), sin estirarse. La línea de tiempo mide lo que piden sus
 * wallets hasta el alto que le deja su contenedor (flex) y, a partir de ahí, las pistas hacen scroll propio con el
 * eje fijo arriba (dentro del mismo contenedor, para que ambos midan lo mismo con o sin barra de scroll). Lo que
 * sobra debajo lo usa quien la contiene (el gráfico del plan, `PlanStack`). `switcher`: el selector de vistas.
 */
export function LaunchTimeline({ readOnly = false, fill = false, switcher }: { readOnly?: boolean; fill?: boolean; switcher?: ReactNode }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const { byId } = useLaunchData();
  const sendPerSec = useChain((s) => s.status?.sendPerSec ?? 0);
  const track = useRef<HTMLDivElement>(null);
  /** Ancho de la pista en px: decide si la venta cabe dentro del bloque. */
  const [trackW, setTrackW] = useState(0);
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTrackW(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [drag, setDrag] = useState<string | null>(null);
  const [frozen, setFrozen] = useState<Scale | null>(null);
  /** Wallet cuya venta se está editando (su editor se abre bajo la pista). */
  const [edit, setEdit] = useState<string | null>(null);
  /** Reproducción en curso (0 = parada): cada pulsación la reinicia con una clave nueva. */
  const [play, setPlay] = useState(0);
  const playTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playCount = useRef(0);
  useEffect(() => () => void (playTimer.current && clearTimeout(playTimer.current)), []);
  const startPlay = () => {
    const n = ++playCount.current;
    setPlay(n);
    if (playTimer.current) clearTimeout(playTimer.current);
    playTimer.current = setTimeout(() => setPlay((p) => (p === n ? 0 : p)), PLAY_MS + 1000);
  };
  const pro = d.launchMode === "pro";
  const buys = buysAfterCreate(d);
  const bundle = buys ? (d.bundle ?? []) : [];
  const plan = buys ? d.plan : [];
  const bAmounts = bundleAmounts(d);
  const sAmounts = planAmounts(d);
  const cum = pro ? delayTimeline(d) : plan.map((_, i) => (i + 1) * QUICK_GAP_MS);
  // por tiempo: tienen sitio en el eje; por market cap: no tienen hora, van en la columna de la derecha
  const valid = [...(d.devWalletId ? [d.devWalletId] : []), ...bundle, ...plan].flatMap((id) => {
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
  const msAtPx = (px: number, width: number) => {
    const f = Math.max(0, Math.min(1, px / width));
    if (!sc.split) return f * sc.buyEnd;
    return f <= SPLIT ? (f / SPLIT) * sc.buyEnd : sc.buyEnd + ((f - SPLIT) / (1 - SPLIT)) * (sc.sellEnd - sc.buyEnd);
  };

  /** Destello cuando el cabezal de «Reproducir» llega a un momento (`null`: sin hora, al final del recorrido). */
  const flash = (ms: number | null) => play > 0 && <span key={play} aria-hidden className="tl-flash" style={{ animationDelay: `${Math.round((ms === null ? 1 : x(ms)) * PLAY_MS)}ms` }} />;
  const label = (id: string) => byId.get(id)?.label ?? "N/D";
  const minGap = sendPerSec > 0 ? Math.ceil(1000 / sendPerSec) : 0;

  const buyUnit = sc.buyEnd <= 4000 ? 500 : sc.buyEnd <= 12000 ? 1000 : 2000;
  const ticks: number[] = [];
  // con el eje partido, la última marca de compras deja sitio al corte
  for (let t = 0; t <= sc.buyEnd - (sc.split ? buyUnit : 0); t += buyUnit * (sc.split && sc.buyEnd / buyUnit > 5 ? 2 : 1)) ticks.push(t);
  const sellTicks: number[] = [];
  // múltiplos redondos de la unidad (5 s, 10 s…), dejando sitio junto al corte
  if (sc.split) for (let t = (Math.floor(sc.buyEnd / sc.sellUnit) + 1) * sc.sellUnit; t <= sc.sellEnd; t += sc.sellUnit) if (x(t) - SPLIT > 0.06) sellTicks.push(t);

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
    set(patchSell(cur, id, { ms: String(ms) }));
  };
  /** Arrastre relativo: el extremo se mueve lo que se mueve el puntero. */
  const dragWith = (key: string, at: number, apply: (ms: number) => void) => (e: React.PointerEvent) => {
    if (readOnly || !track.current) return;
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    el.focus();
    const r = track.current.getBoundingClientRect();
    const startPx = x(at) * r.width;
    const startX = e.clientX;
    setDrag(key);
    setFrozen(sc);
    const move = (ev: PointerEvent) => apply(msAtPx(startPx + ev.clientX - startX, r.width));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      setDrag(null);
      setFrozen(null);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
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

  const hasMc = mcSells.size > 0;
  // Columna de la derecha: editable, siempre que haya wallets que puedan vender (la dev incluida); en solo lectura, si hay ventas por market cap
  const hasCol = readOnly ? hasMc : (d.devWalletId ? 1 : 0) + bundle.length + plan.length > 0;
  const setSell = (id: string, p: Partial<SellDraft>) => set(patchSell(useDraft.getState().draft, id, p));
  const GRID = `grid ${hasCol ? "grid-cols-[158px_minmax(0,1fr)_150px] xl:grid-cols-[200px_minmax(0,1fr)_168px]" : "grid-cols-[158px_minmax(0,1fr)] xl:grid-cols-[200px_minmax(0,1fr)]"}`;

  const mcPill = "relative flex h-[26px] w-full items-center justify-center gap-1 overflow-hidden rounded-full bg-[var(--sell-soft)] px-2 text-[12px] whitespace-nowrap text-sell tabular-nums";

  /** Editor de la venta de una wallet, bajo su pista: porcentaje y disparador (tiempo o market cap). */
  const sellEditor = (id: string, name: string) => {
    const raw = sellRaw(d, id);
    const s = sellOf(d, id);
    if (!raw?.on || !s) return null;
    const byTime = s.kind === "time";
    const bad = Number.isNaN(s.pct) ? "el porcentaje va de 1 a 100" : byTime ? (Number.isNaN(s.afterMs) ? `de ${fmtMs(s.minMs)} a ${fmtMs(MAX_SELL_MS)}` : null) : Number.isNaN(s.mcUsd) ? "en miles de USD (50 = 50K)" : null;
    return (
      <div className="relative flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 bg-[color-mix(in_oklab,var(--sell)_6%,var(--surface-1))] px-4 py-2.5 text-[12.5px] text-muted">
        <span className="font-semibold text-sell">Venta de {name}</span>
        <span>vende el</span>
        <span className="relative">
          <input aria-label={`Porcentaje que vende ${name}`} inputMode="decimal" value={raw.pct ?? ""} onChange={(e) => setSell(id, { pct: e.target.value })} aria-invalid={Number.isNaN(s.pct)} className="field num h-8 w-[64px] pr-5 pl-1.5 text-right text-[12.5px]" />
          <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 text-[10.5px] text-faint">%</span>
        </span>
        <span role="radiogroup" aria-label={`Cuándo vende ${name}`} className="seg h-8">
          <button type="button" role="radio" aria-checked={byTime} onClick={() => setSell(id, { by: "time" })} className="px-2.5 text-[12px]">
            Por tiempo
          </button>
          <button type="button" role="radio" aria-checked={!byTime} onClick={() => setSell(id, { by: "mc" })} className="px-2.5 text-[12px]">
            Por market cap
          </button>
        </span>
        {byTime ? (
          <>
            <span>a los</span>
            <span className="relative">
              <input aria-label={`Milisegundos desde la creación hasta la venta de ${name}`} inputMode="numeric" value={raw.ms ?? ""} onChange={(e) => setSell(id, { ms: e.target.value })} aria-invalid={Number.isNaN(s.afterMs)} className="field num h-8 w-[96px] pr-7 text-right text-[12.5px]" />
              <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">ms</span>
            </span>
            <span>desde la creación</span>
          </>
        ) : (
          <>
            <span>cuando el market cap llegue a</span>
            <span className="relative">
              <input aria-label={`Market cap, en miles de USD, al que vende ${name}`} inputMode="decimal" value={raw.mcK ?? ""} onChange={(e) => setSell(id, { mcK: e.target.value })} aria-invalid={Number.isNaN(s.mcUsd)} className="field num h-8 w-[88px] pr-7 text-right text-[12.5px]" />
              <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">K$</span>
            </span>
          </>
        )}
        <span className={`num text-[12px] ${bad ? "text-sell" : "text-fg"}`}>{bad ?? (s.kind === "time" ? `= T+${fmtAfter(s.afterMs)}` : `= ${fmtMc(s.mcUsd)}`)}</span>
        <span className="ml-auto flex gap-1.5">
          <button
            type="button"
            onClick={() => {
              setSell(id, { on: false });
              setEdit(null);
            }}
            className="btn btn-ghost h-8 gap-1.5 px-2.5 text-[12px] text-sell"
          >
            <Trash2 className="size-3.5" aria-hidden /> Quitar venta
          </button>
          <button type="button" onClick={() => setEdit(null)} className="btn h-8 px-3.5 text-[12px]">
            Listo
          </button>
        </span>
      </div>
    );
  };

  /** Una pista: la tarjeta de la wallet, su bloque (de la compra a la venta) y la columna de la venta. */
  const lane = ({ key, name, sub, tone, badge, id, buyAt, amount, i, approx }: { key: string; name: string; sub: string; tone: Tone; badge: string; id?: string; buyAt: number; amount: bigint; i?: number; approx?: boolean }) => {
    const sell = id ? sells.get(id) : undefined;
    const mc = id ? mcSells.get(id) : undefined;
    const on = !!(id && sellRaw(d, id)?.on);
    const open = !!id && edit === id;
    const toggle = () => setEdit(open ? null : (id ?? null));
    const color = TONE[tone].color;
    const draggable = tone === "snipe" && pro && i !== undefined && !!id && !readOnly;
    const startX = x(buyAt);
    const endX = sell ? x(sell.afterMs) : 1;
    // el bloque nunca mide menos que MIN_BLOCK ni se sale de la pista
    const leftPx = trackW ? Math.min(startX * trackW, trackW - MIN_BLOCK) : 0;
    const widthPx = trackW ? Math.max(MIN_BLOCK, endX * trackW - leftPx) : 0;
    const sellInside = !!sell && (!trackW || widthPx >= BOTH_INSIDE);
    const when = buyAt === 0 ? "T+0" : `${approx ? "≈ " : ""}T+${short(buyAt)}`;

    const buyBody = (
      <>
        {draggable && <GripVertical className="size-3.5 shrink-0 opacity-50" aria-hidden />}
        <span className="min-w-0">
          <span className="block truncate text-[13.5px] leading-[1.15] font-semibold text-fg">{solText(amount)}</span>
          <span className="block truncate text-[11.5px] leading-[1.25] font-medium" style={{ color }}>
            compra · {when}
          </span>
        </span>
      </>
    );
    const buyCls = "relative z-[1] flex h-full min-w-0 items-center gap-1.5 pr-2 pl-2.5 text-left";
    const buyEl =
      draggable && id && i !== undefined ? (
        <button
          type="button"
          role="slider"
          aria-label={`Momento de la compra de ${label(id)}`}
          aria-valuemin={0}
          aria-valuemax={MAX_DELAY_MS}
          aria-valuenow={delayOf(d, id) || 0}
          aria-valuetext={`espera ${fmtMs(delayOf(d, id) || 0)}, sale en T+${fmtMs(buyAt)}`}
          onPointerDown={dragWith(id, buyAt, (ms) => setAt(i, ms))}
          onKeyDown={onKey(i)}
          className={`${buyCls} cursor-ew-resize touch-none rounded-l-[7px] hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--c-green)]`}
        >
          {buyBody}
        </button>
      ) : (
        <span className={buyCls}>{buyBody}</span>
      );

    const sellBody = sell && (
      <>
        <span className="min-w-0 text-right">
          <span className="block truncate text-[13.5px] leading-[1.15] font-semibold text-sell">vende {sell.pct.toLocaleString("es-ES")} %</span>
          <span className="block truncate text-[11.5px] leading-[1.25] text-muted">a los {short(sell.afterMs)}</span>
        </span>
        {!readOnly && <GripVertical className="size-3.5 shrink-0 text-sell opacity-60" aria-hidden />}
        {flash(sell.afterMs)}
      </>
    );
    const sellCls = "relative z-[1] flex h-full min-w-0 items-center justify-end gap-1.5 pr-2 pl-2.5";
    const sellEl =
      sell && id ? (
        readOnly ? (
          <span className={sellCls}>{sellBody}</span>
        ) : (
          <button
            type="button"
            role="slider"
            aria-label={`Momento de la venta de ${label(id)}`}
            aria-valuemin={0}
            aria-valuemax={MAX_SELL_MS}
            aria-valuenow={sell.afterMs}
            aria-valuetext={`vende el ${sell.pct} % en T+${fmtAfter(sell.afterMs)}`}
            onPointerDown={dragWith(`sell:${id}`, sell.afterMs, (ms) => setSellAt(id, ms))}
            onKeyDown={onSellKey(id)}
            className={`${sellCls} cursor-ew-resize touch-none rounded-r-[7px] hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-sell`}
          >
            {sellBody}
          </button>
        )
      ) : null;

    return (
      <Fragment key={key}>
        <div className={GRID}>
          <div className="flex min-w-0 items-center gap-2.5 py-1 pr-3 pl-4">
            <span aria-hidden className="tile role-badge size-[28px] text-[11px] font-bold" style={{ "--tc": color } as React.CSSProperties}>
              {badge}
            </span>
            <div className="min-w-0">
              <p className="truncate text-[13.5px] leading-tight font-medium">{name}</p>
              <p className="truncate text-[11.5px] leading-tight text-muted">{sub}</p>
            </div>
          </div>
          <div className="tl-track relative">
            <div
              className={`tl-block ${drag === id || drag === `sell:${id}` ? "z-[4] shadow-[0_0_0_2px_color-mix(in_oklab,var(--tc)_45%,transparent)]" : "z-[2]"}`}
              data-end={sell ? "sell" : mc ? "mc" : "open"}
              style={{ left: trackW ? leftPx : pct(buyAt), width: trackW ? widthPx : undefined, right: trackW ? undefined : sell ? `${(1 - endX) * 100}%` : 0, "--tc": color } as React.CSSProperties}
            >
              {buyEl}
              {flash(buyAt)}
              {sell && sellInside && <span className="ml-auto flex h-full min-w-0">{sellEl}</span>}
              {!sell && id && <span className="relative z-[1] ml-auto shrink-0 pr-3 text-[11.5px] text-faint">{mc ? `hasta ${fmtMc(mc.mcUsd)}` : "mantiene"}</span>}
            </div>
            {/* bloque estrecho: la venta va justo a su derecha */}
            {sell && !sellInside && (
              <div className="absolute inset-y-2 z-[3] flex items-center" style={{ left: leftPx + widthPx + 4 }}>
                {sellEl}
              </div>
            )}
          </div>
          {hasCol && (
            <div className="relative flex items-center justify-center px-2">
              {readOnly ? (
                mc ? (
                  <span className={mcPill}>
                    <span className="font-semibold">vende {mc.pct.toLocaleString("es-ES")} %</span>
                    <span>· {fmtMc(mc.mcUsd)}</span>
                    {flash(null)}
                  </span>
                ) : (
                  <span aria-hidden className="text-[11px] text-faint">
                    N/D
                  </span>
                )
              ) : !id ? (
                <span aria-hidden className="text-[11px] text-faint">
                  N/D
                </span>
              ) : mc ? (
                <button type="button" onClick={toggle} aria-expanded={open} title="Editar la venta de esta wallet" className={`${mcPill} transition-colors hover:bg-[color-mix(in_oklab,var(--sell)_26%,transparent)]`}>
                  <span className="font-semibold">vende {mc.pct.toLocaleString("es-ES")} %</span>
                  <span>· {fmtMc(mc.mcUsd)}</span>
                  {flash(null)}
                </button>
              ) : on ? (
                <button type="button" onClick={toggle} aria-expanded={open} aria-label={`Editar la venta de ${name}`} className={`flex h-[26px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors ${sell ? "text-sell hover:bg-[var(--sell-soft)]" : "bg-[var(--warn-soft)] text-warn"}`}>
                  <Pencil className="size-3" aria-hidden /> {sell ? "Editar venta" : "Revisar venta"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSell(id, { on: true });
                    setEdit(id);
                  }}
                  aria-label={`Programar la venta de ${name}`}
                  className="flex h-[26px] items-center gap-1 rounded-full bg-fill px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-[var(--sell-soft)] hover:text-sell"
                >
                  <Plus className="size-3.5" aria-hidden /> Venta
                </button>
              )}
            </div>
          )}
        </div>
        {!readOnly && open && id && sellEditor(id, name)}
      </Fragment>
    );
  };

  const sellTimes = [...sells.values()].map((s) => s.afterMs).sort((a, b) => a - b);
  const lanes = [
    lane({ key: "dev", id: d.devWalletId || undefined, name: d.devWalletId ? label(d.devWalletId) : "Sin wallet dev", sub: "Dev · crea el token", tone: "dev", badge: "D", buyAt: 0, amount: toLamports(d.devBuy) }),
    ...bundle.map((id, i) => lane({ key: `b-${id}`, id, name: label(id), sub: `Bundle ${i + 1} · mismo bloque`, tone: "bundle", badge: `B${i + 1}`, buyAt: 0, amount: bAmounts[i] })),
    ...plan.map((id, i) => lane({ key: `s-${id}`, id, name: label(id), sub: `Snipe ${i + 1}${pro ? ` · espera ${fmtMs(delayOf(d, id) || 0)}` : ""}`, tone: "snipe", badge: `S${i + 1}`, buyAt: cum[i], amount: sAmounts[i], i, approx: !pro })),
  ];
  const titleId = readOnly ? "timeline-title-ro" : "timeline-title";
  const legend = [...(["dev", "bundle", "snipe"] as const).map((t) => ({ name: TONE[t].name, color: TONE[t].color })), { name: "Venta", color: "var(--sell)" }];

  return (
    <section aria-labelledby={titleId} className={`isle ${fill ? "tl-compact flex min-h-[290px] flex-col" : ""}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
        <h3 id={titleId} className="text-[15px] font-semibold tracking-[-0.015em]">
          Línea de tiempo
        </h3>
        {switcher}
        {!readOnly && (
          <span className="text-[12.5px] text-muted">
            {!buys ? "Manual: solo la creación con el dev buy. «+ Venta» programa la venta de la dev." : pro ? "Arrastra el inicio de un bloque para mover su compra y el final para mover su venta (o ← →)." : "En Quick las compras salen una tras otra (tiempos orientativos). «+ Venta» programa la venta de esa wallet."}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3 text-[12px] text-muted">
          {legend.map((l) => (
            <span key={l.name} className="flex items-center gap-1.5">
              <span aria-hidden className="size-2.5 rounded-[3px]" style={{ background: l.color }} /> {l.name}
            </span>
          ))}
          <button type="button" onClick={startPlay} className="btn h-8 gap-1.5 px-3 text-[12.5px]" title="Recorre la secuencia de izquierda a derecha: cada compra y cada venta se enciende en su momento">
            <Play className="size-3.5" aria-hidden /> Reproducir
          </button>
        </span>
      </div>

      <div className={fill ? "scroll-thin relative flex min-h-[180px] shrink flex-col overflow-y-auto" : ""}>
        {/* Eje: tramo de compras y, si hay ventas más allá, tramo de ventas con otra escala */}
        <div className={`${GRID} ${fill ? "sticky top-0 z-[6] shrink-0 bg-[var(--surface-1)]" : ""}`}>
          <p className="flex items-end px-4 pb-1.5 text-[11px] font-semibold text-faint">Wallet</p>
          <div ref={track} className="relative h-10 border-b border-line-strong">
            {play > 0 && <span key={play} aria-hidden className="tl-head" />}
            <span className="absolute top-1.5 left-2 text-[11px] font-semibold text-faint">Compras{sc.split ? "" : " · desde la creación"}</span>
            {sc.split && (
              <>
                <span aria-hidden className="absolute inset-y-0 border-l border-dashed border-line-strong" style={{ left: `${SPLIT * 100}%` }} />
                <span className="absolute top-1.5 text-[11px] font-semibold text-sell" style={{ left: `calc(${SPLIT * 100}% + 8px)` }}>
                  Ventas · otra escala
                </span>
              </>
            )}
            {[...ticks, ...sellTicks].map((t) => (
              <span key={`tick${t}`} aria-hidden className="absolute bottom-0 h-1 w-px bg-fg/30" style={{ left: pct(t) }} />
            ))}
            {ticks.map((t) => (
              <span key={t} className={`num absolute bottom-1 text-[11px] whitespace-nowrap ${t === 0 ? "pl-2 font-semibold text-fg" : "-translate-x-1/2 text-faint"}`} style={{ left: pct(t) }}>
                {tick(t)}
              </span>
            ))}
            {sellTicks.map((t) => (
              <span key={`s${t}`} className={`num absolute bottom-1 text-[11px] whitespace-nowrap text-sell ${t === sc.sellEnd ? "-translate-x-full pr-1.5" : "-translate-x-1/2"}`} style={{ left: pct(t) }}>
                {tick(t)}
              </span>
            ))}
          </div>
          {hasCol && <p className="flex items-end justify-center pb-1.5 text-[11px] font-semibold text-faint">{readOnly ? "Por market cap" : "Venta de cada wallet"}</p>}
        </div>

        <div className="relative">
          {/* Cabezal y cambio de escala entre compras y ventas */}
          <div aria-hidden className={`${GRID} pointer-events-none absolute inset-0`}>
            <span />
            <span className="relative">
              {play > 0 && <span key={play} className="tl-head" />}
              {sc.split && (
                <>
                  <span className="absolute inset-y-0 right-0 bg-[color-mix(in_oklab,var(--sell)_3%,transparent)]" style={{ left: `${SPLIT * 100}%` }} />
                  <span className="absolute inset-y-0 border-l border-dashed border-line-strong" style={{ left: `${SPLIT * 100}%` }} />
                </>
              )}
            </span>
          </div>
          <div className="relative">
            {lanes}
            {buys && plan.length === 0 && bundle.length === 0 && <p className="shrink-0 px-4 py-3 text-center text-[13px] text-muted">Aún no hay wallets en el bundle ni en el snipe. Asígnalas en el paso Wallets.</p>}
          </div>
        </div>
      </div>

      {buys && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2.5 text-[12px] text-muted">
          <span>
            Primera compra del snipe: <span className="num text-fg">{plan.length ? `T+${fmtMs(cum[0])}` : "N/D"}</span>
          </span>
          <span>
            Última: <span className="num text-fg">{plan.length ? `T+${fmtMs(cum.at(-1)!)}` : "N/D"}</span>
          </span>
          {sellTimes.length > 0 && (
            <span>
              Ventas por tiempo: <span className="num text-sell">{sellTimes.length === 1 ? `T+${fmtAfter(sellTimes[0])}` : `${sellTimes.length} · de T+${fmtAfter(sellTimes[0])} a T+${fmtAfter(sellTimes.at(-1)!)}`}</span>
            </span>
          )}
          {hasMc && (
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
