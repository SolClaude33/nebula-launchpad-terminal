"use client";

// Instant Trade: panel flotante y sencillo por clic (sin atajos de teclado por decisión de Nicol). Compra con los
// montos del Live en cada wallet seleccionada, vende un % de cada una, vende un % de la dev, «Vender dev» (100 % de
// la dev) y «Nuke all» (100 % de todas las wallets propias con tokens, dev incluida). La lista de wallets del panel
// comparte la misma selección (`useLive.picked`) que «Mis wallets»: hacer clic selecciona o deselecciona cada wallet.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, GripHorizontal, Minus, SlidersHorizontal, Zap } from "lucide-react";
import { lamToSol, toTokens, useLive } from "@/lib/live";
import { runOrder } from "@/lib/trade";
import { fmtSol, fmtTokens } from "@/lib/format";
import { LiveNumber } from "@/components/live-number";
import { useJitoTip } from "@/lib/chain";
import { useAppearance, type InstantPos } from "@/lib/appearance";
import { uiZoom } from "@/lib/ui-zoom";
import { useSession } from "@/lib/session";
import { userKey } from "@/lib/local-prefs";
import { useLiveSlippage, presetLamports, useBuyPresets } from "@/lib/live-presets";
import { usePickedWallets } from "./wallet-checklist";

const SELL_PCTS = [25, 50, 75, 100];
const DEV_PCTS = [25, 50, 75];
/** Tiempo para el segundo clic de «Vender dev» y «Nuke all». */
const CONFIRM_MS = 3000;
// Por cuenta (`userKey`): quien entra en este navegador no hereda la posición ni apariencia de otra persona
const STORE = "instant.v2";

type Prefs = { x: number; y: number; opacity: number; blur: number; min: boolean };
const DEFAULTS: Prefs = { x: -1, y: -1, opacity: 0.82, blur: 18, min: true };
type Action = { kind: "buy"; i: number } | { kind: "sell"; i: number } | { kind: "dev"; pct: number } | { kind: "nuke" };
const keyOf = (a: Action) => (a.kind === "buy" || a.kind === "sell" ? `${a.kind}-${a.i}` : a.kind === "dev" ? `dev-${a.pct}` : "nuke");
const roleOrder = (r: string | null) => (r === "dev" ? 0 : r ? 1 : 2);

