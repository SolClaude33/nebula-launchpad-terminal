"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import type { FeeShare } from "@/lib/draft";
import { ShareList } from "@/components/launch/fee-shares";

type Item = {
  launchId: string; name: string; mint: string; symbol: string; launchStatus: string;
  shares: FeeShare[];
  state: { status: "OK" | "RUNNING" | "FAILED"; error?: string } | null;
  vault: { distributable: string; minimum: string; canDistribute: boolean } | null;
};

const sol = (v: string) => (Number(v) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 9 }) + " SOL";

export function SharePanel() {
  const [items, setItems] = useState<Item[]>([]);
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const { items: next } = await api<{ items: Item[] }>("/fee-shares");
        if (!active) return;
        setItems(next);
        setError("");
        if (next.some((r) => r.state?.status === "RUNNING" || ["CREATED", "BUYING"].includes(r.launchStatus))) timer = setTimeout(load, 3000);
      } catch {
        if (active) setError("No se pudieron consultar los repartos.");
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [revision]);
  const run = async (item: Item, action: "apply" | "distribute") => {
    setBusy(true);
    setMessage("");
    try {
      const result = await api<{ status: string; message?: string }>("/fee-shares/" + item.launchId + "/" + action, { method: "POST", body: {} });
      setMessage(result.status === "confirmed" ? "Comisiones distribuidas de $" + item.symbol : result.message ?? "");
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
      reload((n) => n + 1);
    }
  };
  if (!items.length && !error) return null;
  return (
    <section className="panel mt-5 space-y-3 p-5" aria-label="Repartos">
      <div className="flex items-center justify-between">
        <h2 className="text-[16px] font-semibold">Repartos</h2>
        <button className="btn h-8 px-3 text-[13px]" disabled={busy} onClick={() => reload((n) => n + 1)}>Actualizar repartos</button>
      </div>
      <p className="text-[13px] text-muted">Distribuir envía lo acumulado a todos los destinatarios. La wallet dev paga la comisión de red.</p>
      {(message || error) && <p role="status" className="text-[13px]">{message || error}</p>}
      {items.map((item) => {
        const fixed = item.state?.status === "OK";
        const running = item.state?.status === "RUNNING";
        const waiting = item.launchStatus !== "DONE";
        return (
          <div key={item.launchId} className="rounded-xl bg-[var(--fill)] p-3">
            <div className="flex items-center gap-4 text-[13px]">
              <Link href={"/t/" + item.mint} className="min-w-0 flex-1 truncate font-semibold text-accent-b underline">${item.symbol} · {item.name}</Link>
              <span className="num text-muted">{fixed ? item.vault ? sol(item.vault.distributable) : "Saldo no disponible" : waiting ? "Pendiente del lanzamiento" : running ? "Fijando reparto…" : "Sin fijar"}</span>
              {fixed ? <button className="btn btn-primary h-8 px-3" disabled={busy || !item.vault?.canDistribute} onClick={() => run(item, "distribute")}>Distribuir</button> :
                !waiting && !running && <button className="btn h-8 px-3" disabled={busy} onClick={() => run(item, "apply")}>Reintentar</button>}
            </div>
            {item.state?.error && <p className="mt-1 text-[13px] text-warn">{item.state.error}</p>}
            {fixed && item.vault && !item.vault.canDistribute && <p className="text-right text-[12px] text-muted">Mínimo {sol(item.vault.minimum)}</p>}
            <ShareList shares={item.shares} />
          </div>
        );
      })}
    </section>
  );
}
