"use client";

// Instant Trade: panel flotante por clic (sin atajos de teclado por decisión de Nicol).
// - Redimensionable libremente desde los 4 bordes/esquinas (incluidos los superiores desde el anclaje inicial) y por teclado.
// - Lista de wallets plegable («Ocultar wallets» / «Mostrar wallets») con auto-compactación real sin mutar `useLive.picked`.
// - Rueda de ajustes con ajustes personales de trading reales, bloqueo global anti-obsoletos en `useChain` y reencaje dinámico.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, GripHorizontal, Loader2, Minus, RotateCcw, Save, SlidersHorizontal, TriangleAlert, X, Zap } from "lucide-react";
import type { SettingsDto } from "@nebula/shared";
import { api, ApiError } from "@/lib/api";
import { lamToSol, toTokens, useLive, useProjectWallets } from "@/lib/live";
import { runOrder } from "@/lib/trade";
import { fmtSol, fmtTokens } from "@/lib/format";
import { LiveNumber } from "@/components/live-number";
import { useChain, useJitoTip } from "@/lib/chain";
import { useAppearance, type InstantPos } from "@/lib/appearance";
import { uiZoom } from "@/lib/ui-zoom";
import { useSession } from "@/lib/session";
import { userKey } from "@/lib/local-prefs";
import { useLiveSlippage, presetLamports, useBuyPresets } from "@/lib/live-presets";
import { toast } from "@/lib/toast";
import {
  DEFAULT_INSTANT_PREFS,
  INSTANT_DEFAULT_H,
  INSTANT_DEFAULT_W,
  INSTANT_PILL_H,
  INSTANT_PILL_W,
  INSTANT_SETTINGS_MIN_H,
  INSTANT_SETTINGS_MIN_W,
  INSTANT_STORE_KEY,
  buildPersonalSettingsPatch,
  choosePrimaryResizeCorner,
  clampInstantRect,
  formatDecimalInput,
  keyboardResizeInstantRect,
  parseInstantPrefs,
  resizeInstantRect,
  serializeInstantPrefs,
  validateInstantTradingDraft,
  type InstantPrefs,
  type InstantTradingDraft,
  type PersonalTradingBaseline,
  type ResizeCorner,
  type ResizeEdge,
} from "@/lib/instant-trade-prefs";
import { usePickedWallets } from "./wallet-checklist";

const SELL_PCTS = [25, 50, 75, 100];
const DEV_PCTS = [25, 50, 75];
/** Tiempo para el segundo clic de «Vender dev» y «Nuke all». */
const CONFIRM_MS = 3000;
const KEYBOARD_RESIZE_STEP = 20;

type Action = { kind: "buy"; i: number } | { kind: "sell"; i: number } | { kind: "dev"; pct: number } | { kind: "nuke" };
const keyOf = (a: Action) => (a.kind === "buy" || a.kind === "sell" ? `${a.kind}-${a.i}` : a.kind === "dev" ? `dev-${a.pct}` : "nuke");
const roleOrder = (r: string | null) => (r === "dev" ? 0 : r ? 1 : 2);

const CORNER_CLS: Record<ResizeCorner, { pos: string; cursor: string; pad: string; rot: string }> = {
  nw: { pos: "top-0 left-0 rounded-tl-[var(--radius-lg)]", cursor: "cursor-nwse-resize", pad: "place-items-start p-1", rot: "rotate-180" },
  ne: { pos: "top-0 right-0 rounded-tr-[var(--radius-lg)]", cursor: "cursor-nesw-resize", pad: "place-items-start justify-items-end p-1", rot: "-rotate-90" },
  sw: { pos: "bottom-0 left-0 rounded-bl-[var(--radius-lg)]", cursor: "cursor-nesw-resize", pad: "place-items-end justify-items-start p-1", rot: "rotate-90" },
  se: { pos: "bottom-0 right-0 rounded-br-[var(--radius-lg)]", cursor: "cursor-nwse-resize", pad: "place-items-end p-1", rot: "" },
};

