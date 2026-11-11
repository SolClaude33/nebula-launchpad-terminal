"use client";

// Paso 3 · ¿Qué wallets usar? Cada wallet se cataloga como dev (crea y hace el dev buy), bundle (entra atómica
// con la creación, máx. 4) o snipe (compra justo después). Los montos y los tiempos se ponen en el paso 4.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Diamond, Layers, Search, X, Zap } from "lucide-react";
import type { FolderDto } from "@nebula/shared";
import { api } from "@/lib/api";
import { MAX_BUNDLE_BUYS, buysAfterCreate, useDraft } from "@/lib/draft";
import { fmtLamports } from "@/lib/chain";
import { SectionTitle } from "./ui";
import { useLaunchData } from "./use-launch-data";

type Role = "none" | "dev" | "bundle" | "snipe";
const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "—");

export function StepWallets() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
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
  const usable = useMemo(() => wallets.filter((w) => w.kind === "wallet" && !w.archived), [wallets]);
  const roles = [...new Set(usable.map((w) => w.role).filter(Boolean))] as string[];
  const shown = usable
    .filter((w) => (filter === "all" ? true : filter === "assigned" ? roleOf(w.id) !== "none" : filter.startsWith("role:") ? w.role === filter.slice(5) : w.folderIds.includes(filter.slice(7))))
    .filter((w) => !q.trim() || `${w.label} ${w.address}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => Number(b.role === "dev") - Number(a.role === "dev") || a.label.localeCompare(b.label, "es"));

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
    const tone = r === "dev" ? "border-accent-a/60 bg-[color-mix(in_oklab,var(--accent-a)_16%,var(--surface-1))] text-fg" : r === "bundle" ? "border-accent-b/60 bg-[color-mix(in_oklab,var(--accent-b)_14%,var(--surface-1))] text-fg" : r === "snipe" ? "border-buy/55 bg-[var(--buy-soft)] text-buy" : "border-line-strong bg-surface-2 text-fg";
    return (
      <button key={r} type="button" role="radio" aria-checked={on} disabled={disabled && !on} title={title} onClick={() => assign(id, r)} className={`h-7 rounded-[6px] border px-2.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${on ? tone : "border-transparent text-muted hover:text-fg"}`}>
        {label}
      </button>
    );
  };

  const group = (title: string, icon: React.ReactNode, ids: string[], hint: string, tone: string) => (
    <div>
      <p className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium">
        {icon} {title} <span className="num ml-auto text-[11px] text-faint">{hint}</span>
      </p>
      {ids.length === 0 ? (
        <p className="rounded-[var(--radius-sm)] border border-dashed border-line px-2.5 py-2 text-[11.5px] text-faint">Ninguna</p>
      ) : (
        <ul className="space-y-1">
          {ids.map((id, i) => (
            <li key={id} className={`flex items-center gap-2 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[12px] ${tone}`}>
              <span className="num w-4 text-[10.5px] text-faint">{i + 1}</span>
              <span className="min-w-0 flex-1 truncate font-medium">{byId.get(id)?.label ?? "—"}</span>
              <span className="num text-[11px] text-muted">{fmtLamports(balances[byId.get(id)?.address ?? ""], 3)}</span>
              <button onClick={() => assign(id, "none")} aria-label={`Quitar ${byId.get(id)?.label}`} className="btn-ghost grid size-5 place-items-center rounded text-faint hover:text-fg">
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div className="rise">
      <SectionTitle index="Paso 3 de 5 · Wallets" title="¿Qué wallets usar?" body="Cataloga cada wallet: la dev crea el token y hace el dev buy; el bundle entra atómico con la creación; el snipe compra justo después. Montos y tiempos, en el paso siguiente." />

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <section aria-label="Tus wallets" className={`panel overflow-hidden${d.review?.includes("plan") || d.review?.includes("devWallet") ? " ring-2 ring-warn/60 ring-offset-2 ring-offset-[var(--bg)]" : ""}`}>
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
            <span className="relative min-w-[180px] flex-1">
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
                <Zap className="size-3.5 text-buy" aria-hidden /> Todas al snipe
              </button>
            )}
            <Link href="/wallets" className="btn btn-ghost h-8 text-[12px]">
              Gestionar wallets
            </Link>
          </div>
          <div aria-hidden className="grid grid-cols-[minmax(0,1fr)_100px_auto] gap-3 border-b border-line bg-surface-2/40 px-3 py-1.5">
            <span className="telemetry">Wallet</span>
            <span className="telemetry text-right">Saldo</span>
            <span className="telemetry w-[226px] text-center">Papel</span>
          </div>
          <ul id="plan" className="scroll-thin max-h-[440px] overflow-y-auto">
            {!loaded && <li className="skeleton m-3 h-10" />}
            {loaded && shown.length === 0 && <li className="px-3 py-6 text-center text-[12.5px] text-muted">{usable.length ? "Ninguna wallet con este filtro." : "Aún no tienes wallets. Créalas en Wallets."}</li>}
            {shown.map((w) => {
              const r = roleOf(w.id);
              return (
                <li key={w.id} className={`grid grid-cols-[minmax(0,1fr)_100px_auto] items-center gap-3 border-b border-line/50 px-3 py-2 last:border-0 ${r !== "none" ? "bg-surface-2/30" : "hover:bg-surface-2/40"}`}>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium">{w.label}</span>
                      {w.role && <span className={`chip h-4.5 px-1.5 text-[10px] ${w.role === "dev" ? "border-warn/30 text-warn" : ""}`}>{w.role}</span>}
                    </span>
                    <span className="num block text-[11px] text-faint">{short(w.address)}</span>
                  </span>
                  <span className="num text-right text-[12px]">{fmtLamports(balances[w.address], 3)}</span>
                  <span role="radiogroup" aria-label={`Papel de ${w.label}`} className="flex w-[226px] gap-0.5 rounded-[8px] border border-line bg-surface-1 p-0.5">
                    {opt(w.id, "none", "—", false)}
                    {opt(w.id, "dev", "Dev", false, "Crea el token y hace el dev buy (solo una)")}
                    {opt(w.id, "bundle", "Bundle", !buys || bundle.length >= MAX_BUNDLE_BUYS, !buys ? "Manual no tiene bundle" : bundle.length >= MAX_BUNDLE_BUYS ? `Máximo ${MAX_BUNDLE_BUYS} en el bundle` : "Compra atómica con la creación")}
                    {opt(w.id, "snipe", "Snipe", !buys, !buys ? "Manual no tiene snipe" : "Compra justo después de la creación")}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>

        <aside aria-label="Catálogo del lanzamiento" className="panel reticle h-fit space-y-4 p-4 xl:sticky xl:top-[80px]">
          <p className="telemetry">Catálogo</p>
          <div id="devWallet">{group("Dev", <Diamond className="size-3.5 text-accent-a" aria-hidden />, d.devWalletId ? [d.devWalletId] : [], "1 obligatoria", "border-accent-a/30 bg-[color-mix(in_oklab,var(--accent-a)_6%,transparent)]")}</div>
          {buys ? (
            <>
              <div id="bundle">{group("Bundle", <Layers className="size-3.5 text-accent-b" aria-hidden />, bundle, `${bundle.length}/${MAX_BUNDLE_BUYS} · atómico`, "border-accent-b/30 bg-[color-mix(in_oklab,var(--accent-b)_6%,transparent)]")}</div>
              {group("Snipe", <Zap className="size-3.5 text-buy" aria-hidden />, d.plan, `${d.plan.length} · en orden`, "border-buy/25 bg-[var(--buy-soft)]")}
              <p className="text-[11.5px] text-faint">El orden del snipe es el orden de compra; se ajusta en Parámetros.</p>
            </>
          ) : (
            <p className="text-[12px] text-muted">Modo Manual: solo la wallet dev. Cambia el modo en el paso 2 para añadir bundle o snipe.</p>
          )}
        </aside>
      </div>
    </div>
  );
}
