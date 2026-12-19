"use client";

// Lista de wallets del ticket: cada una con su nombre, SOL y tokens, y una casilla para operar con ella.
// La selección es la misma que «Mis wallets» (useLive.picked), así que marcar aquí o allí da igual.
import { useMemo } from "react";
import { lamToSol, toTokens, useLive, useProjectWallets } from "@/lib/live";
import { fmtTokens } from "@/lib/format";

export type PickedWallet = { id: string; label: string; role: string | null; lamports: bigint; tokens: bigint };

/** Wallets del proyecto con su saldo y tokens del mint, y las marcadas (de /live/:mint/position; sin llamadas nuevas). */
export function usePickedWallets() {
  const wallets = useProjectWallets();
  const position = useLive((s) => s.position);
  const picked = useLive((s) => s.picked);
  return useMemo(() => {
    const pos = new Map((position?.items ?? []).map((p) => [p.walletId, p]));
    const all: PickedWallet[] = wallets.map((w) => ({ id: w.id, label: w.label, role: w.role ?? null, lamports: BigInt(pos.get(w.id)?.lamports ?? "0"), tokens: BigInt(pos.get(w.id)?.tokens ?? "0") }));
    const sel = new Set(picked);
    return { all, selected: all.filter((w) => sel.has(w.id)), loaded: !!position };
  }, [wallets, position, picked]);
}

const roleOrder = (r: string | null) => (r === "dev" ? 0 : r ? 1 : 2);

export function WalletChecklist({ side }: { side: "buy" | "sell" }) {
  const { all, loaded } = usePickedWallets();
  const picked = useLive((s) => s.picked);
  const setPicked = useLive((s) => s.setPicked);
  const launchWallets = useLive((s) => s.token?.launchWallets ?? []);
  const folders = useLive((s) => s.folders);
  const wallets = useProjectWallets();
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const sel = new Set(picked);
  const items = useMemo(() => [...all].sort((a, b) => Number(sel.has(b.id)) - Number(sel.has(a.id)) || roleOrder(a.role) - roleOrder(b.role) || a.label.localeCompare(b.label, "es")), [all]); // eslint-disable-line react-hooks/exhaustive-deps -- el orden se fija al cambiar las wallets, no al marcar
  const usedFolders = folders.filter((f) => wallets.some((w) => w.folderIds.includes(f.id)));
  const toggle = (id: string) => setPicked(sel.has(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const quick: { label: string; ids: string[]; title: string }[] = [
    { label: "Todas", ids: all.filter((w) => w.role !== "dev").map((w) => w.id), title: "Todas menos la dev (márcala a mano si quieres)" },
    ...(launchWallets.length ? [{ label: "Lanzamiento", ids: launchWallets.filter((id) => all.some((w) => w.id === id && w.role !== "dev")), title: "Bundle y snipe de este lanzamiento (la dev, márcala a mano si quieres)" }] : []),
    { label: "Con tokens", ids: all.filter((w) => w.tokens > 0n).map((w) => w.id), title: "Solo las que tienen tokens de este mint" },
    { label: "Ninguna", ids: [], title: "Desmarcar todas" },
  ];
  const same = (ids: string[]) => ids.length === picked.length && ids.every((id) => sel.has(id));

  return (
    <div>
      <div className="mt-4 mb-1.5 flex items-center justify-between">
        <span id="ticket-wallets" className="text-[12px] text-muted">
          Wallets
        </span>
        <span className="chip num h-5 px-2 text-[10.5px]">{picked.length} marcadas</span>
      </div>
      <div className="mb-1.5 flex flex-wrap gap-1">
        {quick.map((q) => (
          <button key={q.label} onClick={() => setPicked(q.ids)} title={q.title} aria-pressed={same(q.ids) && q.ids.length > 0} className={`btn h-6 px-2 text-[11px] ${same(q.ids) && q.ids.length > 0 ? "border-accent/45 text-fg" : ""}`}>
            {q.label}
          </button>
        ))}
        {usedFolders.length > 0 && (
          <select aria-label="Marcar una carpeta" value="" onChange={(e) => e.target.value && setPicked(wallets.filter((w) => w.folderIds.includes(e.target.value)).map((w) => w.id))} className="field h-6 w-auto py-0 pr-6 text-[11px]">
            <option value="">Carpeta…</option>
            {usedFolders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <ul aria-labelledby="ticket-wallets" className="scroll-thin max-h-[196px] overflow-y-auto rounded-[var(--radius-sm)] border border-line bg-surface-2/30">
        {items.length === 0 && <li className="px-3 py-4 text-center text-[12px] text-muted">Este token no tiene wallets. Añádelas en «Mis wallets».</li>}
        {items.map((w) => {
          const on = sel.has(w.id);
          const dim = side === "sell" && on && w.tokens === 0n;
          return (
            <li key={w.id} className="border-b border-line/50 last:border-0">
              <label className={`flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-[12px] transition-colors ${on ? "bg-[color-mix(in_oklab,var(--pick)_7%,transparent)]" : "hover:bg-surface-2/70"}`}>
                <input type="checkbox" checked={on} onChange={() => toggle(w.id)} className="size-3.5 shrink-0 accent-[var(--pick)]" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className={`truncate font-medium ${dim ? "text-muted" : ""}`}>{w.label}</span>
                    {w.role && <span className={`chip h-4 px-1 text-[9.5px] ${w.role === "dev" ? "border-warn/30 text-warn" : ""}`}>{w.role}</span>}
                  </span>
                </span>
                {loaded ? (
                  <span className="num shrink-0 text-right text-[11px] leading-tight">
                    <span className="block">{lamToSol(w.lamports.toString()).toLocaleString("es-ES", { maximumFractionDigits: 3 })} SOL</span>
                    <span className={`block ${w.tokens > 0n ? "text-muted" : "text-faint"}`}>{w.tokens > 0n ? fmtTokens(toTokens(w.tokens.toString(), decimals)) : "sin tokens"}</span>
                  </span>
                ) : (
                  <span className="num shrink-0 text-[11px] text-faint" aria-label="Cargando saldo">
                    …
                  </span>
                )}
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
