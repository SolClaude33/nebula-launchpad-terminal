"use client";

// Paso 3 · Wallets: papel, delay (en Pro), venta programada (incluida la dev) y compra en SOL de cada wallet.
// Incluye edición múltiple explícita (protegiendo siempre la wallet dev y sin activar ventas por accidente),
// resumen de costes vivo y detección visible de saldo insuficiente con financiación directa desde el funder.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Coins, Diamond, Landmark, Layers, Search, Shield, TriangleAlert, X, Zap } from "lucide-react";
import type { FolderDto } from "@nebula/shared";
import { api } from "@/lib/api";
import {
  MAX_BUNDLE_BUYS,
  MAX_DELAY_MS,
  MAX_SELL_MS,
  bundleAmounts,
  buysAfterCreate,
  delayOf,
  fieldErrors,
  fmtAfter,
  fmtMc,
  fmtMs,
  fundingNeeds,
  num,
  patchAmount,
  patchSell,
  planAmounts,
  sellOf,
  sellOk,
  sellRaw,
  solText,
  toLamports,
  useDraft,
  type SellDraft,
} from "@/lib/draft";
import { bulkApplySell, bulkAssignRole, bulkClearSell, bulkSetAmount, bulkSetDelay, clearLatentSells, safeBulkTargets, type BulkRole } from "@/lib/draft-bulk";
import { fmtLamports, useBundleTip, useJitoTip } from "@/lib/chain";
import { DisperseDialog } from "@/components/wallets/funds-dialogs";
import { FieldCard } from "./ui";
import { useLaunchData } from "./use-launch-data";
import { useLaunchCosts } from "./summary";

type Role = "none" | "dev" | "bundle" | "snipe";
const TONE: Record<Role, string> = { none: "var(--c-gray)", dev: "var(--c-purple)", bundle: "var(--c-mint)", snipe: "var(--c-green)" };
const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "N/D");
const ROW_GRID = "grid grid-cols-[minmax(0,1fr)_74px_200px_88px] @[848px]:grid-cols-[minmax(128px,1fr)_82px_202px_74px_200px_88px] items-center gap-x-2 @[848px]:gap-x-2.5 gap-y-1.5";
const tc = (tone: string) => ({ "--tc": tone }) as React.CSSProperties;

