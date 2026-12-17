"use client";

// Venta y compra rápidas de la columna derecha del Live: un clic envía la orden con las wallets MARCADAS en
// «Mis wallets». Por defecto están marcadas las del lanzamiento sin la dev (`useDefaultPicks`); si alguien marca
// la dev a mano, una ficha lo avisa. Montos de compra: los cuatro editables de `lib/live-presets`.
import { useEffect, useState } from "react";
import Link from "next/link";
import { Bot, Loader2, Plus, TriangleAlert } from "lucide-react";
import { useLive } from "@/lib/live";
import { runOrder } from "@/lib/trade";
import { ACTIVE, useAutomations } from "@/lib/automations";
import { useLiveSlippage, QUICK_SELL_PCTS, presetLamports, useBuyPresets } from "@/lib/live-presets";
import { usePickedWallets } from "./wallet-checklist";
import { useSession } from "@/lib/session";

export function QuickPanel() {
  const { selected } = usePickedWallets();
  const slip = useLiveSlippage();
  const blocked = useLive((s) => s.info?.venue === "migrating");
  const mint = useLive((s) => s.mint);
  const presets = useBuyPresets((s) => s.values);
  const loadPresets = useBuyPresets((s) => s.load);
  const uid = useSession((s) => s.status?.user.id);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    loadPresets(uid);
  }, [loadPresets, uid]);

  const holding = selected.filter((w) => w.tokens > 0n);
  const dev = selected.some((w) => w.role === "dev");
  const who = selected.length === 0 ? "ninguna wallet marcada" : `${selected.length} marcada${selected.length === 1 ? "" : "s"}${dev ? "" : ", sin dev"}`;

  const fire = async (key: string, action: { lamports: number } | { pct: number }) => {
    if (busy || !slip || blocked) return;
    const ids = ("lamports" in action ? selected : holding).map((w) => w.id);
    if (ids.length === 0) return;
    setBusy(key);
    await runOrder("lamports" in action ? { side: "buy", walletIds: ids, lamportsEach: String(action.lamports), slippagePct: slip.buy } : { side: "sell", walletIds: ids, pct: action.pct, slippagePct: slip.sell }, "instant");
    setBusy(null);
  };

  return (
    <div className="shrink-0 border-b border-line">
      <AutomationsRow mint={mint} />
      <div className="px-3 pt-2 pb-2.5">
        <p className="mb-1.5 flex items-center gap-1.5 text-[12px]">
          <span className="font-semibold whitespace-nowrap">Venta rápida</span>
          <span className="truncate text-faint">{who}</span>
          {slip?.sell === 100 && <span className="shrink-0 text-warn">Sin mínimo</span>}
          {busy?.startsWith("s") && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" aria-label="Orden en curso" />}
          {dev && (
            <span className="chip chip-warn ml-auto h-5 shrink-0 px-1.5 text-[10px]" title="Has marcado la wallet dev: estas órdenes también salen de ella">
              <TriangleAlert className="size-3" aria-hidden /> incl. dev
            </span>
          )}
        </p>
        <div className="grid grid-cols-3 gap-1">
          {QUICK_SELL_PCTS.map((p) => (
            <button key={p} onClick={() => fire(`s${p}`, { pct: p })} disabled={!!busy || !slip || blocked || holding.length === 0} className={`qcell qcell-sell h-[27px] text-[12px] ${busy === `s${p}` ? "animate-pulse" : ""}`} aria-label={`Vender el ${p} % con las wallets marcadas`}>
              {p}%
            </button>
          ))}
        </div>

        <p className="mt-2.5 mb-1.5 flex items-center gap-1.5 text-[12px]">
          <span className="font-semibold whitespace-nowrap">Compra rápida</span>
          <span className="truncate text-faint">SOL por wallet</span>
          {slip?.buy === 100 && <span className="shrink-0 text-warn">Hasta el doble</span>}
          {busy?.startsWith("b") && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" aria-label="Orden en curso" />}
        </p>
        <div className="grid grid-cols-4 gap-1">
          {presets.map((v, i) => {
            const lamports = presetLamports(v);
            return (
              <button key={i} onClick={() => fire(`b${i}`, { lamports })} disabled={!!busy || !slip || blocked || selected.length === 0 || Number.isNaN(lamports)} className={`qcell qcell-buy h-[27px] text-[12px] ${busy === `b${i}` ? "animate-pulse" : ""}`} aria-label={`Comprar ${v} SOL con cada wallet marcada`}>
                {v}
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] leading-snug text-faint [@media(max-height:800px)]:hidden">
          {!slip ? "Esperando el slippage de Ajustes…" : blocked ? "Migrando a PumpSwap: se podrá operar cuando exista el pool." : selected.length === 0 ? "Marca wallets en «Mis wallets» para operar con ellas." : `Un clic envía la orden · slippage ${slip.buy} % compra y ${slip.sell} % venta.`}
        </p>
      </div>
    </div>
  );
}

/** Acceso a las automatizaciones del token (DCA, límites, trailing), con las que hay en marcha. */
function AutomationsRow({ mint }: { mint: string | null }) {
  const { items } = useAutomations(mint);
  if (!mint) return null;
  const active = (items ?? []).filter((t) => ACTIVE.includes(t.status)).length;
  return (
    <div className="flex items-center border-b border-line text-[12.5px]">
      <Link href={`/automations?mint=${mint}`} className="flex h-8 min-w-0 flex-1 items-center gap-2 px-3 text-muted transition-colors hover:bg-surface-1 hover:text-fg" title="DCA, órdenes límite y trailing de este token">
        <Bot className="size-3.5 shrink-0" aria-hidden />
        <span className="font-medium text-fg">Automatizar</span>
        <span className="truncate text-faint">{items === null ? "…" : active ? `${active} en marcha` : "DCA · límites"}</span>
      </Link>
      <Link href={`/automations?new=${mint}`} aria-label="Nueva automatización para este token" title="Nueva automatización" className="grid size-8 shrink-0 place-items-center border-l border-line text-muted transition-colors hover:bg-surface-1 hover:text-fg">
        <Plus className="size-3.5" />
      </Link>
    </div>
  );
}