export function InstantTrade() {
  const ref = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState<InstantPrefs>(DEFAULT_INSTANT_PREFS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  // Estado de ajustes personales de trading dentro de la rueda
  const [loadingSettings, setLoadingSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsLoadErr, setSettingsLoadErr] = useState<string | null>(null);
  const [settingsSaveErr, setSettingsSaveErr] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<PersonalTradingBaseline | null>(null);
  const [draft, setDraft] = useState<InstantTradingDraft | null>(null);
  const [retryingSync, setRetryingSync] = useState(false);

  // Evita disparar acciones de trade al arrastrar/redimensionar y evita que ResizeObserver luche con el puntero
  const suppressTradeUntil = useRef(0);
  const interactingRef = useRef(false);
  const preSettingsPos = useRef<{ x: number; y: number } | null>(null);
  const settingsAbort = useRef<AbortController | null>(null);
  const prefsRef = useRef(prefs);
  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);
  useEffect(() => () => settingsAbort.current?.abort(), []);

  const presets = useBuyPresets((x) => x.values);
  const setAllPresets = useBuyPresets((x) => x.setAll);
  const loadPresets = useBuyPresets((x) => x.load);
  const { all, selected } = usePickedWallets();
  const picked = useLive((s) => s.picked);
  const setPicked = useLive((s) => s.setPicked);
  const position = useLive((s) => s.position);
  const info = useLive((s) => s.info);
  const ready = !!info && !!position;
  const wallets = useProjectWallets();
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
  const selIds = useMemo(() => new Set(picked), [picked]);
  const rows = (position?.items ?? []).filter((p) => selIds.has(p.walletId));
  const pnl = lamToSol(rows.reduce((a, p) => a + p.valueLamports - p.costLamports, 0));
  const holding = selected.filter((w) => w.tokens > 0n).length;
  const devSelected = useMemo(
    () => selected.some((w) => w.role === "dev" || (!!creator && addrById.get(w.id) === creator)),
    [selected, addrById, creator],
  );
  const slip = useLiveSlippage();
  const settingsPending = useChain((s) => s.settingsPending);
  const settingsRefreshFailed = useChain((s) => s.settingsRefreshFailed);
  const chainJito = useChain((s) => s.status?.jito);
  const blocked = info?.venue === "migrating";
  const tip = useJitoTip();
  const uid = useSession((s) => s.status?.user.id);
  const instantPos = useAppearance((a) => a.prefs.instantPos);
  const updateAppearance = useAppearance((a) => a.update);
  const storeKey = userKey(uid, INSTANT_STORE_KEY);
  useEffect(() => loadPresets(uid), [loadPresets, uid]);

  const toggleWallet = (id: string) => setPicked(selIds.has(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const nonDevIds = useMemo(
    () => all.filter((w) => w.role !== "dev" && addrById.get(w.id) !== creator).map((w) => w.id),
    [all, addrById, creator],
  );

  // Cargar las preferencias de esta cuenta (compatible con el formato anterior sin conservar opacity/blur)
  useEffect(() => {
    if (!storeKey) return;
    settingsAbort.current?.abort();
    preSettingsPos.current = null;
    try {
      const raw = localStorage.getItem(storeKey);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local leída tras montar para no romper la hidratación
      setPrefs(raw ? parseInstantPrefs(JSON.parse(raw)) : { ...DEFAULT_INSTANT_PREFS });
    } catch {
      setPrefs({ ...DEFAULT_INSTANT_PREFS });
    }
    setSettingsOpen(false);
    setLoadingSettings(false);
    setBaseline(null);
    setDraft(null);
    setSettingsLoadErr(null);
    setSettingsSaveErr(null);
  }, [storeKey]);

  const persist = useCallback(
    (next: InstantPrefs) => {
      if (!storeKey) return;
      try {
        localStorage.setItem(storeKey, serializeInstantPrefs(next));
      } catch {}
    },
    [storeKey],
  );

  const save = useCallback(
    (patch: Partial<InstantPrefs>) => {
      setPrefs((prev) => {
        const next = { ...prev, ...patch };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const clampCurrent = useCallback(
    (
      rect: { x: number; y: number; w: number; h: number },
      min: boolean,
      withSettings: boolean,
      actualWidth?: number,
      actualHeight?: number,
    ) =>
      clampInstantRect(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
        zoom: uiZoom(),
        min,
        settingsOpen: withSettings,
        actualWidth,
        actualHeight,
      }),
    [],
  );

  const anchorFor = useCallback(
    (pos: InstantPos, min: boolean, w: number, h: number, withSettings: boolean, actualWidth?: number, actualHeight?: number) => {
      const z = uiZoom();
      const vw = window.innerWidth / z;
      const vh = window.innerHeight / z;
      const boxW = actualWidth && actualWidth > 0 ? actualWidth : min ? (withSettings ? Math.max(w, INSTANT_SETTINGS_MIN_W) : INSTANT_PILL_W) : w;
      const boxH = actualHeight && actualHeight > 0 ? actualHeight : min ? (withSettings ? INSTANT_SETTINGS_MIN_H : INSTANT_PILL_H) : h;
      const statusH = 34;
      const sidebarW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w")) || 68;
      if (pos === "bottom-left") return { x: sidebarW + 12, y: vh - statusH - boxH - 4 };
      if (pos === "top-right") return { x: vw - boxW - 12, y: 118 };
      return { x: vw - boxW - 12, y: vh - statusH - boxH - 4 };
    },
    [],
  );

  // Re-encaje dinámico ante cambios de contenido (carga lenta de Ajustes, validaciones, píldora medida, plegado) y viewport
  const fitNow = useCallback(() => {
    if (interactingRef.current) return;
    const el = ref.current;
    const measuredW = el?.offsetWidth || undefined;
    const measuredH = el?.offsetHeight || undefined;
    setPrefs((p) => {
      const useAnchor = instantPos !== "custom" || p.x < 0;
      const base = useAnchor ? anchorFor(instantPos, p.min, p.w, p.h, settingsOpen, measuredW, measuredH) : { x: p.x, y: p.y };
      const clamped = clampCurrent({ x: base.x, y: base.y, w: p.w, h: p.h }, p.min, settingsOpen, measuredW, measuredH);
      if (clamped.x === p.x && clamped.y === p.y && clamped.w === p.w && clamped.h === p.h) return p;
      return { ...p, ...clamped };
    });
  }, [anchorFor, clampCurrent, instantPos, settingsOpen]);

  useEffect(() => {
    fitNow();
    const raf = requestAnimationFrame(fitNow);
    window.addEventListener("resize", fitNow);
    const el = ref.current;
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(() => fitNow()) : null;
    if (ro && el) ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", fitNow);
      ro?.disconnect();
    };
  }, [fitNow, prefs.min, prefs.walletsOpen, settingsOpen, ready]);

  // Cargar ajustes reales del servidor al abrir la rueda de ajustes
  const loadTradingSettings = useCallback(async () => {
    settingsAbort.current?.abort();
    const ac = new AbortController();
    settingsAbort.current = ac;
    setLoadingSettings(true);
    setSettingsLoadErr(null);
    setSettingsSaveErr(null);
    try {
      const s = await api<SettingsDto>("/settings", { signal: ac.signal });
      if (ac.signal.aborted) return;
      const b: PersonalTradingBaseline = {
        slippageBuyPct: s.slippageBuyPct,
        slippageSellPct: s.slippageSellPct,
        priorityFeeSol: s.priorityFeeSol,
        jitoTipSol: s.jitoTipSol,
        jitoEnabled: s.jitoEnabled,
      };
      const curPresets = useBuyPresets.getState().values;
      setBaseline(b);
      setDraft({
        buy: formatDecimalInput(b.slippageBuyPct),
        sell: formatDecimalInput(b.slippageSellPct),
        prio: formatDecimalInput(b.priorityFeeSol),
        jitoTip: formatDecimalInput(b.jitoTipSol),
        presets: [curPresets[0] ?? "0,05", curPresets[1] ?? "0,1", curPresets[2] ?? "0,25", curPresets[3] ?? "0,5"],
      });
    } catch (e) {
      if (ac.signal.aborted) return;
      setSettingsLoadErr((e as ApiError).message || "No se pudieron cargar los ajustes.");
    } finally {
      if (!ac.signal.aborted) setLoadingSettings(false);
    }
  }, []);

  const openSettings = () => {
    if (instantPos === "custom") preSettingsPos.current = { x: prefsRef.current.x, y: prefsRef.current.y };
    setSettingsOpen(true);
    setDraft(null);
    setBaseline(null);
    void loadTradingSettings();
  };

  const closeSettings = (restorePos = true) => {
    if (savingSettings) return;
    settingsAbort.current?.abort();
    setSettingsOpen(false);
    setLoadingSettings(false);
    setSettingsSaveErr(null);
    setSettingsLoadErr(null);
    setDraft(null);
    const savedPos = preSettingsPos.current;
    preSettingsPos.current = null;
    if (restorePos && savedPos && instantPos === "custom") {
      setPrefs((p) => ({ ...p, x: savedPos.x, y: savedPos.y }));
    }
  };

  // Arrastrar desde la cabecera
  const onDragStart = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button,select,input,textarea,[role=separator]")) return;
    e.preventDefault();
    const z = uiZoom();
    const start = prefsRef.current;
    const sx = e.clientX / z - start.x;
    const sy = e.clientY / z - start.y;
    const measuredW = ref.current?.offsetWidth || undefined;
    const measuredH = ref.current?.offsetHeight || undefined;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    interactingRef.current = true;
    let moved = false;
    const move = (ev: PointerEvent) => {
      moved = true;
      suppressTradeUntil.current = Date.now() + 250;
      const next = clampCurrent({ x: ev.clientX / z - sx, y: ev.clientY / z - sy, w: start.w, h: start.h }, start.min, settingsOpen, measuredW, measuredH);
      setPrefs((p) => ({ ...p, x: next.x, y: next.y }));
    };
    const end = (ev: PointerEvent) => {
      interactingRef.current = false;
      if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      if (moved) {
        suppressTradeUntil.current = Date.now() + 200;
        const finalRect = clampCurrent({ x: ev.clientX / z - sx, y: ev.clientY / z - sy, w: start.w, h: start.h }, start.min, settingsOpen, measuredW, measuredH);
        preSettingsPos.current = null;
        updateAppearance({ instantPos: "custom" });
        save({ x: finalRect.x, y: finalRect.y });
      }
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };

  const canResizeHeight = !prefs.min && !settingsOpen && prefs.walletsOpen;

  // Redimensionar libremente desde bordes o esquinas (sin disparar acciones de trade y sin mutar `h` en vistas de alto automático)
  const onResizePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    const edge = e.currentTarget.dataset.resizeEdge as ResizeEdge | undefined;
    if (!edge || e.button !== 0 || (prefsRef.current.min && !settingsOpen)) return;
    const vertical = edge === "n" || edge === "s" || edge === "nw" || edge === "ne" || edge === "sw" || edge === "se";
    if (vertical && !canResizeHeight) return;
    e.preventDefault();
    e.stopPropagation();
    const z = uiZoom();
    const cur = prefsRef.current;
    const startRect = { x: cur.x, y: cur.y, w: cur.w, h: cur.h };
    const startX = e.clientX / z;
    const startY = e.clientY / z;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    interactingRef.current = true;
    suppressTradeUntil.current = Date.now() + 400;
    let latest = startRect;
    const move = (ev: PointerEvent) => {
      suppressTradeUntil.current = Date.now() + 400;
      const dx = ev.clientX / z - startX;
      const dy = canResizeHeight ? ev.clientY / z - startY : 0;
      latest = resizeInstantRect(startRect, edge, dx, dy, { width: window.innerWidth, height: window.innerHeight, zoom: z });
      setPrefs((p) => ({ ...p, x: latest.x, y: canResizeHeight ? latest.y : p.y, w: latest.w, h: canResizeHeight ? latest.h : p.h }));
    };
    const end = () => {
      interactingRef.current = false;
      if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      suppressTradeUntil.current = Date.now() + 200;
      // Si se arrastró un borde que separa el panel de su anclaje, conservar la posición exacta; si crece desde el anclaje, conservar tamaño y posición
      const detachesAnchor =
        (instantPos === "bottom-right" && (edge === "e" || edge === "s" || edge === "se" || edge === "ne" || edge === "sw")) ||
        (instantPos === "bottom-left" && (edge === "w" || edge === "s" || edge === "sw" || edge === "nw" || edge === "se")) ||
        (instantPos === "top-right" && (edge === "e" || edge === "n" || edge === "ne" || edge === "nw" || edge === "se"));
      if (detachesAnchor) updateAppearance({ instantPos: "custom" });
      save(canResizeHeight ? { x: latest.x, y: latest.y, w: latest.w, h: latest.h } : { x: latest.x, w: latest.w });
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", end);
    target.addEventListener("pointercancel", end);
  };

  const onResizeKey = (e: React.KeyboardEvent) => {
    if (prefsRef.current.min && !settingsOpen) return;
    const z = uiZoom();
    const cur = prefsRef.current;
    if (e.key === "Home") {
      e.preventDefault();
      const targetW = INSTANT_DEFAULT_W;
      const targetH = canResizeHeight ? INSTANT_DEFAULT_H : cur.h;
      const base = instantPos !== "custom" ? anchorFor(instantPos, false, targetW, targetH, settingsOpen) : { x: cur.x, y: cur.y };
      const reset = clampCurrent({ x: base.x, y: base.y, w: targetW, h: targetH }, false, settingsOpen);
      save(canResizeHeight ? reset : { x: reset.x, w: reset.w });
      return;
    }
    const dw = e.key === "ArrowRight" ? KEYBOARD_RESIZE_STEP : e.key === "ArrowLeft" ? -KEYBOARD_RESIZE_STEP : 0;
    const dh = canResizeHeight ? (e.key === "ArrowDown" ? KEYBOARD_RESIZE_STEP : e.key === "ArrowUp" ? -KEYBOARD_RESIZE_STEP : 0) : 0;
    if (!dw && !dh) return;
    e.preventDefault();
    const next = keyboardResizeInstantRect({ x: cur.x, y: cur.y, w: cur.w, h: cur.h }, { dw, dh }, {
      width: window.innerWidth,
      height: window.innerHeight,
      zoom: z,
    });
    save(canResizeHeight ? next : { x: next.x, w: next.w });
  };

  const fire = useCallback(
    async (a: Action) => {
      if (Date.now() < suppressTradeUntil.current) return;
      if (pending || !slip || blocked || savingSettings || settingsOpen || settingsPending) return;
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
    [pending, slip, blocked, savingSettings, settingsOpen, settingsPending, presets, selected, devHolding, allHolding],
  );

  /** «Vender dev» y «Nuke all»: el primer clic arma y el segundo (en 3 s) envía. En modo degen, el primero ya envía. */
  const twoStep = (a: Action) => {
    if (Date.now() < suppressTradeUntil.current || savingSettings || settingsOpen || settingsPending) return;
    const k = keyOf(a);
    if (prefs.degen || confirm === k) return void fire(a);
    setConfirm(k);
  };
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(null), CONFIRM_MS);
    return () => clearTimeout(t);
  }, [confirm]);

  // Validación y guardado explícito de ajustes personales de trading + montos rápidos compartidos
  const validation = useMemo(
    () => (draft && baseline ? validateInstantTradingDraft(draft, baseline.jitoEnabled) : null),
    [draft, baseline],
  );
  const serverPatch = useMemo(
    () => (baseline && validation ? buildPersonalSettingsPatch(baseline, validation.parsed) : {}),
    [baseline, validation],
  );
  const presetsChanged = useMemo(
    () => !!draft && draft.presets.some((v, i) => v.trim() !== (presets[i] ?? "").trim()),
    [draft, presets],
  );
  const settingsDirty = Object.keys(serverPatch).length > 0 || presetsChanged;

  const putCommittedRef = useRef(false);

  const finishSettingsClose = useCallback(() => {
    putCommittedRef.current = false;
    setSettingsOpen(false);
    setDraft(null);
    setSettingsSaveErr(null);
    const savedPos = preSettingsPos.current;
    preSettingsPos.current = null;
    if (savedPos && instantPos === "custom") setPrefs((p) => ({ ...p, x: savedPos.x, y: savedPos.y }));
  }, [instantPos]);

  // Si el sondeo periódico de `/chain/status` recupera tras un fallo de refresco, desbloquear coherentemente:
  // si el PUT se confirmó, cerrar con éxito; si el PUT perdió conexión, no afirmar éxito y pedir comprobar valores.
  useEffect(() => {
    return useChain.subscribe((state, prev) => {
      if (prev.settingsRefreshFailed && !state.settingsRefreshFailed && !state.settingsPending) {
        if (putCommittedRef.current) {
          finishSettingsClose();
          toast({ tone: "buy", title: "Estado sincronizado", body: "Las órdenes de un clic ya usan los nuevos ajustes." });
        } else {
          setSettingsSaveErr("Conexión recuperada, pero el guardado anterior quedó incierto. Comprueba los valores actuales.");
          void loadTradingSettings();
        }
      }
    });
  }, [finishSettingsClose, loadTradingSettings]);

  const retrySync = async () => {
    if (retryingSync) return;
    setRetryingSync(true);
    await useChain.getState().refreshStatusStrict();
    setRetryingSync(false);
  };

  const submitSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !baseline || !validation || !validation.valid || !settingsDirty || savingSettings) return;
    const hasServerChanges = Object.keys(serverPatch).length > 0;
    putCommittedRef.current = false;
    setSavingSettings(true);
    setSettingsSaveErr(null);
    if (hasServerChanges) useChain.getState().beginSettingsSave();
    try {
      if (hasServerChanges) {
        const updated = await api<SettingsDto>("/settings", { method: "PUT", body: serverPatch });
        putCommittedRef.current = true;
        setBaseline({
          slippageBuyPct: updated.slippageBuyPct,
          slippageSellPct: updated.slippageSellPct,
          priorityFeeSol: updated.priorityFeeSol,
          jitoTipSol: updated.jitoTipSol,
          jitoEnabled: updated.jitoEnabled,
        });
      }
      if (presetsChanged) {
        setAllPresets(draft.presets.map((v) => v.trim()));
      }
      if (hasServerChanges) {
        const refreshed = await useChain.getState().refreshStatusStrict();
        if (!refreshed) {
          setSettingsSaveErr("Ajustes guardados en el servidor, pero no se pudo confirmar el estado del Live. Las órdenes de un clic siguen bloqueadas hasta sincronizar.");
          return;
        }
      }
      toast({ tone: "buy", title: "Ajustes de trading guardados", body: "Aplicados inmediatamente a tus órdenes de un clic." });
      finishSettingsClose();
    } catch (err) {
      const apiErr = err as ApiError;
      const networkLost = hasServerChanges && (apiErr?.code === "OFFLINE" || apiErr?.status === 0 || apiErr?.status === 503);
      if (networkLost) {
        // Si se perdió conexión durante el PUT, no sabemos si llegó a aplicarse: comprobar estado real antes de rehabilitar
        const synced = await useChain.getState().refreshStatusStrict();
        setSettingsSaveErr(
          synced
            ? "Se perdió la conexión durante el guardado. Comprueba los valores actuales antes de operar."
            : "Se perdió la conexión durante el guardado y no se pudo confirmar el estado del Live. Las órdenes de un clic siguen bloqueadas hasta sincronizar.",
        );
      } else {
        if (hasServerChanges) useChain.getState().abortSettingsSave();
        setSettingsSaveErr(apiErr?.message || "No se pudieron guardar los ajustes.");
      }
    } finally {
      setSavingSettings(false);
    }
  };

  if (!ready || prefs.x < 0) return null;
  const busy = !!pending || !slip || blocked || savingSettings || settingsPending;
  const isPillOnly = prefs.min && !settingsOpen;
  const panelWidth = isPillOnly ? INSTANT_PILL_W : prefs.min && settingsOpen ? Math.max(prefs.w, INSTANT_SETTINGS_MIN_W) : prefs.w;
  const maxViewportH = typeof window !== "undefined" ? Math.max(200, Math.floor(window.innerHeight / uiZoom() - 42)) : 640;
  const panelHeight = canResizeHeight ? Math.min(prefs.h, maxViewportH) : undefined;
  const primaryCorner: ResizeCorner =
    typeof window !== "undefined"
      ? choosePrimaryResizeCorner(
          { x: prefs.x, y: prefs.y, w: panelWidth, h: panelHeight ?? prefs.h },
          { width: window.innerWidth, height: window.innerHeight, zoom: uiZoom() },
        )
      : "nw";
  const primarySide: "w" | "e" = primaryCorner.endsWith("w") ? "w" : "e";

  const label = (t: string, hint: string) => (
    <p className="mt-2.5 mb-1.5 flex items-baseline justify-between gap-2 text-[12px] font-medium">
      <span>{t}</span>
      <span className="truncate text-[11px] font-normal text-faint">{hint}</span>
    </p>
  );

  const jitoStatusLabel = baseline
    ? baseline.jitoEnabled
      ? chainJito?.simulated
        ? "Jito activo · simulado"
        : "Jito activo"
      : "Jito apagado"
    : null;

  const renderCornerHandle = (corner: ResizeCorner) => {
    const isPrimary = corner === primaryCorner;
    const cfg = CORNER_CLS[corner];
    if (isPrimary) {
      return (
        <div
          key={corner}
          role="separator"
          tabIndex={0}
          data-resize-edge={corner}
          aria-label="Redimensionar Instant Trade"
          aria-valuetext={`${Math.round(prefs.w)} por ${Math.round(prefs.h)} píxeles`}
          title={`Arrastra para cambiar ancho y alto (teclado: flechas ±${KEYBOARD_RESIZE_STEP} px, Inicio restablece)`}
          onPointerDown={onResizePointerDown}
          onKeyDown={onResizeKey}
          onClick={(e) => e.stopPropagation()}
          className={`group absolute ${cfg.pos} ${cfg.cursor} ${cfg.pad} z-30 grid size-5 touch-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]`}
        >
          <svg viewBox="0 0 10 10" className={`size-2.5 text-muted transition-colors group-hover:text-fg ${cfg.rot}`} aria-hidden>
            <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </div>
      );
    }
    return (
      <div
        key={corner}
        aria-hidden
        data-resize-edge={corner}
        onPointerDown={onResizePointerDown}
        onClick={(e) => e.stopPropagation()}
        className={`absolute ${cfg.pos} ${cfg.cursor} z-20 size-3.5 touch-none`}
      />
    );
  };

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Instant Trade"
      data-instant-w={Math.round(panelWidth)}
      data-instant-h={Math.round(prefs.h)}
      data-wallets-open={prefs.walletsOpen ? "1" : "0"}
      data-resize-corner={primaryCorner}
      className="@container fixed z-[60] flex flex-col overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--glass-strong)] shadow-[var(--shadow-float)] backdrop-blur-md transition-[box-shadow,border-color] duration-150"
      style={{
        left: prefs.x,
        top: prefs.y,
        width: panelWidth,
        height: panelHeight,
        maxHeight: maxViewportH,
      }}
    >
      {/* Cabecera arrastrable */}
      <div
        onPointerDown={onDragStart}
        className={`flex shrink-0 cursor-grab touch-none items-center gap-1.5 px-3 py-2 select-none active:cursor-grabbing ${!isPillOnly ? "border-b border-line/70" : ""}`}
      >
        <GripHorizontal className="size-4 shrink-0 text-faint" aria-hidden />
        <Zap className="size-3.5 shrink-0 text-accent" aria-hidden />
        <span className="text-[13px] font-semibold whitespace-nowrap">Instant Trade</span>
        <span className="chip num ml-0.5 h-5 shrink-0 px-1.5 text-[10.5px]" title={`${selected.length} wallets seleccionadas`}>
          {selected.length}
        </span>
        {devSelected && (
          <span className="chip h-5 shrink-0 border-accent-a/35 bg-[color-mix(in_oklab,var(--accent-a)_12%,transparent)] px-1.5 text-[10px] font-medium text-accent-a" title="La wallet dev está incluida en la selección">
            dev
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => (settingsOpen ? closeSettings() : openSettings())}
            aria-expanded={settingsOpen}
            aria-label="Ajustes de trading"
            title="Ajustes de trading (slippage, priority fee, Jito y montos rápidos)"
            className={`btn-ghost grid size-7 place-items-center rounded-md ${settingsOpen ? "bg-fill-hi text-accent" : ""}`}
          >
            <SlidersHorizontal className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (savingSettings) return;
              if (settingsOpen) closeSettings(false);
              save({ min: !prefs.min });
            }}
            aria-label={prefs.min ? "Expandir panel" : "Minimizar panel"}
            className="btn-ghost grid size-7 place-items-center rounded-md"
          >
            <Minus className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Aviso persistente si el PUT guardó pero falló la sincronización de `/chain/status` */}
      {!isPillOnly && settingsRefreshFailed && !settingsOpen && (
        <div role="alert" className="mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-warn/35 bg-[var(--warn-soft)] px-2.5 py-1.5 text-[11px] text-warn">
          <span>Ajustes guardados; sincronizando estado antes de operar.</span>
          <button type="button" onClick={() => void retrySync()} disabled={retryingSync} className="btn h-6 shrink-0 px-2 text-[10.5px] text-fg">
            {retryingSync ? <Loader2 className="size-3 animate-spin" aria-hidden /> : "Sincronizar"}
          </button>
        </div>
      )}

      {/* Vista de Ajustes funcionales (accesible incluso con el panel minimizado) */}
      {settingsOpen && (
        <div
          role="region"
          aria-label="Ajustes de trading del Instant Trade"
          onKeyDown={(e) => {
            if (e.key === "Escape" && !savingSettings) {
              e.stopPropagation();
              closeSettings();
            }
          }}
          className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 py-2.5 text-[12px]"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[12.5px] font-semibold text-fg">Ajustes de trading</p>
            <button type="button" onClick={() => closeSettings()} disabled={savingSettings} aria-label="Cerrar ajustes de trading" className="btn-ghost grid size-6 place-items-center rounded text-muted hover:text-fg disabled:opacity-40">
              <X className="size-3.5" />
            </button>
          </div>
          <p className="mb-2.5 text-[11px] leading-snug text-muted">
            Slippage, priority fee y propina son preferencias personales de tu cuenta para órdenes de un clic. Los montos rápidos se comparten con Mis wallets.
          </p>

          {loadingSettings && !draft && (
            <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-muted" aria-busy="true">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Cargando ajustes…
            </div>
          )}

          {settingsLoadErr && !draft && (
            <div role="alert" className="space-y-2 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-2.5 text-[11.5px] text-sell">
              <p>{settingsLoadErr}</p>
              <button type="button" onClick={() => void loadTradingSettings()} className="btn h-7 gap-1.5 px-2.5 text-[11.5px] text-fg">
                <RotateCcw className="size-3" aria-hidden /> Reintentar
              </button>
            </div>
          )}

          {draft && baseline && validation && (
            <form onSubmit={submitSettings} noValidate className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="it-slip-buy" className="mb-1 block text-[11px] font-medium text-muted">
                    Slippage compra (%)
                  </label>
                  <input
                    id="it-slip-buy"
                    inputMode="decimal"
                    value={draft.buy}
                    onChange={(e) => setDraft({ ...draft, buy: e.target.value })}
                    disabled={savingSettings}
                    aria-invalid={!!validation.errors.buy}
                    className="field num h-8 px-2 text-[12px]"
                  />
                  {validation.errors.buy ? (
                    <p role="alert" className="mt-0.5 text-[10.5px] text-sell">{validation.errors.buy}</p>
                  ) : validation.parsed.buy === 100 ? (
                    <p className="mt-0.5 flex items-center gap-1 text-[10.5px] text-warn">
                      <TriangleAlert className="size-3 shrink-0" aria-hidden /> Al 100 % puedes gastar hasta el doble.
                    </p>
                  ) : (
                    <p className="mt-0.5 text-[10.5px] text-faint">0,1 a 100 %, pasos de 0,1 %.</p>
                  )}
                </div>

                <div>
                  <label htmlFor="it-slip-sell" className="mb-1 block text-[11px] font-medium text-muted">
                    Slippage venta (%)
                  </label>
                  <input
                    id="it-slip-sell"
                    inputMode="decimal"
                    value={draft.sell}
                    onChange={(e) => setDraft({ ...draft, sell: e.target.value })}
                    disabled={savingSettings}
                    aria-invalid={!!validation.errors.sell}
                    className="field num h-8 px-2 text-[12px]"
                  />
                  {validation.errors.sell ? (
                    <p role="alert" className="mt-0.5 text-[10.5px] text-sell">{validation.errors.sell}</p>
                  ) : validation.parsed.sell === 100 ? (
                    <p className="mt-0.5 flex items-center gap-1 text-[10.5px] text-warn">
                      <TriangleAlert className="size-3 shrink-0" aria-hidden /> Al 100 % vendes sin mínimo de SOL.
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="it-prio" className="mb-1 block text-[11px] font-medium text-muted">
                    Priority fee (SOL)
                  </label>
                  <input
                    id="it-prio"
                    inputMode="decimal"
                    value={draft.prio}
                    onChange={(e) => setDraft({ ...draft, prio: e.target.value })}
                    disabled={savingSettings}
                    aria-invalid={!!validation.errors.prio}
                    className="field num h-8 px-2 text-[12px]"
                  />
                  {validation.errors.prio ? (
                    <p role="alert" className="mt-0.5 text-[10.5px] text-sell">{validation.errors.prio}</p>
                  ) : (
                    <p className="mt-0.5 text-[10.5px] text-faint">0 a 0,1 SOL por tx.</p>
                  )}
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-1">
                    <label htmlFor="it-jito" className="block text-[11px] font-medium text-muted">
                      Propina Jito (SOL)
                    </label>
                    {jitoStatusLabel && (
                      <span className={`chip h-4 px-1 text-[9.5px] ${baseline.jitoEnabled ? "border-buy/30 text-buy" : "text-faint"}`}>
                        {jitoStatusLabel}
                      </span>
                    )}
                  </div>
                  <input
                    id="it-jito"
                    inputMode="decimal"
                    value={draft.jitoTip}
                    onChange={(e) => setDraft({ ...draft, jitoTip: e.target.value })}
                    disabled={savingSettings}
                    aria-invalid={!!validation.errors.jitoTip}
                    className="field num h-8 px-2 text-[12px]"
                  />
                  {validation.errors.jitoTip ? (
                    <p role="alert" className="mt-0.5 text-[10.5px] text-sell">{validation.errors.jitoTip}</p>
                  ) : baseline.jitoEnabled && validation.parsed.jitoTip > 0.01 ? (
                    <p className="mt-0.5 text-[10.5px] text-warn">Más de 0,01 SOL por operación.</p>
                  ) : !baseline.jitoEnabled ? (
                    <p className="mt-0.5 text-[10.5px] text-faint">Jito apagado: se guardará para cuando se active.</p>
                  ) : (
                    <p className="mt-0.5 text-[10.5px] text-faint">Por operación.</p>
                  )}
                </div>
              </div>

              <div className="border-t border-line/70 pt-2">
                <p className="mb-1.5 text-[11px] font-medium text-muted">Montos rápidos de compra (SOL · compartidos con Live)</p>
                <div className="grid grid-cols-4 gap-1.5">
                  {draft.presets.map((val, i) => (
                    <div key={i}>
                      <input
                        aria-label={`Monto rápido ${i + 1}, en SOL`}
                        inputMode="decimal"
                        value={val}
                        onChange={(e) => {
                          const next: [string, string, string, string] = [...draft.presets];
                          next[i] = e.target.value;
                          setDraft({ ...draft, presets: next });
                        }}
                        disabled={savingSettings}
                        aria-invalid={!!validation.errors.presets[i]}
                        className="field num h-8 px-1.5 text-center text-[12px]"
                      />
                    </div>
                  ))}
                </div>
                {validation.errors.presets.some(Boolean) && (
                  <p role="alert" className="mt-1 text-[10.5px] text-sell">Cada monto rápido debe ser decimal simple mayor que 0 y hasta 9 decimales de SOL.</p>
                )}
              </div>

              {settingsSaveErr && (
                <div role="alert" className="space-y-1.5 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] px-2.5 py-1.5 text-[11.5px] text-sell">
                  <p>{settingsSaveErr}</p>
                  {settingsRefreshFailed && (
                    <button type="button" onClick={() => void retrySync()} disabled={retryingSync} className="btn h-6 gap-1 px-2 text-[11px] text-fg">
                      {retryingSync ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <RotateCcw className="size-3" aria-hidden />}
                      Reintentar sincronización
                    </button>
                  )}
                </div>
              )}

              <div className="sticky bottom-0 -mx-3 mt-2 flex items-center justify-end gap-2 border-t border-line/60 bg-[var(--glass-strong)] px-3 pt-2 pb-0.5">
                <button type="button" onClick={() => closeSettings()} disabled={savingSettings} className="btn h-8 px-3 text-[12px]">
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingSettings || !settingsDirty || !validation.valid}
                  className="btn btn-primary h-8 gap-1.5 px-3 text-[12px] font-semibold disabled:opacity-45"
                >
                  {savingSettings ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Save className="size-3.5" aria-hidden />}
                  Guardar
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Cuerpo principal de operación */}
      {!prefs.min && !settingsOpen && (
        <div className="scroll-thin flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3">
          <div className="shrink-0">
            {label("Comprar", slip?.buy === 100 ? "Hasta el doble de SOL" : "SOL en cada wallet")}
            <div className="grid grid-cols-2 gap-1.5 @[295px]:grid-cols-4">
              {presets.map((a, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => fire({ kind: "buy", i })}
                  disabled={busy || selected.length === 0 || !Number.isFinite(presetLamports(a))}
                  aria-label={`Comprar ${a} SOL en cada wallet`}
                  className={`btn btn-buy h-10 justify-center px-2 ${pending === `buy-${i}` ? "animate-pulse" : ""}`}
                >
                  <span className="num text-[13px] leading-none font-medium">{a}</span>
                </button>
              ))}
            </div>

            {label("Vender", slip?.sell === 100 ? "Sin mínimo de SOL" : `% de cada wallet · ${holding}/${selected.length} con tokens`)}
            <div className="grid grid-cols-2 gap-1.5 @[295px]:grid-cols-4">
              {SELL_PCTS.map((p, i) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => fire({ kind: "sell", i })}
                  disabled={busy || holding === 0}
                  aria-label={`Vender el ${p} % de cada wallet`}
                  className={`btn btn-sell h-10 justify-center px-2 ${pending === `sell-${i}` ? "animate-pulse" : ""}`}
                >
                  <span className="num text-[13px] leading-none font-medium">{p}%</span>
                </button>
              ))}
            </div>

            {label("Dev", devHolding.length ? "% de la dev" : "la dev no tiene tokens")}
            <div className="grid grid-cols-3 gap-1.5">
              {DEV_PCTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => fire({ kind: "dev", pct: p })}
                  disabled={busy || devHolding.length === 0}
                  aria-label={`Vender el ${p} % de la dev`}
                  className={`btn h-9 text-[13px] text-accent-a ${pending === `dev-${p}` ? "animate-pulse" : ""}`}
                >
                  <span className="num">{p}%</span>
                </button>
              ))}
            </div>
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-[12px]" title="«Vender dev» y «Nuke all» venden al primer clic, sin pedir confirmación">
              <input
                type="checkbox"
                checked={prefs.degen}
                onChange={(e) => {
                  setConfirm(null);
                  save({ degen: e.target.checked });
                }}
                className="size-3.5 shrink-0 accent-[var(--sell)]"
              />
              <span className="shrink-0 font-medium">Modo degen</span>
              <span className={`truncate text-[11px] ${prefs.degen ? "text-sell" : "text-faint"}`}>{prefs.degen ? "Un clic vende, sin confirmar" : "Vender sin confirmar"}</span>
            </label>
            <div className="mt-1.5 grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => twoStep({ kind: "dev", pct: 100 })}
                disabled={busy || devHolding.length === 0}
                title="Vende el 100 % de la dev"
                className={`btn h-9 text-[13px] ${confirm === "dev-100" ? "btn-sell" : "text-accent-a"} ${pending === "dev-100" ? "animate-pulse" : ""}`}
              >
                {confirm === "dev-100" ? "¿Seguro? Otra vez" : "Vender dev"}
              </button>
              <button
                type="button"
                onClick={() => twoStep({ kind: "nuke" })}
                disabled={busy || allHolding.length === 0}
                title={`Vende el 100 % de todas tus wallets con tokens, dev incluida${prefs.degen ? ". Modo degen: al primer clic" : ""}`}
                className={`btn h-9 text-[13px] font-semibold ${confirm === "nuke" || prefs.degen ? "btn-sell" : "text-sell"} ${pending === "nuke" ? "animate-pulse" : ""}`}
              >
                {confirm === "nuke" ? "¿Seguro? Otra vez" : "Nuke all"}
              </button>
            </div>
          </div>

          {/* Barra de selección de wallets con plegado explícito */}
          <div className="mt-3 shrink-0 space-y-1.5 border-t border-line/60 pt-2.5 text-[11.5px]">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => save({ walletsOpen: !prefs.walletsOpen })}
                  aria-expanded={prefs.walletsOpen}
                  aria-controls="instant-wallets-list"
                  className="inline-flex h-6 items-center gap-1 rounded-[var(--radius-xs)] bg-fill px-1.5 text-[11px] font-medium text-fg transition-colors hover:bg-fill-hi"
                >
                  {prefs.walletsOpen ? <ChevronUp className="size-3.5 text-muted" aria-hidden /> : <ChevronDown className="size-3.5 text-muted" aria-hidden />}
                  {prefs.walletsOpen ? "Ocultar wallets" : "Mostrar wallets"}
                </button>
                <span className="num text-faint" title="Wallets seleccionadas respecto al total">
                  {selected.length}/{sortedWallets.length}
                </span>
                {devSelected && (
                  <span className="chip h-4 border-accent-a/35 bg-[color-mix(in_oklab,var(--accent-a)_12%,transparent)] px-1 text-[9.5px] font-medium text-accent-a">
                    dev incluida
                  </span>
                )}
              </div>
              <span className={`num shrink-0 whitespace-nowrap ${pnl >= 0 ? "text-buy" : "text-sell"}`} title="P&L en vivo de las wallets seleccionadas">
                P&L <LiveNumber value={pnl} format={(v) => `${v >= 0 ? "+" : "-"}${fmtSol(Math.abs(v))}`} />
              </span>
            </div>

            <div className="flex items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setPicked(nonDevIds)}
                disabled={nonDevIds.length === 0}
                className="text-accent hover:underline disabled:opacity-40"
                title="Seleccionar todas menos la dev"
              >
                Todas
              </button>
              <span className="text-faint">·</span>
              <button
                type="button"
                onClick={() => setPicked([])}
                disabled={selected.length === 0}
                className="text-muted hover:text-fg disabled:opacity-40"
                title="Deseleccionar todas"
              >
                Ninguna
              </button>
            </div>
          </div>

          {prefs.walletsOpen && (
            <ul
              id="instant-wallets-list"
              aria-label="Wallets del Instant Trade"
              className="scroll-thin mt-1.5 min-h-[76px] flex-1 overflow-y-auto rounded-[var(--radius-sm)] border border-line bg-surface-2/40"
            >
              {sortedWallets.length === 0 && <li className="px-2.5 py-3 text-center text-[11.5px] text-muted">Este token no tiene wallets. Añádelas en «Mis wallets».</li>}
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
          )}

          <div className="mt-2 shrink-0 pr-4 text-[11px] text-muted">
            <p>
              {settingsPending ? (
                "Sincronizando ajustes con el servidor…"
              ) : slip ? (
                <>
                  Slippage {slip.buy.toLocaleString("es-ES")} % compra y {slip.sell.toLocaleString("es-ES")} % venta
                </>
              ) : (
                "Esperando el slippage de Ajustes…"
              )}
            </p>
            {(blocked || tip > 0n) && (
              <p className="mt-0.5 leading-snug text-faint">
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
        </div>
      )}

      {/* Tiradores de redimensionado: los 4 bordes y 4 esquinas cuando el alto es manual; solo ancho en vistas de alto automático */}
      {!prefs.min && canResizeHeight && (
        <>
          <div
            aria-hidden
            data-resize-edge="n"
            onPointerDown={onResizePointerDown}
            onClick={(e) => e.stopPropagation()}
            className="absolute top-0 right-5 left-5 z-20 h-1.5 cursor-ns-resize touch-none"
          />
          <div
            aria-hidden
            data-resize-edge="s"
            onPointerDown={onResizePointerDown}
            onClick={(e) => e.stopPropagation()}
            className="absolute right-5 bottom-0 left-5 z-20 h-1.5 cursor-ns-resize touch-none"
          />
          <div
            aria-hidden
            data-resize-edge="e"
            onPointerDown={onResizePointerDown}
            onClick={(e) => e.stopPropagation()}
            className="absolute top-5 right-0 bottom-5 z-20 w-1.5 cursor-ew-resize touch-none"
          />
          <div
            aria-hidden
            data-resize-edge="w"
            onPointerDown={onResizePointerDown}
            onClick={(e) => e.stopPropagation()}
            className="absolute top-5 bottom-5 left-0 z-20 w-1.5 cursor-ew-resize touch-none"
          />
          {(["nw", "ne", "sw", "se"] as ResizeCorner[]).map(renderCornerHandle)}
        </>
      )}

      {!isPillOnly && !canResizeHeight && (
        <>
          {(["w", "e"] as const).map((side) =>
            side === primarySide ? (
              <div
                key={side}
                role="separator"
                tabIndex={0}
                data-resize-edge={side}
                aria-orientation="vertical"
                aria-label="Redimensionar Instant Trade"
                aria-valuetext={`${Math.round(prefs.w)} píxeles de ancho (alto automático)`}
                title={`Arrastra para cambiar el ancho (teclado: flechas izquierda/derecha ±${KEYBOARD_RESIZE_STEP} px, Inicio restablece)`}
                onPointerDown={onResizePointerDown}
                onKeyDown={onResizeKey}
                onClick={(e) => e.stopPropagation()}
                className={`group absolute top-9 bottom-3 z-20 flex w-2.5 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)] ${side === "w" ? "left-0" : "right-0"}`}
              >
                <span aria-hidden className="h-7 w-0.5 rounded-full bg-faint/60 transition-colors group-hover:bg-fg" />
              </div>
            ) : (
              <div
                key={side}
                aria-hidden
                data-resize-edge={side}
                onPointerDown={onResizePointerDown}
                onClick={(e) => e.stopPropagation()}
                className={`absolute top-9 bottom-3 z-20 w-1.5 cursor-ew-resize touch-none ${side === "w" ? "left-0" : "right-0"}`}
              />
            ),
          )}
        </>
      )}
    </div>
  );
}