export function StepWallets({ compact = false }: { compact?: boolean }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { wallets, balances, addressOf, byId, loaded, refresh } = useLaunchData();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const costs = useLaunchCosts();

  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const [folders, setFolders] = useState<FolderDto[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [bulkAmt, setBulkAmt] = useState("0,1");
  const [bulkDelay, setBulkDelay] = useState("500");
  const [bulkSell, setBulkSell] = useState<{ by: "time" | "mc"; ms: string; mcK: string; pct: string }>({ by: "time", ms: "30000", mcK: "50", pct: "100" });
  const [funding, setFunding] = useState(false);

  useEffect(() => {
    api<{ folders: FolderDto[] }>("/folders").then((r) => setFolders(r.folders), () => {});
  }, []);

  const buys = buysAfterCreate(d);
  const pro = d.launchMode === "pro";
  const bundle = d.bundle ?? [];
  const roleOf = (id: string): Role => (id === d.devWalletId ? "dev" : bundle.includes(id) ? "bundle" : d.plan.includes(id) ? "snipe" : "none");
  const badgeOf = (id: string) => {
    const r = roleOf(id);
    return r === "dev" ? "D" : r === "bundle" ? `B${bundle.indexOf(id) + 1}` : r === "snipe" ? `S${d.plan.indexOf(id) + 1}` : "";
  };
  const usable = useMemo(() => wallets.filter((w) => w.kind === "wallet" && !w.archived), [wallets]);
  const funders = useMemo(() => wallets.filter((w) => w.kind === "funder" && !w.archived), [wallets]);
  const roles = [...new Set(usable.map((w) => w.role).filter(Boolean))] as string[];
  const shown = usable
    .filter((w) => (filter === "all" ? true : filter === "assigned" ? roleOf(w.id) !== "none" : filter.startsWith("role:") ? w.role === filter.slice(5) : w.folderIds.includes(filter.slice(7))))
    .filter((w) => !q.trim() || `${w.label} ${w.address}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => Number(b.role === "dev") - Number(a.role === "dev") || a.label.localeCompare(b.label, "es"));

  // Saldo insuficiente en vivo por wallet
  const needs = fundingNeeds(d, { balances, addressOf, tipLamports: jitoTip, bundleTipLamports: bundleTip });
  const needById = useMemo(() => new Map(needs.map((n) => [n.walletId, n])), [needs]);
  const shortList = needs.filter((n) => n.short > 0n);
  const shortTotal = shortList.reduce((a, n) => a + n.short, 0n);
  const maxShort = shortList.reduce((a, n) => (n.short > a ? n.short : a), 0n);

  // Selección para edición múltiple: siempre excluye la dev
  const safeSelected = useMemo(() => safeBulkTargets(d, selectedIds).filter((id) => usable.some((w) => w.id === id)), [d, selectedIds, usable]);
  const selSet = useMemo(() => new Set(safeSelected), [safeSelected]);
  const selectableShown = useMemo(() => shown.filter((w) => w.id !== d.devWalletId), [shown, d.devWalletId]);
  const allShownSelected = selectableShown.length > 0 && selectableShown.every((w) => selSet.has(w.id));
  const toggleSelect = (id: string) => {
    if (id === d.devWalletId) return;
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };
  const toggleSelectAllShown = () => {
    if (allShownSelected) {
      const drop = new Set(selectableShown.map((w) => w.id));
      setSelectedIds((cur) => cur.filter((id) => !drop.has(id)));
    } else {
      setSelectedIds((cur) => [...new Set([...cur, ...selectableShown.map((w) => w.id)])]);
    }
  };

  const bA = bundleAmounts(d);
  const sA = planAmounts(d);
  const amountOf = (id: string): string => {
    if (d.amountMode === "fixed") return d.fixedAmount;
    if (d.amountMode === "custom") return d.amounts?.[id] ?? d.fixedAmount;
    const i = bundle.indexOf(id);
    const k = d.plan.indexOf(id);
    return solText(i >= 0 ? bA[i] : k >= 0 ? sA[k] : toLamports(d.rangeMin));
  };
  const sum = (l: bigint[]) => l.reduce((a, x) => a + x, 0n);
  const totalBuys = sum(bA) + sum(sA);
  const setSell = (id: string, p: Partial<SellDraft>) => set(patchSell(useDraft.getState().draft, id, p));
  const setDelay = (id: string, value: string) => {
    const cur = useDraft.getState().draft;
    if (cur.launchMode === "pro") set({ delaysMs: { ...cur.delaysMs, [id]: value } });
    else if (value.trim()) set({ launchMode: "pro", delaysMs: { [id]: value } });
  };

  const assign = (id: string, role: Role) => {
    setBulkNotice(null);
    let dev = d.devWalletId === id ? "" : d.devWalletId;
    let nb = bundle.filter((x) => x !== id);
    let np = d.plan.filter((x) => x !== id);
    if (role === "dev") {
      dev = id;
      setSelectedIds((cur) => cur.filter((x) => x !== id));
    } else if (role === "bundle") {
      if (bundle.includes(id)) return;
      if (nb.length >= MAX_BUNDLE_BUYS) return;
      nb = [...nb, id];
    } else if (role === "snipe") {
      if (d.plan.includes(id)) return;
      np = [...np, id];
    }
    const clearedSells = role === "none" ? clearLatentSells(d, [id]) : undefined;
    set({ devWalletId: dev, bundle: nb, plan: np, ...(clearedSells ? { sells: clearedSells } : {}) });
  };

  const applyBulkRole = (role: BulkRole) => {
    const res = bulkAssignRole(useDraft.getState().draft, safeSelected, role);
    if (!res.ok) {
      setBulkNotice(res.error ?? "No se pudo aplicar el cambio de papel al lote.");
      return;
    }
    setBulkNotice(null);
    set(res.patch);
  };

  const allToSnipe = () => {
    const ids = shown.map((w) => w.id).filter((id) => roleOf(id) === "none");
    if (ids.length) set({ plan: [...d.plan, ...ids] });
  };

  const opt = (id: string, r: Role, label: string, disabled: boolean, title?: string) => {
    const on = roleOf(id) === r;
    return (
      <button key={r} type="button" role="radio" aria-checked={on} disabled={disabled && !on} title={title} onClick={() => assign(id, r)} className="ropt">
        {label}
      </button>
    );
  };

  const sellBadge = (id: string) => {
    const s = sellOf(d, id);
    if (!sellOk(s)) return null;
    const at = s.kind === "time" ? fmtAfter(s.afterMs) : fmtMc(s.mcUsd);
    return <span className="chip chip-sell h-4 shrink-0 px-1 text-[9.5px]">{s.pct}% · {at}</span>;
  };

  const roleCard = (title: string, icon: React.ReactNode, ids: string[], hint: string, total: bigint, amount: (id: string) => string, empty: string) => (
    <section aria-label={title} className="rcard p-2.5">
      <header className="flex items-center gap-2.5">
        <span aria-hidden className={`tile size-8 ${ids.length ? "" : "tile-off"}`}>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] leading-tight font-semibold">{title}</p>
          <p className="num text-[11.5px] leading-tight text-muted">{hint}</p>
        </div>
        <span className={`num text-[13.5px] font-semibold ${ids.length ? "" : "text-faint"}`}>{ids.length ? fmtLamports(total, 3) : "0 SOL"}</span>
      </header>
      {ids.length === 0 ? (
        <p className="mt-2 rounded-[var(--radius-sm)] bg-fill px-2.5 py-1.5 text-[11.5px] text-faint">{empty}</p>
      ) : (
        <ul className="mt-2 space-y-1">
          {ids.map((id) => {
            const need = needById.get(id);
            return (
              <li key={id} className="flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-surface-2 py-1 pr-1 pl-1.5 text-[12.5px]">
                <span aria-hidden className="tile size-[22px] shrink-0 text-[9.5px] font-bold">
                  {badgeOf(id)}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium">{byId.get(id)?.label ?? "N/D"}</span>
                {need && need.short > 0n && (
                  <span className="chip chip-warn h-4 shrink-0 px-1 text-[9.5px]" title={`Faltan ${fmtLamports(need.short, 4)}`}>
                    saldo
                  </span>
                )}
                {sellBadge(id)}
                <span className="num shrink-0 text-[12px]">{amount(id)} SOL</span>
                <button onClick={() => assign(id, "none")} aria-label={`Quitar ${byId.get(id)?.label}`} className="btn-ghost grid size-6 shrink-0 place-items-center rounded text-faint hover:text-fg">
                  <X className="size-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  const stepError = fe.devBuy ?? fe.fixedAmount ?? fe.range ?? fe.amounts ?? fe.delays ?? fe.sells;
  const suffix = "num pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[11px] text-faint";
  const selectedActiveCount = safeSelected.filter((id) => roleOf(id) === "bundle" || roleOf(id) === "snipe").length;
  const selectedSnipeCount = safeSelected.filter((id) => roleOf(id) === "snipe").length;

  const walletsTable = (
    <section aria-label="Tus wallets" className={`@container isle flex min-w-0 flex-col${d.review?.includes("plan") || d.review?.includes("devWallet") ? " shadow-[inset_0_0_0_1px_var(--accent)]" : ""}`}>
      <div className="sec-head justify-between pr-4">
        <span>
          Tus wallets <span className="tracking-normal text-faint normal-case">· papel, delay, venta y compra de cada una</span>
        </span>
        {shortTotal > 0n && (
          <button type="button" onClick={() => setFunding(true)} disabled={funders.length === 0} className="chip chip-warn h-6 gap-1 px-2 text-[11px] font-semibold disabled:opacity-50" title="Abrir dispersión desde el funder">
            <TriangleAlert className="size-3" aria-hidden /> Faltan {fmtLamports(shortTotal, 3)} ({shortList.length})
          </button>
        )}
      </div>

      {/* Montos: el dev buy y el monto común de las demás */}
      <div className="px-4 py-2.5">
        <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[230px_minmax(0,1fr)] [&_.fcard]:h-full">
          <FieldCard id="devBuy" label="Dev buy" hint="con la creación" icon={<Diamond className="size-[18px]" strokeWidth={2.3} />} on={num(d.devBuy) > 0}>
            <span className="flex items-baseline gap-1.5">
              <input id="devBuy" inputMode="decimal" value={d.devBuy} onChange={(e) => set({ devBuy: e.target.value })} aria-invalid={!!fe.devBuy} className="fcard-input num !w-[92px]" />
              <span className="num text-[12px] text-faint">SOL</span>
            </span>
          </FieldCard>
          <div className="fcard">
            <span aria-hidden className={`tile size-9 ${buys ? "" : "tile-off"}`}>
              <Coins className="size-[18px]" strokeWidth={2.3} />
            </span>
            <div className="min-w-0 flex-1">
              <p id="amount-mode" className="text-[12px] leading-tight font-semibold text-muted">
                Compra por wallet <span className="text-[11.5px] font-normal text-faint">· bundle y snipe</span>
              </p>
              {buys ? (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <div role="radiogroup" aria-labelledby="amount-mode" className="seg">
                    {(["fixed", "range", "custom"] as const).map((m) => (
                      <button key={m} type="button" role="radio" aria-checked={d.amountMode === m} onClick={() => set({ amountMode: m })} className="h-7 px-2.5 text-[12px]" title={m === "fixed" ? "El mismo monto para todas" : m === "range" ? "Rampa fija del mínimo al máximo, sin azar" : "Un monto por wallet, en su fila"}>
                        {m === "fixed" ? "Fijo" : m === "range" ? "Rango" : "Por wallet"}
                      </button>
                    ))}
                  </div>
                  {d.amountMode === "range" ? (
                    <span className="flex items-center gap-1.5">
                      <input id="rangeMin" aria-label="Mínimo, en SOL" inputMode="decimal" value={d.rangeMin} onChange={(e) => set({ rangeMin: e.target.value })} aria-invalid={!!fe.range} className="field num h-8 w-[70px] text-right text-[12.5px]" />
                      <span className="text-faint"> a </span>
                      <input aria-label="Máximo, en SOL" inputMode="decimal" value={d.rangeMax} onChange={(e) => set({ rangeMax: e.target.value })} aria-invalid={!!fe.range} className="field num h-8 w-[70px] text-right text-[12.5px]" />
                      <span className="num text-[11px] text-faint">SOL</span>
                    </span>
                  ) : (
                    <span className="relative">
                      <input id="fixedAmount" aria-label={d.amountMode === "custom" ? "SOL por defecto para las wallets nuevas" : "SOL por wallet"} title={d.amountMode === "custom" ? "Monto por defecto: cada fila lleva el suyo" : undefined} inputMode="decimal" value={d.fixedAmount} onChange={(e) => set({ fixedAmount: e.target.value })} aria-invalid={!!fe.fixedAmount} className="field num h-8 w-[104px] pr-10 text-right text-[12.5px]" />
                      <span className={suffix}>SOL</span>
                    </span>
                  )}
                  {d.amountMode === "custom" && <span className="hidden text-[11.5px] text-faint min-[1500px]:inline">por defecto · cada fila lleva el suyo</span>}
                </div>
              ) : (
                <p className="mt-1 text-[13px] text-muted">Manual: solo compra la wallet dev.</p>
              )}
            </div>
          </div>
        </div>
        {stepError && <p className="mt-2 text-[12px] text-sell">{stepError}</p>}
      </div>

      {/* Buscador y filtros */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-1.5">
        <span className="relative min-w-[160px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o dirección" aria-label="Buscar wallets" className="field h-8 pl-8 text-[12.5px]" />
        </span>
        <select aria-label="Filtrar wallets" value={filter} onChange={(e) => setFilter(e.target.value)} className="field h-8 w-auto py-0 text-[12.5px]">
          <option value="all">Todas ({usable.length})</option>
          <option value="assigned">Asignadas</option>
          {roles.map((r) => (
            <option key={r} value={`role:${r}`}>
              Rol · {r}
            </option>
          ))}
          {folders
            .filter((f) => usable.some((w) => w.folderIds.includes(f.id)))
            .map((f) => (
              <option key={f.id} value={`folder:${f.id}`}>
                Carpeta · {f.name}
              </option>
            ))}
        </select>
        {buys && (
          <button type="button" onClick={allToSnipe} disabled={!shown.some((w) => roleOf(w.id) === "none")} className="btn h-8 text-[12px]" title="Las que se ven y aún no tienen papel">
            <Zap className="size-3.5 text-muted" aria-hidden /> Todas al snipe
          </button>
        )}
        <Link href="/wallets" className="btn btn-ghost h-8 text-[12px]">
          Gestionar wallets
        </Link>
      </div>

      {/* Barra de edición múltiple explícita (protege siempre la dev y no activa ventas sin pulsar su botón) */}
      {buys && safeSelected.length > 0 && (
        <div role="region" aria-label="Edición múltiple de wallets" className="mx-4 my-1.5 space-y-2 rounded-[var(--radius-md)] border border-accent/25 bg-surface-2 p-2.5 text-[12px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-fg">
              <span className="num">{safeSelected.length}</span> seleccionada{safeSelected.length === 1 ? "" : "s"}
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-muted">
              <Shield className="size-3 text-accent-a" aria-hidden /> Dev protegida (no entra en cambios en lote)
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1">
              <button type="button" onClick={() => applyBulkRole("bundle")} className="btn h-7 px-2.5 text-[11.5px]">
                A Bundle
              </button>
              <button type="button" onClick={() => applyBulkRole("snipe")} className="btn h-7 px-2.5 text-[11.5px]">
                A Snipe
              </button>
              <button type="button" onClick={() => applyBulkRole("none")} className="btn btn-ghost h-7 px-2 text-[11.5px]">
                Quitar papel
              </button>
              <button type="button" onClick={() => { setSelectedIds([]); setBulkNotice(null); }} className="btn btn-ghost h-7 px-2 text-[11.5px]">
                Limpiar
              </button>
            </div>
          </div>
          {bulkNotice && (
            <p role="alert" className="rounded-[var(--radius-xs)] border border-warn/30 bg-[var(--warn-soft)] px-2.5 py-1 text-[11.5px] text-warn">
              {bulkNotice}
            </p>
          )}
          {selectedActiveCount > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line pt-2">
              <span className="flex items-center gap-1">
                <input aria-label="Monto SOL para edición múltiple" inputMode="decimal" value={bulkAmt} onChange={(e) => setBulkAmt(e.target.value)} className="field num h-7 w-[64px] px-1.5 text-right text-[11.5px]" />
                <span className="text-[11px] text-faint">SOL</span>
                <button type="button" onClick={() => set(bulkSetAmount(useDraft.getState().draft, safeSelected, bulkAmt))} className="btn h-7 px-2 text-[11.5px]">
                  Aplicar monto
                </button>
              </span>

              {selectedSnipeCount > 0 && (
                <span className="flex items-center gap-1">
                  <input aria-label="Delay en ms para edición múltiple" inputMode="numeric" value={bulkDelay} onChange={(e) => setBulkDelay(e.target.value)} className="field num h-7 w-[60px] px-1.5 text-right text-[11.5px]" />
                  <span className="text-[11px] text-faint">ms</span>
                  <button type="button" onClick={() => set(bulkSetDelay(useDraft.getState().draft, safeSelected, bulkDelay))} className="btn h-7 px-2 text-[11.5px]">
                    Aplicar delay
                  </button>
                </span>
              )}

              <span className="flex flex-wrap items-center gap-1">
                <input
                  aria-label={bulkSell.by === "time" ? "Tiempo en ms para venta múltiple" : "Market cap en K USD para venta múltiple"}
                  inputMode={bulkSell.by === "time" ? "numeric" : "decimal"}
                  value={bulkSell.by === "time" ? bulkSell.ms : bulkSell.mcK}
                  onChange={(e) => setBulkSell(bulkSell.by === "time" ? { ...bulkSell, ms: e.target.value } : { ...bulkSell, mcK: e.target.value })}
                  className="field num h-7 w-[64px] px-1.5 text-right text-[11.5px]"
                />
                <span role="radiogroup" aria-label="Tipo de venta múltiple" className="seg h-7">
                  <button type="button" role="radio" aria-checked={bulkSell.by === "time"} onClick={() => setBulkSell({ ...bulkSell, by: "time" })} className="num px-1.5 text-[10.5px]">
                    ms
                  </button>
                  <button type="button" role="radio" aria-checked={bulkSell.by === "mc"} onClick={() => setBulkSell({ ...bulkSell, by: "mc" })} className="num px-1.5 text-[10.5px]">
                    K$
                  </button>
                </span>
                <input aria-label="Porcentaje para venta múltiple" inputMode="decimal" value={bulkSell.pct} onChange={(e) => setBulkSell({ ...bulkSell, pct: e.target.value })} className="field num h-7 w-[44px] px-1 text-right text-[11.5px]" />
                <span className="text-[11px] text-faint">%</span>
                <button type="button" onClick={() => set(bulkApplySell(useDraft.getState().draft, safeSelected, bulkSell))} className="btn h-7 px-2 text-[11.5px] text-sell">
                  Aplicar venta ({selectedActiveCount})
                </button>
                <button type="button" onClick={() => set(bulkClearSell(useDraft.getState().draft, safeSelected))} className="btn btn-ghost h-7 px-2 text-[11.5px]">
                  Quitar venta
                </button>
              </span>
            </div>
          )}
        </div>
      )}

      <div aria-hidden className={`${ROW_GRID} py-1.5 pr-[calc(1rem+8px)] pl-4`}>
        <span className="telemetry col-start-1 row-start-1 flex items-center gap-2">
          {buys && (
            <input
              type="checkbox"
              checked={allShownSelected}
              onChange={toggleSelectAllShown}
              aria-label="Seleccionar todas las wallets visibles salvo la dev"
              title="Seleccionar visibles (sin dev) para edición múltiple"
              className="size-3.5 accent-[var(--accent)]"
            />
          )}
          Wallet
        </span>
        <span className="telemetry hidden text-center @[848px]:col-start-2 @[848px]:row-start-1 @[848px]:block">Delay (ms)</span>
        <span className="telemetry hidden @[848px]:col-start-3 @[848px]:row-start-1 @[848px]:block">Venta</span>
        <span className="telemetry col-start-2 row-start-1 text-right @[848px]:col-start-4">Saldo</span>
        <span className="telemetry col-start-3 row-start-1 text-center @[848px]:col-start-5">Papel</span>
        <span className="telemetry col-start-4 row-start-1 text-right @[848px]:col-start-6">Compra</span>
      </div>

      <ul id="plan" tabIndex={0} aria-label="Wallets y su papel" className={`scroll-thin relative overflow-y-scroll ${compact ? "max-h-[340px]" : "h-0 min-h-[168px] flex-auto"}`}>
        {!loaded && <li className="skeleton mx-6 my-3 h-10" />}
        {loaded && shown.length === 0 && (
          <li className="flex h-full flex-col items-center justify-center gap-2 px-4 py-6 text-center text-[13px] text-muted">
            {usable.length ? (
              "Ninguna wallet con este filtro."
            ) : (
              <>
                <p className="text-[16px] font-semibold text-fg">Aún no tienes wallets</p>
                <p>Necesitas una wallet dev para crear el token. Puedes añadir más para las compras.</p>
                <Link href="/wallets" className="btn btn-primary mt-2 h-9">
                  Crear o importar wallets
                </Link>
              </>
            )}
          </li>
        )}
        {shown.map((w) => {
          const r = roleOf(w.id);
          const isDev = w.id === d.devWalletId;
          const text = r === "dev" ? d.devBuy : amountOf(w.id);
          const delayInvalid = r === "snipe" && pro && Number.isNaN(delayOf(d, w.id));
          const sell = r !== "none" ? sellOf(d, w.id) : null;
          const rawSell = r !== "none" ? sellRaw(d, w.id) : undefined;
          const sellBy = sell?.kind ?? rawSell?.by ?? "time";
          const badSellVal = !!sell && Number.isNaN(sell.kind === "time" ? sell.afterMs : sell.mcUsd);
          const badSellPct = !!sell && Number.isNaN(sell.pct);
          const need = needById.get(w.id);

          return (
            <li key={w.id} style={tc(TONE[r])} className={`${ROW_GRID} relative py-[calc(4px+var(--air)/3)] pr-4 pl-4 ${r !== "none" ? "bg-surface-2/60 hover:bg-fill" : "hover:bg-fill"}`}>
              <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5">
                {buys && (
                  <input
                    type="checkbox"
                    checked={!isDev && selSet.has(w.id)}
                    disabled={isDev}
                    onChange={() => toggleSelect(w.id)}
                    aria-label={isDev ? `${w.label} protegida por ser dev` : `Seleccionar ${w.label} para edición múltiple`}
                    title={isDev ? "La wallet dev está protegida frente a cambios en lote" : "Seleccionar para edición múltiple"}
                    className="size-3.5 shrink-0 accent-[var(--accent)] disabled:opacity-30"
                  />
                )}
                <span aria-hidden className={`tile size-[24px] shrink-0 text-[10px] font-bold ${r === "none" ? "tile-off" : "role-badge"}`}>
                  {badgeOf(w.id)}
                </span>
                <span className="truncate text-[13px] font-medium">{w.label}</span>
                {w.role && <span className="chip h-[18px] shrink-0 px-1.5 text-[10px]">{w.role}</span>}
                <span className="num hidden shrink-0 text-[11px] text-faint min-[1720px]:inline">{short(w.address)}</span>
              </span>

              {r !== "none" && (
                <div className="col-span-full row-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 pl-[34px] @[848px]:contents">
                  <span className="flex items-center gap-1.5 @[848px]:col-start-2 @[848px]:row-start-1 @[848px]:justify-self-end">
                    <span aria-hidden className="telemetry text-[9.5px] @[848px]:hidden">Delay</span>
                    {r === "snipe" ? (
                      <span className="flex items-center gap-1">
                        <input
                          aria-label={`Delay antes de la compra de ${w.label}, en ms`}
                          inputMode="numeric"
                          value={pro ? (d.delaysMs?.[w.id] ?? "") : ""}
                          placeholder="0"
                          onChange={(e) => setDelay(w.id, e.target.value)}
                          aria-invalid={delayInvalid}
                          title={delayInvalid ? `De 0 a ${MAX_DELAY_MS.toLocaleString("es-ES")} ms` : pro ? "Espera antes de la compra en milisegundos" : "Espera antes de la compra en ms (escribir aquí pasa a modo Pro)"}
                          className="field num h-7 w-[58px] px-1.5 text-right text-[11.5px]"
                        />
                        <span className="num text-[11px] font-medium text-muted">ms</span>
                      </span>
                    ) : (
                      <span className="num text-right text-[11.5px] text-faint" title={r === "dev" ? "Entra en la transacción de creación (0 ms)" : "Entra en el mismo bloque que la creación (0 ms)"}>
                        0 ms
                      </span>
                    )}
                  </span>

                  <span className="flex items-center gap-1.5 @[848px]:col-start-3 @[848px]:row-start-1">
                    <span aria-hidden className="telemetry text-[9.5px] @[848px]:hidden">Venta</span>
                    <span className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        aria-label={`Venta programada de ${w.label}`}
                        checked={!!sell}
                        onChange={(e) => setSell(w.id, { on: e.target.checked })}
                        className="size-3.5 shrink-0 accent-[var(--sell)]"
                      />
                      <span className={`flex items-center gap-1 transition-opacity ${sell ? "opacity-100" : "opacity-65 focus-within:opacity-100 hover:opacity-90"}`}>
                        <input
                          aria-label={sellBy === "time" ? `Milisegundos hasta la venta de ${w.label}` : `Market cap en miles de USD para la venta de ${w.label}`}
                          inputMode={sellBy === "time" ? "numeric" : "decimal"}
                          value={sell ? (sellBy === "time" ? (rawSell?.ms ?? "") : (rawSell?.mcK ?? "")) : ""}
                          placeholder={sellBy === "time" ? (rawSell?.ms || "30000") : (rawSell?.mcK || "50")}
                          onChange={(e) => {
                            const v = e.target.value;
                            setSell(w.id, sellBy === "time" ? { ...(v.trim() ? { on: true } : {}), by: "time", ms: v } : { ...(v.trim() ? { on: true } : {}), by: "mc", mcK: v });
                          }}
                          aria-invalid={badSellVal}
                          title={sellBy === "time" ? `Tiempo en ms desde la creación (${sell ? `desde ${fmtMs(sell.minMs)} hasta ${fmtMs(MAX_SELL_MS)}` : `hasta ${fmtMs(MAX_SELL_MS)}`})` : "Market cap en miles de USD (50 = $50K)"}
                          className="field num h-7 w-[58px] px-1.5 text-right text-[11.5px]"
                        />
                        <span role="radiogroup" aria-label={`Tipo de venta de ${w.label}`} className="seg h-7 shrink-0">
                          <button type="button" role="radio" aria-checked={sellBy === "time"} onClick={() => setSell(w.id, { by: "time" })} className="num px-1.5 text-[10.5px] font-medium" title="Por tiempo: milisegundos desde la creación">
                            ms
                          </button>
                          <button type="button" role="radio" aria-checked={sellBy === "mc"} onClick={() => setSell(w.id, { by: "mc" })} className="num px-1.5 text-[10.5px] font-medium" title="Por market cap: miles de USD">
                            K$
                          </button>
                        </span>
                        <input
                          aria-label={`Porcentaje de venta de ${w.label}`}
                          inputMode="decimal"
                          value={sell ? (rawSell?.pct ?? "") : ""}
                          placeholder={rawSell?.pct || "100"}
                          onChange={(e) => {
                            const v = e.target.value;
                            setSell(w.id, { ...(v.trim() ? { on: true } : {}), pct: v });
                          }}
                          aria-invalid={badSellPct}
                          title="Porcentaje a vender (1 a 100)"
                          className="field num h-7 w-[42px] px-1 text-right text-[11.5px]"
                        />
                        <span className="num text-[11px] font-medium text-muted">%</span>
                      </span>
                    </span>
                  </span>
                </div>
              )}

              <span className="num col-start-2 row-start-1 text-right leading-tight @[848px]:col-start-4">
                <span className="block text-[12px]">{fmtLamports(balances[w.address], 3)}</span>
                {need && need.short > 0n && <span className="block text-[10px] font-medium text-warn">-{fmtLamports(need.short, 3).replace(" SOL", "")}</span>}
              </span>

              <span role="radiogroup" aria-label={`Papel de ${w.label}`} className="col-start-3 row-start-1 flex gap-0.5 rounded-[var(--radius-sm)] bg-[var(--field)] p-0.5 @[848px]:col-start-5">
                {opt(w.id, "none", "Libre", false, "Sin asignar")}
                {opt(w.id, "dev", "Dev", false, "Crea el token y hace el dev buy (solo una)")}
                {opt(w.id, "bundle", "Bundle", !buys || bundle.length >= MAX_BUNDLE_BUYS, !buys ? "Manual no tiene bundle" : bundle.length >= MAX_BUNDLE_BUYS ? `Máximo ${MAX_BUNDLE_BUYS} en el bundle` : "Compra atómica con la creación")}
                {opt(w.id, "snipe", "Snipe", !buys, !buys ? "Manual no tiene snipe" : "Compra justo después de la creación")}
              </span>

              {r === "none" ? (
                <span className="col-start-4 row-start-1 text-right text-[12px] text-faint @[848px]:col-start-6">Sin compra</span>
              ) : (
                <span className="relative col-start-4 row-start-1 @[848px]:col-start-6">
                  <input
                    aria-label={r === "dev" ? `Dev buy de ${w.label}, en SOL` : `SOL que compra ${w.label}`}
                    inputMode="decimal"
                    value={text}
                    onChange={(e) => (r === "dev" ? set({ devBuy: e.target.value }) : set(patchAmount(useDraft.getState().draft, w.id, e.target.value)))}
                    aria-invalid={r === "dev" ? !!fe.devBuy : !(num(text) > 0)}
                    title={r === "dev" ? "El dev buy, en la misma transacción que la creación" : d.amountMode === "custom" ? "Compra de esta wallet" : "Escribe aquí para darle un monto propio (pasa a «Por wallet»)"}
                    className="field num h-7 w-full pr-8 text-right text-[12px]"
                  />
                  <span className="num pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">SOL</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );

  if (compact) {
    return (
      <>
        {walletsTable}
        {funding && (
          <DisperseDialog
            funders={funders}
            targets={shortList.map((n) => byId.get(n.walletId)!).filter(Boolean)}
            defaultAmount={(Number(maxShort) / 1e9 + 0.0005).toFixed(4).replace(".", ",")}
            exactAmounts={Object.fromEntries(shortList.map((n) => [n.walletId, ((n.short + 99_999n) / 100_000n) * 100_000n]))}
            onClose={() => setFunding(false)}
            onDone={() => void refresh()}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_280px] xl:grid-cols-[minmax(0,1fr)_320px] min-[106rem]:grid-cols-[minmax(0,1fr)_28%]">
        {walletsTable}

        <aside aria-label="Catálogo del lanzamiento" className="isle flex min-h-0 flex-col">
          <p className="sec-head">
            Catálogo <span className="tracking-normal text-faint normal-case">· quién hace qué</span>
          </p>
          <div className="scroll-thin relative h-0 min-h-[240px] flex-auto space-y-2.5 overflow-y-auto px-4 py-3">
            <div id="devWallet" tabIndex={-1}>
              {roleCard("Dev", <Diamond className="size-4" strokeWidth={2.3} />, d.devWalletId ? [d.devWalletId] : [], "1 obligatoria · crea el token", toLamports(d.devBuy), () => d.devBuy, "Elige la wallet dev en la lista.")}
            </div>
            {buys ? (
              <>
                <div id="bundle" tabIndex={-1}>
                  {roleCard("Bundle", <Layers className="size-4" strokeWidth={2.3} />, bundle, `${bundle.length}/${MAX_BUNDLE_BUYS} · mismo bloque, atómico`, sum(bA), amountOf, "Opcional. Hasta 4 wallets.")}
                </div>
                {roleCard("Snipe", <Zap className="size-4" strokeWidth={2.3} />, d.plan, `${d.plan.length} · compran después, en orden`, sum(sA), amountOf, "Elige Snipe en la lista para añadir compras.")}
                <p className="px-1 text-[11.5px] text-faint">El orden del snipe y la línea de tiempo se ajustan en Parámetros.</p>
              </>
            ) : (
              <p className="px-1 text-[12px] text-muted">Modo Manual: solo la wallet dev. Cambia el modo en el paso Modo para añadir bundle o snipe.</p>
            )}
          </div>

          <div className="mt-auto space-y-1.5 border-t border-line px-4 py-2.5 text-[12px]">
            <p className="flex items-baseline justify-between">
              <span className="text-muted">Dev buy + compras</span>
              <span className="num text-[13.5px] font-semibold">{fmtLamports(toLamports(d.devBuy) + (buys ? totalBuys : 0n), 3)}</span>
            </p>
            <p className="flex items-baseline justify-between">
              <span className="text-muted">Total estimado (con fees y rent)</span>
              <span className="num font-semibold">≈ {fmtLamports(costs.total, 3)}</span>
            </p>
            {shortTotal > 0n && (
              <div className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] bg-[var(--warn-soft)] px-2.5 py-1.5 text-[11.5px] text-warn">
                <span className="num font-medium">Faltan {fmtLamports(shortTotal, 3)}</span>
                <button type="button" onClick={() => setFunding(true)} disabled={funders.length === 0} className="font-semibold underline underline-offset-2 disabled:opacity-40">
                  <Landmark className="mr-1 inline size-3" aria-hidden /> Financiar
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>

      {funding && (
        <DisperseDialog
          funders={funders}
          targets={shortList.map((n) => byId.get(n.walletId)!).filter(Boolean)}
          defaultAmount={(Number(maxShort) / 1e9 + 0.0005).toFixed(4).replace(".", ",")}
          exactAmounts={Object.fromEntries(shortList.map((n) => [n.walletId, ((n.short + 99_999n) / 100_000n) * 100_000n]))}
          onClose={() => setFunding(false)}
          onDone={() => void refresh()}
        />
      )}
    </>
  );
}
