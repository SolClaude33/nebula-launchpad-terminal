"use client";

// Paso 3 · Wallets: papel, delay (en Pro), venta programada (incluida la dev) y compra en SOL de cada wallet.
// Cada wallet se cataloga como dev (crea y hace el dev buy), bundle (entra atómica con la creación, máx. 4) o snipe
// (compra justo después). En pantallas anchas (@[820px]), Delay y Venta van en la misma fila a la izquierda de Saldo;
// en ventanas estrechas bajan a una sublínea compacta para mantener 0 scroll horizontal.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Coins, Diamond, Layers, Search, X, Zap } from "lucide-react";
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
import { fmtLamports } from "@/lib/chain";
import { FieldCard } from "./ui";
import { useLaunchData } from "./use-launch-data";

type Role = "none" | "dev" | "bundle" | "snipe";
/** El color de cada papel (el mismo que en la línea de tiempo y en Revisar). */
const TONE: Record<Role, string> = { none: "var(--c-gray)", dev: "var(--c-purple)", bundle: "var(--c-mint)", snipe: "var(--c-green)" };
const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "N/D");
const ROW_GRID = "grid grid-cols-[minmax(0,1fr)_70px_200px_88px] @[848px]:grid-cols-[minmax(112px,1fr)_82px_202px_70px_200px_88px] items-center gap-x-2 @[848px]:gap-x-2.5 gap-y-1.5";
const tc = (tone: string) => ({ "--tc": tone }) as React.CSSProperties;

