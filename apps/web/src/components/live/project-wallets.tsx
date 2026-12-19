"use client";

// «Añadir wallets»: elige qué wallets salen en este token. Lista todas las activas (nunca las archivadas ni los
// funders). Las que ya tienen un papel en el token van marcadas y no se quitan: si no, sus tokens dejarían de verse y
// «Nuke all» se las saltaría.
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2 } from "lucide-react";
import { Modal } from "@/components/wallets/dialogs";
import { api } from "@/lib/api";
import { useChain } from "@/lib/chain";
import { shortAddr } from "@/lib/format";
import { isDevWallet, lamToSol, refreshLive, useLive, useProjectWallets } from "@/lib/live";
import { toast } from "@/lib/toast";

export function ProjectWalletsDialog({ onClose }: { onClose: () => void }) {
  const mint = useLive((s) => s.mint);
  const token = useLive((s) => s.token);
  const wallets = useLive((s) => s.wallets);
  const folders = useLive((s) => s.folders);
  const balances = useChain((s) => s.balances);
  const project = useProjectWallets();
  // Lo que había al abrir: un trade nuevo mientras se elige no mueve las casillas
  const [initial] = useState(() => {
    const added = new Set(token?.addedWallets ?? []);
    const holding = new Set((useLive.getState().position?.items ?? []).filter((p) => p.tokens !== "0").map((p) => p.walletId));
    return { fixed: new Set(project.filter((w) => !added.has(w.id) || holding.has(w.id)).map((w) => w.id)), added };
  });
  const [sel, setSel] = useState(() => new Set(initial.added));
  const [q, setQ] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const launch = new Set(token?.launchWallets ?? []);

  const list = useMemo(() => {
    const text = q.trim().toLowerCase();
    return wallets
      .filter((w) => (!folder || w.folderIds.includes(folder)) && (!text || w.label.toLowerCase().includes(text) || w.address.toLowerCase().includes(text)))
      .sort((a, b) => Number(initial.fixed.has(b.id)) - Number(initial.fixed.has(a.id)) || a.label.localeCompare(b.label, "es", { numeric: true }));
  }, [wallets, folder, q, initial]);
  const free = list.filter((w) => !initial.fixed.has(w.id)).map((w) => w.id);
  const usedFolders = folders.filter((f) => wallets.some((w) => w.folderIds.includes(f.id)));

  const add = [...sel].filter((id) => !initial.added.has(id));
  const remove = [...initial.added].filter((id) => !sel.has(id));
  const toggle = (id: string) =>
    setSel((s) => {
      const n = new Set(s);
      if (!n.delete(id)) n.add(id);
      return n;
    });

  const save = async () => {
    if (!mint || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/live/${mint}/wallets`, { method: "POST", body: { add, remove } });
      await refreshLive();
      const st = useLive.getState();
      if (st.mint === mint) {
        // las nuevas quedan marcadas para operar ya; la dev solo entra a mano
        const marked = add.filter((id) => wallets.some((w) => w.id === id && !isDevWallet(w, token?.devAddress)));
        st.setPicked([...new Set([...st.picked.filter((id) => !remove.includes(id)), ...marked])]);
      }
      const parts = [add.length && `${add.length} añadida${add.length === 1 ? "" : "s"}`, remove.length && `${remove.length} quitada${remove.length === 1 ? "" : "s"}`].filter(Boolean);
      toast({ tone: "info", title: "Wallets del proyecto guardadas", body: `${parts.join(" · ")}.` });
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return createPortal(
    <Modal title="Wallets del proyecto" labelId="project-wallets-title" onClose={onClose} width={520}>
      <p className="mt-1 text-[13px] text-muted">Marca las que quieras usar{token?.symbol ? ` con $${token.symbol}` : " en este token"}. En el Live solo salen estas.</p>
      <div className="mt-3 flex gap-2">
        <input autoFocus type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nombre o dirección" aria-label="Buscar wallets" className="field h-9 min-w-0 flex-1 px-3 text-[13px]" />
        {usedFolders.length > 0 && (
          <select value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="Carpeta" className="field h-9 w-[150px] text-[13px]">
            <option value="">Todas las carpetas</option>
            {usedFolders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="mt-2.5 mb-1.5 flex items-center gap-3 text-[12px]">
        <span className="text-muted">
          <span className="num text-fg">{initial.fixed.size + [...sel].filter((id) => !initial.fixed.has(id)).length}</span> en el proyecto
        </span>
        <button type="button" onClick={() => setSel((s) => new Set([...s, ...free]))} disabled={free.every((id) => sel.has(id))} className="ml-auto text-accent hover:underline disabled:opacity-40">
          Marcar todas
        </button>
        <button type="button" onClick={() => setSel((s) => new Set([...s].filter((id) => !free.includes(id))))} disabled={!free.some((id) => sel.has(id))} className="text-muted hover:text-fg disabled:opacity-40">
          Ninguna
        </button>
      </div>
      <ul aria-label="Wallets activas" className="scroll-thin relative max-h-[46vh] overflow-y-auto rounded-[var(--radius-md)] border border-line">
        {list.length === 0 && <li className="px-3 py-6 text-center text-[13px] text-muted">{wallets.length ? "Ninguna wallet coincide." : "No tienes wallets activas. Créalas en Wallets."}</li>}
        {list.map((w) => {
          const fixed = initial.fixed.has(w.id);
          const on = fixed || sel.has(w.id);
          const lamports = balances[w.address];
          return (
            <li key={w.id} className="border-b border-line/60 last:border-0">
              <label className={`flex items-center gap-2.5 px-3 py-2 text-[13px] ${fixed ? "" : "cursor-pointer hover:bg-fill"}`}>
                <input type="checkbox" checked={on} disabled={fixed || busy} onChange={() => toggle(w.id)} className="size-4 shrink-0 accent-[var(--pick)]" />
                <span className="min-w-0 truncate font-medium">{w.label}</span>
                {w.role && <span className="chip h-[18px] shrink-0 px-1.5 text-[10.5px]">{w.role}</span>}
                <span className="shrink-0 font-mono text-[11px] text-faint">{shortAddr(w.address)}</span>
                <span className="ml-auto shrink-0 text-right text-[12px] text-muted">
                  {fixed ? (launch.has(w.id) ? "Del lanzamiento" : "Con tokens o trades") : lamports === undefined ? "" : <span className="num">{lamToSol(lamports).toLocaleString("es-ES", { maximumFractionDigits: 3 })} SOL</span>}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {error && (
        <p role="alert" className="mt-2 text-[12.5px] text-sell">
          {error}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="btn h-9 px-4 text-[13px]">
          Cancelar
        </button>
        <button type="button" onClick={() => void save()} disabled={busy || (!add.length && !remove.length)} className="btn btn-primary h-9 gap-1.5 px-4 text-[13px] font-semibold disabled:opacity-45">
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Guardar
        </button>
      </div>
    </Modal>,
    document.body,
  );
}
