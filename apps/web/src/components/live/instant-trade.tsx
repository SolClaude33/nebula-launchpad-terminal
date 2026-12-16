"use client";

// Instant Trade: panel flotante y sencillo (como la referencia de Nicol). Compra con los montos del Live en cada
// wallet de la selección, vende un % de cada una, vende un % de la dev, «Vender dev» (100 % de la dev) y «Nuke all»
// (100 % de todas las wallets propias con tokens, dev incluida). Los dos últimos piden un segundo clic. Con Espacio
// pulsado, Q W E R compran y A S D F venden (REQ-LIVE-004); sin Espacio ninguna tecla opera.
import { useCallback, useEffect, useRef, useState } from "react";
import { GripHorizontal, Minus, SlidersHorizontal, Zap } from "lucide-react";
import { lamToSol, useLive } from "@/lib/live";
import { runOrder, useWalletPicker } from "@/lib/trade";
import { fmtSol } from "@/lib/format";
import { LiveNumber } from "@/components/live-number";
import { useJitoTip } from "@/lib/chain";
import { uiZoom } from "@/lib/ui-zoom";
import { useSession } from "@/lib/session";
import { userKey } from "@/lib/local-prefs";
import { BUY_SLIP, SELL_SLIP, presetLamports, useBuyPresets } from "@/lib/live-presets";

type Layout = "qwerty" | "azerty" | "qwertz";
const KEYS: Record<Layout, { buy: string[]; sell: string[] }> = {
  qwerty: { buy: ["Q", "W", "E", "R"], sell: ["A", "S", "D", "F"] },
  azerty: { buy: ["A", "Z", "E", "R"], sell: ["Q", "S", "D", "F"] },
  qwertz: { buy: ["Q", "W", "E", "R"], sell: ["A", "S", "D", "F"] },
};
const SELL_PCTS = [25, 50, 75, 100];
const DEV_PCTS = [25, 50, 75];
/** Tiempo para el segundo clic de «Vender dev» y «Nuke all». */
const CONFIRM_MS = 3000;
// Por cuenta (`userKey`): quien entra en este navegador no hereda el teclado ni la posición de otra persona
const STORE = "instant.v2";

type Prefs = { x: number; y: number; opacity: number; blur: number; layout: Layout; min: boolean };
const DEFAULTS: Prefs = { x: -1, y: -1, opacity: 0.82, blur: 18, layout: "qwerty", min: true };
type Action = { kind: "buy"; i: number } | { kind: "sell"; i: number } | { kind: "dev"; pct: number } | { kind: "nuke" };
const keyOf = (a: Action) => (a.kind === "buy" || a.kind === "sell" ? `${a.kind}-${a.i}` : a.kind === "dev" ? `dev-${a.pct}` : "nuke");