export function StepWallets() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { wallets, balances, byId, loaded } = useLaunchData();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");
  const [folders, setFolders] = useState<FolderDto[]>([]);
  useEffect(() => {
    api<{ folders: FolderDto[] }>("/folders").then((r) => setFolders(r.folders), () => {});
  }, []);
  const buys = buysAfterCreate(d);
  const pro = d.launchMode === "pro";
  const bundle = d.bundle ?? [];
  const roleOf = (id: string): Role => (id === d.devWalletId ? "dev" : bundle.includes(id) ? "bundle" : d.plan.includes(id) ? "snipe" : "none");
  /** La insignia de la wallet en su papel: D, B1…B4, S1…Sn (la misma de la línea de tiempo). */
  const badgeOf = (id: string) => {
    const r = roleOf(id);
    return r === "dev" ? "D" : r === "bundle" ? `B${bundle.indexOf(id) + 1}` : r === "snipe" ? `S${d.plan.indexOf(id) + 1}` : "";
  };
  const usable = useMemo(() => wallets.filter((w) => w.kind === "wallet" && !w.archived), [wallets]);
  const roles = [...new Set(usable.map((w) => w.role).filter(Boolean))] as string[];
  const shown = usable
    .filter((w) => (filter === "all" ? true : filter === "assigned" ? roleOf(w.id) !== "none" : filter.startsWith("role:") ? w.role === filter.slice(5) : w.folderIds.includes(filter.slice(7))))
    .filter((w) => !q.trim() || `${w.label} ${w.address}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => Number(b.role === "dev") - Number(a.role === "dev") || a.label.localeCompare(b.label, "es"));

  // Lo que compra cada wallet ahora mismo (en texto), según el modo de monto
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
    let dev = d.devWalletId === id ? "" : d.devWalletId;
    let nb = bundle.filter((x) => x !== id);
    let np = d.plan.filter((x) => x !== id);
    if (role === "dev") {
      dev = id;
    } else if (role === "bundle") {
      if (nb.length >= MAX_BUNDLE_BUYS) return;
      nb = [...nb, id];
    } else if (role === "snipe") {
      np = [...np, id];
    }
    set({ devWalletId: dev, bundle: nb, plan: np });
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

  /** La tarjeta de un papel en el catálogo: su azulejo, cuántas lleva, lo que suman y cada wallet con su insignia. */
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
          {ids.map((id) => (
            <li key={id} className="flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-surface-2 py-1 pr-1 pl-1.5 text-[12.5px]">
              <span aria-hidden className="tile size-[22px] shrink-0 text-[9.5px] font-bold">
                {badgeOf(id)}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">{byId.get(id)?.label ?? "N/D"}</span>
              {sellBadge(id)}
              <span className="num shrink-0 text-[12px]">{amount(id)} SOL</span>
              <button onClick={() => assign(id, "none")} aria-label={`Quitar ${byId.get(id)?.label}`} className="btn-ghost grid size-6 shrink-0 place-items-center rounded text-faint hover:text-fg">
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const stepError = fe.devBuy ?? fe.fixedAmount ?? fe.range ?? fe.amounts ?? fe.delays ?? fe.sells;
  const suffix = "num pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[11px] text-faint";

  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_280px] xl:grid-cols-[minmax(0,1fr)_320px] min-[106rem]:grid-cols-[minmax(0,1fr)_28%]">
        <section aria-label="Tus wallets" className={`@container isle flex min-w-0 flex-col${d.review?.includes("plan") || d.review?.includes("devWallet") ? " shadow-[inset_0_0_0_1px_var(--accent)]" : ""}`}>
          <p className="sec-head">
            Tus wallets <span className="tracking-normal text-faint normal-case">· papel, delay, venta y compra de cada una</span>
          </p>
          {/* Montos: el dev buy y el monto común de las demás, en tarjetas de campo */}
          <div className="px-4 py-3">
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
                          <button key={m} role="radio" aria-checked={d.amountMode === m} onClick={() => set({ amountMode: m })} className="h-7 px-2.5 text-[12px]" title={m === "fixed" ? "El mismo monto para todas" : m === "range" ? "Rampa fija del mínimo al máximo, sin azar" : "Un monto por wallet, en su fila"}>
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

          <div className="flex flex-wrap items-center gap-2 px-4 py-2">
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
              <button onClick={allToSnipe} disabled={!shown.some((w) => roleOf(w.id) === "none")} className="btn h-8 text-[12px]" title="Las que se ven y aún no tienen papel">
                <Zap className="size-3.5 text-muted" aria-hidden /> Todas al snipe
              </button>
            )}
            <Link href="/wallets" className="btn btn-ghost h-8 text-[12px]">
              Gestionar wallets
            </Link>
          </div>
          <div aria-hidden className={`${ROW_GRID} py-1.5 pr-[calc(1rem+8px)] pl-4`}>
            <span className="telemetry col-start-1 row-start-1">Wallet</span>
            <span className="telemetry hidden text-center @[848px]:col-start-2 @[848px]:row-start-1 @[848px]:block">Delay (ms)</span>
            <span className="telemetry hidden @[848px]:col-start-3 @[848px]:row-start-1 @[848px]:block">Venta</span>
            <span className="telemetry col-start-2 row-start-1 text-right @[848px]:col-start-4">Saldo</span>
            <span className="telemetry col-start-3 row-start-1 text-center @[848px]:col-start-5">Papel</span>
            <span className="telemetry col-start-4 row-start-1 text-right @[848px]:col-start-6">Compra</span>
          </div>
          <ul id="plan" tabIndex={0} aria-label="Wallets y su papel" className="scroll-thin relative h-0 min-h-[168px] flex-auto overflow-y-scroll">
            {!loaded && <li className="skeleton mx-6 my-3 h-10" />}
            {loaded && shown.length === 0 && <li className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[13px] text-muted">
              {usable.length ? "Ninguna wallet con este filtro." : (
                <>
                  <p className="text-[16px] font-semibold text-fg">Aún no tienes wallets</p>
                  <p>Necesitas una wallet dev para crear el token. Puedes añadir más para las compras.</p>
                  <Link href="/wallets" className="btn btn-primary mt-2 h-9">Crear o importar wallets</Link>
                </>
              )}
            </li>}
            {shown.map((w) => {
              const r = roleOf(w.id);
              const text = r === "dev" ? d.devBuy : amountOf(w.id);
              const delayInvalid = r === "snipe" && pro && Number.isNaN(delayOf(d, w.id));
              const sell = r !== "none" ? sellOf(d, w.id) : null;
              const rawSell = r !== "none" ? sellRaw(d, w.id) : undefined;
              const sellBy = sell?.kind ?? rawSell?.by ?? "time";
              const badSellVal = !!sell && Number.isNaN(sell.kind === "time" ? sell.afterMs : sell.mcUsd);
              const badSellPct = !!sell && Number.isNaN(sell.pct);

              return (
                <li key={w.id} style={tc(TONE[r])} className={`${ROW_GRID} relative py-[calc(4px+var(--air)/2)] pr-4 pl-4 ${r !== "none" ? "bg-surface-2/60 hover:bg-fill" : "hover:bg-fill"}`}>
                  <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
                    <span aria-hidden className={`tile size-[26px] shrink-0 text-[10.5px] font-bold ${r === "none" ? "tile-off" : "role-badge"}`}>
                      {badgeOf(w.id)}
                    </span>
                    <span className="truncate text-[13px] font-medium">{w.label}</span>
                    {w.role && <span className="chip h-[18px] shrink-0 px-1.5 text-[10px]">{w.role}</span>}
                    <span className="num hidden shrink-0 text-[11px] text-faint min-[1720px]:inline">{short(w.address)}</span>
                  </span>

                  {/* Un único bloque de Delay y Venta: siempre visible en wallets asignadas, a la izquierda de Saldo (@[848px]) o debajo */}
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

                  <span className="num col-start-2 row-start-1 text-right text-[12px] @[848px]:col-start-4">{fmtLamports(balances[w.address], 3)}</span>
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

        <aside aria-label="Catálogo del lanzamiento" className="flex min-h-0 flex-col isle">
          <p className="sec-head">
            Catálogo <span className="tracking-normal text-faint normal-case">· quién hace qué</span>
          </p>
          <div className="scroll-thin relative h-0 min-h-[265px] flex-auto space-y-2.5 overflow-y-auto px-4 py-3">
            <div id="devWallet" tabIndex={-1}>{roleCard("Dev", <Diamond className="size-4" strokeWidth={2.3} />, d.devWalletId ? [d.devWalletId] : [], "1 obligatoria · crea el token", toLamports(d.devBuy), () => d.devBuy, "Elige la wallet dev en la lista.")}</div>
            {buys ? (
              <>
                <div id="bundle" tabIndex={-1}>{roleCard("Bundle", <Layers className="size-4" strokeWidth={2.3} />, bundle, `${bundle.length}/${MAX_BUNDLE_BUYS} · mismo bloque, atómico`, sum(bA), amountOf, "Opcional. Hasta 4 wallets.")}</div>
                {roleCard("Snipe", <Zap className="size-4" strokeWidth={2.3} />, d.plan, `${d.plan.length} · compran después, en orden`, sum(sA), amountOf, "Elige Snipe en la lista para añadir compras.")}
                <p className="px-1 text-[11.5px] text-faint">El orden del snipe y la línea de tiempo se ajustan en Parámetros.</p>
              </>
            ) : (
              <p className="px-1 text-[12px] text-muted">Modo Manual: solo la wallet dev. Cambia el modo en el paso Modo para añadir bundle o snipe.</p>
            )}
          </div>
          <p className="mt-auto flex items-baseline justify-between px-4 py-2 text-[12.5px]">
            <span className="text-muted">Dev buy + compras</span>
            <span className="num text-[14px] font-semibold">{fmtLamports(toLamports(d.devBuy) + (buys ? totalBuys : 0n), 3)}</span>
          </p>
        </aside>
    </div>
  );
}
