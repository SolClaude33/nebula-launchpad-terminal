"use client";

import { useState } from "react";
import { Plus, X } from "lucide-react";
import { api } from "@/lib/api";
import { shareError, useDraft, type FeeShare } from "@/lib/draft";
import { Modal } from "@/components/wallets/dialogs";
import { useLaunchData } from "./use-launch-data";

type Row = FeeShare & { pct: string };
const row = (s: FeeShare): Row => ({ ...s, pct: String(s.bps / 100) });
const blank = (bps = 0) => row({ kind: "wallet", value: "", bps });

export function ShareList({ shares }: { shares: FeeShare[] }) {
  return (
    <ul aria-label="Destinatarios del reparto" className="scroll-thin mt-2 max-h-24 overflow-y-auto text-[12px]">
      {shares.map((s, i) => (
        <li key={i} className="flex items-center justify-between gap-3 py-0.5">
          <span className="min-w-0 break-all text-muted">{s.kind === "github" ? "GitHub " + (s.login ? "@" + s.login + " · " : "") + "ID " + s.value : s.value}</span>
          <b className="num shrink-0">{s.bps / 100} %</b>
        </li>
      ))}
    </ul>
  );
}

export function ShareEditor({ close }: { close: () => void }) {
  const { wallets } = useLaunchData();
  const { feeShares } = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const [rows, update] = useState(() => feeShares.length ? feeShares.map(row) : [blank(10000)]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const total = rows.reduce((n, r) => n + r.bps, 0);
  const issue = shareError(rows);
  const patch = (i: number, part: Partial<Row>) => {
    setError("");
    update((prev) => prev.map((r, j) => j === i ? { ...r, ...part } : r));
  };
  const check = async (i: number) => {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ id: string; login: string }>("/fee-shares/github/" + encodeURIComponent(rows[i].login!.trim().replace(/^@/, "")));
      patch(i, { login: result.login, value: result.id });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    if (issue || busy) return;
    set({ feeMode: "shared", feeShares: rows.map(({ kind, value, login, bps }) => ({ kind, value, login, bps })) });
    close();
  };
  return (
    <Modal title="Repartir comisiones" labelId="share-title" onClose={close} width={680}>
      <p className="mt-1 text-[13px] text-muted">La dev cobra hasta que terminen las compras y se fije el reparto. Después será permanente. Puedes elegir hasta 10 destinatarios.</p>
      <fieldset disabled={busy} className="mt-4 space-y-2">
        {rows.map((r, i) => (
          <div className="rounded-xl bg-[var(--fill)] p-2" key={i}>
            <div className="flex items-center gap-2 text-[13px]">
              <select aria-label={"Destino " + (i + 1)} className="field h-9 w-32 shrink-0" value={r.kind === "github" ? "github" : wallets.some((w) => w.address === r.value) ? r.value : "wallet"} onChange={(e) => {
                const v = e.target.value;
                patch(i, { kind: v === "github" ? "github" : "wallet", value: ["github", "wallet"].includes(v) ? "" : v, login: undefined });
              }}>
                <option value="wallet">Dirección</option>
                <option value="github">GitHub</option>
                <optgroup label="Mis wallets">{wallets.filter((w) => !w.archived).map((w) => <option key={w.id} value={w.address}>{w.label} · {w.address.slice(-5)}</option>)}</optgroup>
              </select>
              {r.kind === "wallet" ? <input aria-label={"Dirección " + (i + 1)} className="field h-9 min-w-0 flex-1" value={r.value} placeholder="Dirección de Solana" onChange={(e) => patch(i, { value: e.target.value.trim() })} /> : (
                <>
                  <input aria-label={"GitHub " + (i + 1)} className="field h-9 min-w-0 flex-1" placeholder="@usuario" maxLength={40} value={r.login ?? ""} onChange={(e) => patch(i, { login: e.target.value, value: "" })} />
                  <button type="button" className="btn h-8 px-3" onClick={() => check(i)} disabled={!r.login?.trim() || !!r.value}>{r.value ? "Verificado" : "Comprobar"}</button>
                </>
              )}
              <label className="relative w-24 shrink-0">
                <input aria-label={"Porcentaje " + (i + 1)} className="field num h-9 pr-7 text-right" inputMode="decimal" value={r.pct} onChange={(e) => {
                  const pct = e.target.value;
                  if (/^\d{0,3}([.,]\d{0,2})?$/.test(pct)) patch(i, { pct, bps: Math.round(Number(pct.replace(",", ".")) * 100) || 0 });
                }} />
                <span className="absolute top-2 right-2 text-muted">%</span>
              </label>
              <button type="button" className="btn size-8 shrink-0 p-0" aria-label={"Quitar destinatario " + (i + 1)} disabled={rows.length === 1} onClick={() => update(rows.filter((_, j) => j !== i))}><X className="size-4 shrink-0" /></button>
            </div>
            {r.kind === "github" && r.value && <p className="mt-1 pl-2 text-[12px] text-buy">@{r.login} · ID {r.value}</p>}
          </div>
        ))}
        <div className="flex items-center justify-between py-1">
          <button type="button" className="btn h-8 px-3 text-[13px]" disabled={rows.length >= 10} onClick={() => update([...rows, blank(Math.max(10000 - total, 0))])}><Plus className="size-4" /> Añadir destinatario</button>
          <span className={"num text-[14px] font-semibold " + (total === 10000 ? "text-buy" : "text-warn")}>Total {total / 100} %</span>
        </div>
      </fieldset>
      <p role="status" className="min-h-5 text-[13px] text-warn">{error || issue}</p>
      <div className="mt-3 flex justify-end gap-2 text-[13px]">
        <button type="button" className="btn h-9 px-4" onClick={close}>Cancelar</button>
        <button type="button" className="btn btn-primary h-9 px-4" disabled={!!issue || busy} onClick={save}>Guardar reparto</button>
      </div>
    </Modal>
  );
}