export function InstantTrade() {
  const ref = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState<Prefs>(DEFAULTS);
  const [settings, setSettings] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const presets = useBuyPresets((x) => x.values);
  const loadPresets = useBuyPresets((x) => x.load);
  const { all, selected } = usePickedWallets();
  const picked = useLive((s) => s.picked);
  const setPicked = useLive((s) => s.setPicked);
  const position = useLive((s) => s.position);
  const info = useLive((s) => s.info);
  const ready = !!info && !!position;
  const wallets = useLive((s) => s.wallets);
  const creator = useLive((s) => s.token?.devAddress ?? s.info?.creator);
  const decimals = info?.decimals ?? 6;
  const posBy = new Map((position?.items ?? []).map((p) => [p.walletId, p]));
  const own = wallets.map((w) => ({ ...w, tokens: BigInt(posBy.get(w.id)?.tokens ?? "0") }));
  const allHolding = own.filter((w) => w.tokens > 0n);
  const devHolding = allHolding.filter((w) => w.address === creator);
  const addrById = useMemo(() => new Map(wallets.map((w) => [w.id, w.address])), [wallets]);
  const sortedWallets = useMemo(
    () => [...all].sort((a, b) => roleOrder(a.role) - roleOrder(b.role) || a.label.localeCompare(b.label, "es")),
    [all],
  );
  // P&L en vivo de la selección: valor actual menos coste base de los trades propios indexados
  const selIds = new Set(picked);
  const rows = (position?.items ?? []).filter((p) => selIds.has(p.walletId));
  const pnl = lamToSol(rows.reduce((a, p) => a + p.valueLamports - p.costLamports, 0));
  const holding = selected.filter((w) => w.tokens > 0n).length;
  const slip = useLiveSlippage();
  const blocked = info?.venue === "migrating";
  const tip = useJitoTip();
  const uid = useSession((s) => s.status?.user.id);
  const instantPos = useAppearance((a) => a.prefs.instantPos);
  const updateAppearance = useAppearance((a) => a.update);
  const storeKey = userKey(uid, STORE);
  useEffect(() => loadPresets(uid), [loadPresets, uid]);

  const toggleWallet = (id: string) => setPicked(selIds.has(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const nonDevIds = useMemo(() => all.filter((w) => w.role !== "dev" && addrById.get(w.id) !== creator).map((w) => w.id), [all, addrById, creator]);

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
    const w = el?.offsetWidth ?? (min ? 236 : 330);
    // aún sin montar: el alto del panel minimizado o desplegado
    const h = el?.offsetHeight ?? (min ? 38 : 480);
    const z = uiZoom();
    return { x: Math.max(8, Math.min(window.innerWidth / z - w - 8, x)), y: Math.max(8, Math.min(window.innerHeight / z - h - 32, y)) };
  }, []);

  const anchorFor = useCallback((pos: InstantPos, min: boolean) => {
    const z = uiZoom();
    const vw = window.innerWidth / z;
    const vh = window.innerHeight / z;
    const w = min ? 236 : 330;
    const h = min ? 38 : 480;
    const statusH = 30;
    const sidebarW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w")) || 68;
    // Minimizado nunca tapa el gráfico: anclado abajo a la derecha (sobre Operar/Actividad) o según Apariencia
    if (pos === "bottom-left") return { x: sidebarW + 12, y: vh - statusH - h - 8 };
    if (pos === "top-right") return { x: vw - w - 12, y: 118 };
    return { x: vw - w - 12, y: vh - statusH - h - 8 };
  }, []);

  // Posición inicial y re-encaje al cambiar tamaño, minimizar/expandir o cambiar la posición en Apariencia
  useEffect(() => {
    const fit = () => {
      setPrefs((p) => {
        const useAnchor = instantPos !== "custom" || p.x < 0;
        const base = useAnchor ? anchorFor(instantPos, p.min) : { x: p.x, y: p.y };
        return { ...p, ...clamp(base.x, base.y, p.min) };
      });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [clamp, anchorFor, prefs.min, instantPos]);

  // Arrastrar desde la barra
  const onDragStart = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button,select,input")) return;
    const z = uiZoom();
    const sx = e.clientX / z - prefs.x;
    const sy = e.clientY / z - prefs.y;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => setPrefs((p) => ({ ...p, ...clamp(ev.clientX / z - sx, ev.clientY / z - sy, p.min) }));
    const up = (ev: PointerEvent) => {
      target.releasePointerCapture(ev.pointerId);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      updateAppearance({ instantPos: "custom" });
      save(clamp(ev.clientX / z - sx, ev.clientY / z - sy, prefs.min));
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const fire = useCallback(
    async (a: Action) => {
      if (pending || !slip || blocked) return;
      let req: Parameters<typeof runOrder>[0];
      if (a.kind === "buy") {
        const lamports = presetLamports(presets[a.i]);
        const ids = selected.map((w) => w.id);
        if (!ids.length || !Number.isFinite(lamports)) return;
        req = { side: "buy", walletIds: ids, lamportsEach: String(lamports), slippagePct: slip.buy };
      } else {
        const from = a.kind === "sell" ? selected : a.kind === "dev" ? devHolding : allHolding;
        const ids = from.filter((w) => w.tokens > 0n).map((w) => w.id);
        if (!ids.length) return;
        req = { side: "sell", walletIds: ids, pct: a.kind === "sell" ? SELL_PCTS[a.i] : a.kind === "dev" ? a.pct : 100, slippagePct: slip.sell };
      }
      setConfirm(null);
      setPending(keyOf(a));
      await runOrder(req, "instant");
      setPending(null);
    },
    [pending, slip, blocked, presets, selected, devHolding, allHolding],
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

  if (!ready || prefs.x < 0) return null;
  const busy = !!pending || !slip || blocked;
  const label = (t: string, hint: string) => (
    <p className="mt-2.5 mb-1.5 flex items-baseline justify-between text-[12px] font-medium">
      {t} <span className="text-[11px] font-normal text-faint">{hint}</span>
    </p>
  );

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Instant Trade"
      className={`glass fixed z-[60] rounded-[var(--radius-lg)] shadow-[var(--shadow-float)] transition-[box-shadow,border-color] duration-200 ${prefs.min ? "w-[236px]" : "w-[330px]"}`}
      style={{ left: prefs.x, top: prefs.y, backdropFilter: `blur(${prefs.blur}px) saturate(140%)`, WebkitBackdropFilter: `blur(${prefs.blur}px) saturate(140%)`, background: `color-mix(in oklab, var(--surface-1) ${Math.round(prefs.opacity * 100)}%, transparent)` }}
    >
      <div onPointerDown={onDragStart} className="flex cursor-grab touch-none items-center gap-2 px-3 py-2 select-none active:cursor-grabbing">
        <GripHorizontal className="size-4 text-faint" aria-hidden />
        <Zap className="size-3.5 text-accent" aria-hidden />
        <span className="text-[13px] font-semibold whitespace-nowrap">Instant Trade</span>
        <span className="chip num ml-1 h-5 px-1.5 text-[10.5px]">{selected.length}</span>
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
              <p className="text-[11px] text-faint">Los montos de compra son los del Live: se cambian en «Mis wallets».</p>
            </div>
          )}

          {label("Comprar", slip?.buy === 100 ? "Hasta el doble de SOL" : "SOL en cada wallet")}
          <div className="grid grid-cols-4 gap-1.5">
            {presets.map((a, i) => (
              <button key={i} onClick={() => fire({ kind: "buy", i })} disabled={busy || selected.length === 0 || !Number.isFinite(presetLamports(a))} aria-label={`Comprar ${a} SOL en cada wallet`} className={`btn btn-buy h-10 justify-center px-2 ${pending === `buy-${i}` ? "animate-pulse" : ""}`}>
                <span className="num text-[13px] font-medium leading-none">{a}</span>
              </button>
            ))}
          </div>

          {label("Vender", slip?.sell === 100 ? "Sin mínimo de SOL" : `% de cada wallet · ${holding}/${selected.length} con tokens`)}
          <div className="grid grid-cols-4 gap-1.5">
            {SELL_PCTS.map((p, i) => (
              <button key={p} onClick={() => fire({ kind: "sell", i })} disabled={busy || holding === 0} aria-label={`Vender el ${p} % de cada wallet`} className={`btn btn-sell h-10 justify-center px-2 ${pending === `sell-${i}` ? "animate-pulse" : ""}`}>
                <span className="num text-[13px] font-medium leading-none">{p}%</span>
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

          <div className="mt-3 flex items-center justify-between gap-2 text-[11.5px]">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-fg">Wallets</span>
              <span className="num text-faint">{selected.length}/{sortedWallets.length}</span>
              <button type="button" onClick={() => setPicked(nonDevIds)} disabled={nonDevIds.length === 0} className="text-[11px] text-accent hover:underline disabled:opacity-40" title="Seleccionar todas menos la dev">
                Todas
              </button>
              <span className="text-faint">·</span>
              <button type="button" onClick={() => setPicked([])} disabled={selected.length === 0} className="text-[11px] text-muted hover:text-fg disabled:opacity-40" title="Deseleccionar todas">
                Ninguna
              </button>
            </div>
            <span className={`num shrink-0 whitespace-nowrap ${pnl >= 0 ? "text-buy" : "text-sell"}`} title="P&L en vivo de las wallets seleccionadas">
              P&L <LiveNumber value={pnl} format={(v) => `${v >= 0 ? "+" : "-"}${fmtSol(Math.abs(v))}`} />
            </span>
          </div>

          <ul aria-label="Wallets del Instant Trade" className="scroll-thin mt-1.5 max-h-[144px] overflow-y-auto rounded-[var(--radius-sm)] border border-line bg-surface-2/40">
            {sortedWallets.length === 0 && <li className="px-2.5 py-3 text-center text-[11.5px] text-muted">No hay wallets activas.</li>}
            {sortedWallets.map((w) => {
              const on = selIds.has(w.id);
              const isDev = w.role === "dev" || addrById.get(w.id) === creator;
              return (
                <li key={w.id} className="border-b border-line/40 last:border-0">
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleWallet(w.id)}
                    className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors ${on ? "bg-[color-mix(in_oklab,var(--pick)_14%,transparent)] text-fg" : "text-muted hover:bg-surface-2/70 hover:text-fg"}`}
                  >
                    <span aria-hidden className={`grid size-4 shrink-0 place-items-center rounded-[5px] border transition-colors ${on ? "border-accent bg-[var(--primary)] text-white" : "border-line bg-surface-1/60"}`}>
                      {on && <Check className="size-2.5 stroke-[3]" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{w.label}</span>
                    {isDev && <span className="chip h-4 shrink-0 border-accent-a/35 px-1 text-[9.5px] text-accent-a">dev</span>}
                    <span className="num shrink-0 text-[11px] text-muted">
                      {lamToSol(w.lamports.toString()).toLocaleString("es-ES", { maximumFractionDigits: 2 })} SOL
                    </span>
                    {w.tokens > 0n && (
                      <span className="num shrink-0 text-[10.5px] text-buy">
                        {fmtTokens(toTokens(w.tokens.toString(), decimals))}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          <p className="mt-2 text-[11px] text-muted">{slip ? <>Slippage {slip.buy} % compra y {slip.sell} % venta</> : "Esperando el slippage de Ajustes…"}</p>
          {(blocked || tip > 0n) && (
            <p className="mt-2 text-[11px] leading-snug text-faint">
              {blocked ? (
                "Migrando a PumpSwap: se podrá operar cuando exista el pool."
              ) : (
                <>
                  Propina de Jito: <span className="num">{fmtSol(lamToSol(tip), 6)}</span> por wallet.
                </>
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