export function InstantTrade() {
  const ref = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState<Prefs>(DEFAULTS);
  const [armed, setArmed] = useState(false);
  const [settings, setSettings] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const presets = useBuyPresets((x) => x.values);
  const loadPresets = useBuyPresets((x) => x.load);
  const { folders, scope, setScope, selected, pickedCount } = useWalletPicker("nebula.instant.scope");
  const position = useLive((s) => s.position);
  const info = useLive((s) => s.info);
  const ready = !!info && !!position;
  const wallets = useLive((s) => s.wallets);
  // Todas las wallets propias con su saldo de este token; la dev de este mint es la wallet creadora (`info.creator`,
  // la misma regla que el filtro «Dev» del feed)
  const posBy = new Map((position?.items ?? []).map((p) => [p.walletId, p]));
  const own = wallets.map((w) => ({ ...w, tokens: BigInt(posBy.get(w.id)?.tokens ?? "0") }));
  const allHolding = own.filter((w) => w.tokens > 0n);
  const devHolding = allHolding.filter((w) => w.address === info?.creator);
  // P&L en vivo de la selección: valor actual menos coste base de los trades propios indexados
  const ids = new Set(selected.map((w) => w.id));
  const rows = (position?.items ?? []).filter((p) => ids.has(p.walletId));
  const pnl = lamToSol(rows.reduce((a, p) => a + p.valueLamports - p.costLamports, 0));
  const holding = selected.filter((w) => w.tokens > 0n).length;
  const blocked = info?.venue === "migrating";
  const tip = useJitoTip();
  const uid = useSession((s) => s.status?.user.id);
  const storeKey = userKey(uid, STORE);
  useEffect(() => loadPresets(uid), [loadPresets, uid]);

  // Cargar las preferencias de esta cuenta guardadas en este navegador
  useEffect(() => {
    if (!storeKey) return;
    try {
      const raw = localStorage.getItem(storeKey);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local leída tras montar para no romper la hidratación
      setPrefs(raw ? { ...DEFAULTS, ...JSON.parse(raw) } : DEFAULTS);
    } catch {}
  }, [storeKey]);
  const save = useCallback(
    (p: Partial<Prefs>) => {
      setPrefs((prev) => {
        const next = { ...prev, ...p };
        if (storeKey)
          try {
            localStorage.setItem(storeKey, JSON.stringify(next));
          } catch {}
        return next;
      });
    },
    [storeKey],
  );

  const clamp = useCallback((x: number, y: number, min = false) => {
    const el = ref.current;
    const w = el?.offsetWidth ?? 320;
    // aún sin montar: el alto del panel minimizado o desplegado
    const h = el?.offsetHeight ?? (min ? 42 : 380);
    const z = uiZoom();
    return { x: Math.max(8, Math.min(window.innerWidth / z - w - 8, x)), y: Math.max(8, Math.min(window.innerHeight / z - h - 8, y)) };
  }, []);

  // Posición inicial y re-encaje al cambiar el tamaño de ventana
  useEffect(() => {
    const fit = () => {
      setPrefs((p) => {
        // Por defecto: esquina inferior derecha de la zona del gráfico, sin tapar el ticket.
        const z = uiZoom();
        const rightCol = document.querySelector<HTMLElement>('aside[aria-label="Operar"]')?.offsetWidth ?? 320;
        // por defecto: esquina inferior derecha del gráfico, justo encima de las pestañas (no tapa la tabla ni el feed)
        const sepTop = document.querySelector('[role="separator"][aria-label^="Redimensionar"]')?.getBoundingClientRect().top;
        const floor = sepTop !== undefined ? sepTop / z : window.innerHeight / z - 28;
        const base = p.x < 0 ? { x: window.innerWidth / z - rightCol - 320 - 72, y: floor - (p.min ? 42 : 380) - 34 } : { x: p.x, y: p.y };
        return { ...p, ...clamp(base.x, base.y, p.min) };
      });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [clamp, prefs.min]);

  // Arrastrar desde la barra
  const onDragStart = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button,select,input")) return;
    const z = uiZoom();
    const sx = e.clientX / z - prefs.x;
    const sy = e.clientY / z - prefs.y;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setPrefs((p) => ({ ...p, ...clamp(ev.clientX / z - sx, ev.clientY / z - sy) }));
    const up = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      save(clamp(ev.clientX / z - sx, ev.clientY / z - sy));
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const fire = useCallback(
    async (a: Action) => {
      if (pending || blocked) return;
      let req: Parameters<typeof runOrder>[0];
      if (a.kind === "buy") {
        const lamports = presetLamports(presets[a.i]);
        const ids = selected.map((w) => w.id);
        if (!ids.length || !Number.isFinite(lamports)) return;
        req = { side: "buy", walletIds: ids, lamportsEach: String(lamports), slippagePct: BUY_SLIP };
      } else {
        const from = a.kind === "sell" ? selected : a.kind === "dev" ? devHolding : allHolding;
        const ids = from.filter((w) => w.tokens > 0n).map((w) => w.id);
        if (!ids.length) return;
        req = { side: "sell", walletIds: ids, pct: a.kind === "sell" ? SELL_PCTS[a.i] : a.kind === "dev" ? a.pct : 100, slippagePct: SELL_SLIP };
      }
      setConfirm(null);
      setPending(keyOf(a));
      await runOrder(req, "instant");
      setPending(null);
    },
    [pending, blocked, presets, selected, devHolding, allHolding],
  );
  /** «Vender dev» y «Nuke all»: el primer clic arma, el segundo (en 3 s) envía. */
  const twoStep = (a: Action) => {
    const k = keyOf(a);
    if (confirm === k) return void fire(a);
    setConfirm(k);
  };
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(null), CONFIRM_MS);
    return () => clearTimeout(t);
  }, [confirm]);

  // Atajos: mantener Espacio arma el teclado (REQ-LIVE-004)
  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.closest("input,textarea,select,[contenteditable=true]") !== null);
    const down = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (!e.repeat) setArmed(true);
        return;
      }
      if (!armed || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toUpperCase();
      const map = KEYS[prefs.layout];
      const b = map.buy.indexOf(k);
      const s = map.sell.indexOf(k);
      if (b >= 0) {
        e.preventDefault();
        fire({ kind: "buy", i: b });
      } else if (s >= 0) {
        e.preventDefault();
        fire({ kind: "sell", i: s });
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") setArmed(false);
    };
    const blur = () => setArmed(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, [armed, fire, prefs.layout]);

  if (!ready || prefs.x < 0) return null;
  const keys = KEYS[prefs.layout];
  const busy = !!pending || blocked;
  const kbd = (k: string) => <span className={`kbd h-4 min-w-4 text-[9px] ${armed ? "border-accent-b/60 text-accent-b" : ""}`}>{k}</span>;
  const label = (t: string, hint: string) => (
    <p className="mt-2.5 mb-1.5 flex items-baseline justify-between text-[12px] font-medium">
      {t} <span className="text-[11px] font-normal text-faint">{hint}</span>
    </p>
  );
  const scopeName = scope === "all" ? "todas, sin dev" : scope === "picked" ? "marcadas" : (folders.find((f) => f.id === scope)?.name ?? "carpeta");

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Instant Trade"
      className={`glass fixed z-[60] w-[320px] rounded-[var(--radius-lg)] shadow-[var(--shadow-float)] transition-[box-shadow,border-color] duration-200 ${armed ? "border-accent-b/60 shadow-[0_0_0_1px_var(--accent-b),0_0_40px_-6px_color-mix(in_oklab,var(--accent-b)_55%,transparent),var(--shadow-float)]" : ""}`}
      style={{ left: prefs.x, top: prefs.y, backdropFilter: `blur(${prefs.blur}px) saturate(140%)`, WebkitBackdropFilter: `blur(${prefs.blur}px) saturate(140%)`, background: `color-mix(in oklab, var(--surface-1) ${Math.round(prefs.opacity * 100)}%, transparent)` }}
    >
      <div onPointerDown={onDragStart} className="flex cursor-grab touch-none items-center gap-2 px-3 py-2 select-none active:cursor-grabbing">
        <GripHorizontal className="size-4 text-faint" aria-hidden />
        <Zap className={`size-3.5 ${armed ? "text-accent-b" : "text-accent"}`} aria-hidden />
        <span className="text-[13px] font-semibold whitespace-nowrap">Instant Trade</span>
        <span aria-live="polite" className={`telemetry ml-1 rounded px-1.5 py-0.5 text-[9.5px] whitespace-nowrap ${armed ? "bg-accent-b/15 text-accent-b" : "bg-surface-2"}`}>
          {armed ? "armado" : "seguro"}
        </span>
        <div className="ml-auto flex items-center">
          <button onClick={() => setSettings((s) => !s)} aria-expanded={settings} aria-label="Ajustes del panel" className="btn-ghost grid size-7 place-items-center rounded-md">
            <SlidersHorizontal className="size-3.5" />
          </button>
          <button onClick={() => save({ min: !prefs.min })} aria-label={prefs.min ? "Expandir panel" : "Minimizar panel"} className="btn-ghost grid size-7 place-items-center rounded-md">
            <Minus className="size-3.5" />
          </button>
        </div>
      </div>

      {!prefs.min && (
        <div className="px-3 pb-3">
          {settings && (
            <div className="mb-2 space-y-2.5 rounded-[var(--radius-sm)] bg-fill p-3 text-[12px]">
              <label className="flex items-center justify-between gap-3">
                <span className="text-muted">Opacidad</span>
                <input type="range" min={0.4} max={1} step={0.02} value={prefs.opacity} onChange={(e) => save({ opacity: Number(e.target.value) })} className="w-32 accent-[var(--primary)]" />
              </label>
              <label className="flex items-center justify-between gap-3">
                <span className="text-muted">Desenfoque</span>
                <input type="range" min={0} max={32} step={1} value={prefs.blur} onChange={(e) => save({ blur: Number(e.target.value) })} className="w-32 accent-[var(--primary)]" />
              </label>
              <label className="flex items-center justify-between gap-3">
                <span className="text-muted">Teclado</span>
                <select value={prefs.layout} onChange={(e) => save({ layout: e.target.value as Layout })} className="field h-7 w-32 py-0 text-[12px]">
                  <option value="qwerty">QWERTY</option>
                  <option value="azerty">AZERTY</option>
                  <option value="qwertz">QWERTZ</option>
                </select>
              </label>
              <p className="text-[11px] text-faint">Los montos de compra son los del Live: se cambian en «Mis wallets».</p>
            </div>
          )}

          {label("Comprar", "SOL en cada wallet")}
          <div className="grid grid-cols-4 gap-1.5">
            {presets.map((a, i) => (
              <button key={i} onClick={() => fire({ kind: "buy", i })} disabled={busy || selected.length === 0 || !Number.isFinite(presetLamports(a))} aria-label={`Comprar ${a} SOL en cada wallet`} aria-keyshortcuts={`Space+${keys.buy[i]}`} className={`btn btn-buy h-10 justify-between gap-1 px-2.5 ${pending === `buy-${i}` ? "animate-pulse" : ""}`}>
                <span className="num text-[13px] leading-none">{a}</span>
                {kbd(keys.buy[i])}
              </button>
            ))}
          </div>

          {label("Vender", `% de cada wallet · ${holding}/${selected.length} con tokens`)}
          <div className="grid grid-cols-4 gap-1.5">
            {SELL_PCTS.map((p, i) => (
              <button key={p} onClick={() => fire({ kind: "sell", i })} disabled={busy || holding === 0} aria-label={`Vender el ${p} % de cada wallet`} aria-keyshortcuts={`Space+${keys.sell[i]}`} className={`btn btn-sell h-10 justify-between gap-1 px-2.5 ${pending === `sell-${i}` ? "animate-pulse" : ""}`}>
                <span className="num text-[13px] leading-none">{p}%</span>
                {kbd(keys.sell[i])}
              </button>
            ))}
          </div>

          {label("Dev", devHolding.length ? "% de la dev" : "la dev no tiene tokens")}
          <div className="grid grid-cols-3 gap-1.5">
            {DEV_PCTS.map((p) => (
              <button key={p} onClick={() => fire({ kind: "dev", pct: p })} disabled={busy || devHolding.length === 0} aria-label={`Vender el ${p} % de la dev`} className={`btn h-9 text-[13px] text-accent-a ${pending === `dev-${p}` ? "animate-pulse" : ""}`}>
                <span className="num">{p}%</span>
              </button>
            ))}
          </div>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
            <button onClick={() => twoStep({ kind: "dev", pct: 100 })} disabled={busy || devHolding.length === 0} title="Vende el 100 % de la dev" className={`btn h-9 text-[13px] ${confirm === "dev-100" ? "btn-sell" : "text-accent-a"} ${pending === "dev-100" ? "animate-pulse" : ""}`}>
              {confirm === "dev-100" ? "¿Seguro? Otra vez" : "Vender dev"}
            </button>
            <button onClick={() => twoStep({ kind: "nuke" })} disabled={busy || allHolding.length === 0} title="Vende el 100 % de todas tus wallets con tokens, dev incluida" className={`btn h-9 text-[13px] font-semibold ${confirm === "nuke" ? "btn-sell" : "text-sell"} ${pending === "nuke" ? "animate-pulse" : ""}`}>
              {confirm === "nuke" ? "¿Seguro? Otra vez" : "Nuke all"}
            </button>
          </div>

          <div className="mt-3 flex items-center gap-2 text-[12px] text-muted">
            <select aria-label="Carpeta del Instant Trade" value={scope} onChange={(e) => setScope(e.target.value)} className="field h-7 min-w-0 flex-1 py-0 text-[12px]">
              <option value="all">Todas, sin dev</option>
              <option value="picked">Marcadas ({pickedCount})</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
            <span className={`num shrink-0 whitespace-nowrap ${pnl >= 0 ? "text-buy" : "text-sell"}`} title={`P&L en vivo de la selección (${scopeName})`}>
              P&L <LiveNumber value={pnl} format={(v) => `${v >= 0 ? "+" : "−"}${fmtSol(Math.abs(v))}`} />
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-snug text-faint">
            {blocked ? "Migrando a PumpSwap: se podrá operar cuando exista el pool." : (
              <>
                Mantén <span className="kbd">Espacio</span> y pulsa la tecla.
                {tip > 0n && (
                  <>
                    {" "}Propina de Jito: <span className="num">{fmtSol(lamToSol(tip), 6)}</span> por wallet.
                  </>
                )}
              </>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
