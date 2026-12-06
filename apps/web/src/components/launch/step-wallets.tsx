"use client";

// Paso 4 · Wallets: qué papel tiene cada wallet y CUÁNTO compra. Cada wallet se cataloga como dev (crea y hace el
// dev buy), bundle (entra atómica con la creación, máx. 4) o snipe (compra justo después), y en la misma fila se
// escribe su compra en SOL. Cada papel tiene su color en todo el paso —dev violeta, bundle menta, snipe verde—: el
// azulejo de la fila (D, B1, S2…, como en la línea de tiempo), la opción elegida del selector, el velo de la fila y
// su tarjeta del catálogo. Arriba, en tarjetas de campo, el dev buy y el monto común (fijo, rango o por wallet): tocar
// el monto de una fila pasa a «por wallet» sin cambiar las demás. La lista tiene su propio scroll, así el paso no
// alarga la página. Los tiempos y las ventas programadas se ponen en el paso 5.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Coins, Diamond, Layers, Search, X, Zap } from "lucide-react";
import type { FolderDto } from "@nebula/shared";
import { api } from "@/lib/api";
import { MAX_BUNDLE_BUYS, bundleAmounts, buysAfterCreate, fieldErrors, num, patchAmount, planAmounts, solText, toLamports, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { FieldCard } from "./ui";
import { useLaunchData } from "./use-launch-data";

type Role = "none" | "dev" | "bundle" | "snipe";
/** El color de cada papel (el mismo que en la línea de tiempo y en Revisar). */
const TONE: Record<Role, string> = { none: "var(--c-gray)", dev: "var(--c-purple)", bundle: "var(--c-mint)", snipe: "var(--c-green)" };
const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "—");
const COLS = "grid grid-cols-[minmax(0,1fr)_84px_224px_112px] items-center gap-3";
// alto de la lista: lo que queda de la ventana bajo barras, pestañas, cabeceras y pie del asistente
const LIST_H = "max-h-[max(190px,calc(var(--vh100)-415px-var(--banner-h)))]";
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
      <button key={r} type="button" role="radio" aria-checked={on} disabled={disabled && !on} title={title} onClick={() => assign(id, r)} style={tc(TONE[r])} className="ropt">
        {label}
      </button>
    );
  };

  /** La tarjeta de un papel en el catálogo: su azulejo, cuántas lleva, lo que suman y cada wallet con su insignia. */
  const roleCard = (role: Exclude<Role, "none">, title: string, icon: React.ReactNode, ids: string[], hint: string, total: bigint, amount: (id: string) => string, empty: string) => (
    <section aria-label={title} className="rcard p-2.5" style={tc(TONE[role])}>
      <header className="flex items-center gap-2.5">
        <span aria-hidden className={`tile size-8 ${ids.length ? "" : "tile-off"}`}>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] leading-tight font-semibold">{title}</p>
          <p className="num text-[11.5px] leading-tight text-muted">{hint}</p>
        </div>
        <span className={`num text-[13.5px] font-semibold ${ids.length ? "" : "text-faint"}`}>{ids.length ? fmtLamports(total, 3) : "—"}</span>
      </header>
      {ids.length === 0 ? (
        <p className="mt-2 rounded-[var(--radius-sm)] border border-dashed border-line-strong px-2.5 py-1.5 text-[11.5px] text-faint">{empty}</p>
      ) : (
        <ul className="mt-2 space-y-1">
          {ids.map((id) => (
            <li key={id} className="flex items-center gap-2 rounded-[var(--radius-sm)] bg-[color-mix(in_oklab,var(--tc)_9%,transparent)] py-1 pr-1 pl-1.5 text-[12.5px]">
              <span aria-hidden className="tile size-[22px] text-[9.5px] font-bold">
                {badgeOf(id)}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium">{byId.get(id)?.label ?? "—"}</span>
              <span className="num text-[12px]">{amount(id)} SOL</span>
              <button onClick={() => assign(id, "none")} aria-label={`Quitar ${byId.get(id)?.label}`} className="btn-ghost grid size-6 place-items-center rounded text-faint hover:text-fg">
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const amountError = fe.devBuy ?? fe.fixedAmount ?? fe.range ?? fe.amounts;
  const suffix = "num pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[11px] text-faint";

  return (
    <div>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_290px] xl:grid-cols-[minmax(0,1fr)_340px]">
        <section aria-label="Tus wallets" className={`min-w-0${d.review?.includes("plan") || d.review?.includes("devWallet") ? " shadow-[inset_0_0_0_2px_color-mix(in_oklab,var(--warn)_60%,transparent)]" : ""}`}>
          <p className="sec-head px-6">
            Tus wallets <span className="tracking-normal text-faint normal-case">· papel y compra de cada una</span>
          </p>
          {/* Montos: el dev buy y el monto común de las demás, en tarjetas de campo */}
          <div className="border-b border-line px-6 py-3">
            <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[230px_minmax(0,1fr)]">
              <FieldCard id="devBuy" label="Dev buy" hint="con la creación" icon={<Diamond className="size-[18px]" strokeWidth={2.3} />} tone={TONE.dev} on={num(d.devBuy) > 0}>
                <span className="flex items-baseline gap-1.5">
                  <input id="devBuy" inputMode="decimal" value={d.devBuy} onChange={(e) => set({ devBuy: e.target.value })} aria-invalid={!!fe.devBuy} className="fcard-input num !w-[92px]" />
                  <span className="num text-[12px] text-faint">SOL</span>
                </span>
              </FieldCard>
              <div className="fcard" style={{ "--pc": "var(--c-teal)", "--tc": "var(--c-teal)" } as React.CSSProperties}>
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
                          <span className="text-faint">–</span>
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
            {amountError && <p className="mt-2 text-[12px] text-sell">{amountError}</p>}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-2">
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
                <Zap className="size-3.5 text-[var(--c-green)]" aria-hidden /> Todas al snipe
              </button>
            )}
            <Link href="/wallets" className="btn btn-ghost h-8 text-[12px]">
              Gestionar wallets
            </Link>
          </div>
          <div aria-hidden className={`${COLS} border-b border-line py-1.5 pr-[calc(1.5rem+8px)] pl-6`}>
            <span className="telemetry">Wallet</span>
            <span className="telemetry text-right">Saldo</span>
            <span className="telemetry text-center">Papel</span>
            <span className="telemetry text-right">Compra</span>
          </div>
          <ul id="plan" tabIndex={0} aria-label="Wallets y su papel" className={`scroll-thin relative overflow-y-scroll ${LIST_H}`}>
            {!loaded && <li className="skeleton mx-6 my-3 h-10" />}
            {loaded && shown.length === 0 && <li className="px-6 py-6 text-center text-[12.5px] text-muted">{usable.length ? "Ninguna wallet con este filtro." : "Aún no tienes wallets. Créalas en Wallets."}</li>}
            {shown.map((w) => {
              const r = roleOf(w.id);
              const text = r === "dev" ? d.devBuy : amountOf(w.id);
              return (
                <li key={w.id} style={tc(TONE[r])} className={`${COLS} relative border-b border-line/60 py-1 pr-6 pl-6 ${r !== "none" ? "bg-[color-mix(in_oklab,var(--tc)_7%,transparent)] shadow-[inset_3px_0_0_var(--tc)]" : "hover:bg-surface-1"}`}>
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span aria-hidden className={`tile size-[26px] text-[10.5px] font-bold ${r === "none" ? "tile-off" : ""}`}>
                      {badgeOf(w.id)}
                    </span>
                    <span className="truncate text-[13px] font-medium">{w.label}</span>
                    {w.role && <span className={`chip h-[18px] shrink-0 px-1.5 text-[10px] ${w.role === "dev" ? "chip-violet" : ""}`}>{w.role}</span>}
                    <span className="num hidden shrink-0 text-[11px] text-faint min-[1440px]:inline">{short(w.address)}</span>
                  </span>
                  <span className="num text-right text-[12px]">{fmtLamports(balances[w.address], 3)}</span>
                  <span role="radiogroup" aria-label={`Papel de ${w.label}`} className="flex gap-0.5 rounded-[var(--radius-sm)] bg-[var(--field)] p-0.5">
                    {opt(w.id, "none", "—", false)}
                    {opt(w.id, "dev", "Dev", false, "Crea el token y hace el dev buy (solo una)")}
                    {opt(w.id, "bundle", "Bundle", !buys || bundle.length >= MAX_BUNDLE_BUYS, !buys ? "Manual no tiene bundle" : bundle.length >= MAX_BUNDLE_BUYS ? `Máximo ${MAX_BUNDLE_BUYS} en el bundle` : "Compra atómica con la creación")}
                    {opt(w.id, "snipe", "Snipe", !buys, !buys ? "Manual no tiene snipe" : "Compra justo después de la creación")}
                  </span>
                  {r === "none" ? (
                    <span className="text-right text-[12px] text-faint">—</span>
                  ) : (
                    <span className="relative">
                      <input
                        aria-label={r === "dev" ? `Dev buy de ${w.label}, en SOL` : `SOL que compra ${w.label}`}
                        inputMode="decimal"
                        value={text}
                        onChange={(e) => (r === "dev" ? set({ devBuy: e.target.value }) : set(patchAmount(useDraft.getState().draft, w.id, e.target.value)))}
                        aria-invalid={r === "dev" ? !!fe.devBuy : !(num(text) > 0)}
                        title={r === "dev" ? "El dev buy, en la misma transacción que la creación" : d.amountMode === "custom" ? "Compra de esta wallet" : "Escribe aquí para darle un monto propio (pasa a «Por wallet»)"}
                        className="field num h-7 w-full pr-9 text-right text-[12px]"
                      />
                      <span className="num pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">SOL</span>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <aside aria-label="Catálogo del lanzamiento" className="flex min-h-0 flex-col border-t border-line lg:border-t-0 lg:border-l">
          <p className="sec-head px-5">
            Catálogo <span className="tracking-normal text-faint normal-case">· quién hace qué</span>
          </p>
          <div className={`scroll-thin relative space-y-2.5 overflow-y-auto px-4 py-3 lg:max-h-[max(280px,calc(var(--vh100)-340px-var(--banner-h)))]`}>
            <div id="devWallet">{roleCard("dev", "Dev", <Diamond className="size-4" strokeWidth={2.3} />, d.devWalletId ? [d.devWalletId] : [], "1 obligatoria · crea el token", toLamports(d.devBuy), () => d.devBuy, "Elige la wallet dev en la lista.")}</div>
            {buys ? (
              <>
                <div id="bundle">{roleCard("bundle", "Bundle", <Layers className="size-4" strokeWidth={2.3} />, bundle, `${bundle.length}/${MAX_BUNDLE_BUYS} · mismo bloque, atómico`, sum(bA), amountOf, "Ninguna. Opcional: hasta 4 wallets.")}</div>
                {roleCard("snipe", "Snipe", <Zap className="size-4" strokeWidth={2.3} />, d.plan, `${d.plan.length} · compran después, en orden`, sum(sA), amountOf, "Ninguna todavía.")}
                <p className="px-1 text-[11.5px] text-faint">El orden del snipe es el orden de compra; se ajusta en Parámetros.</p>
              </>
            ) : (
              <p className="px-1 text-[12px] text-muted">Modo Manual: solo la wallet dev. Cambia el modo en el paso Modo para añadir bundle o snipe.</p>
            )}
          </div>
          <p className="mt-auto flex items-baseline justify-between border-t border-line px-5 py-2 text-[12.5px]">
            <span className="text-muted">Dev buy + compras</span>
            <span className="num text-[14px] font-semibold">{fmtLamports(toLamports(d.devBuy) + (buys ? totalBuys : 0n), 3)}</span>
          </p>
        </aside>
      </div>
    </div>
  );
}
