"use client";

// «Mis wallets» del Live: una fila baja por wallet con sus tokens, su SOL y su P&L, y en la misma fila los botones
// para operar con ESA wallet: montos de compra en SOL (los cuatro de «Montos», editables) y porcentajes de venta
// (10–100 %, o el que se escriba). Las casillas forman la selección «marcadas» que usan la venta y la compra
// rápidas, el ticket y el Instant Trade. Todo sale de /live/:mint/position (sin llamadas nuevas al RPC); las
// órdenes van por runOrder (id idempotente).
// Solo salen las wallets del proyecto (con un papel en el token, con tokens o añadidas con «Añadir wallets»).
// Con el panel a menos de 840 px (pantallas de ~1024 o la barra lateral abierta) los botones bajan juntos a una
// segunda línea de la fila en vez de forzar un scroll horizontal.
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { Loader2, Pencil, Plus } from "lucide-react";
import { Address } from "@/components/address";
import { lamToSol, toTokens, useLive } from "@/lib/live";
import { runOrder } from "@/lib/trade";
import { useJitoTip } from "@/lib/chain";
import { fmtPct, fmtSol, fmtTokens } from "@/lib/format";
import { useLiveSlippage, SELL_PCTS, presetLamports, useBuyPresets } from "@/lib/live-presets";
import { useSession } from "@/lib/session";

const importDialog = () => import("./project-wallets");
const loadDialog = () => void importDialog().catch(() => {});
const ProjectWalletsDialog = dynamic(() => importDialog().then((m) => m.ProjectWalletsDialog), { ssr: false });

const sol = (lamports: number | string, digits = 3) => lamToSol(lamports).toLocaleString("es-ES", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const roleOrder = (r: string | null) => (r === "dev" ? 0 : r ? 1 : 2);
// casilla · wallet · tokens · SOL · P&L (· comprar · vender, en la misma línea cuando cabe: 4 × 40 y 5 × 40 + 40)
const GRID = "grid grid-cols-[20px_minmax(96px,1fr)_62px_58px_94px] @[840px]:grid-cols-[20px_minmax(100px,1fr)_62px_58px_94px_169px_255px] items-center gap-x-2 px-3";
const cell = "qcell h-7 w-10 min-w-0 px-0 text-[12.5px]";

export function WalletsPanel() {
  const position = useLive((s) => s.position);
  const decimals = useLive((s) => s.info?.decimals ?? 6);
  const slip = useLiveSlippage();
  const blocked = useLive((s) => s.info?.venue === "migrating") || !slip;
  const picked = useLive((s) => s.picked);
  const setPicked = useLive((s) => s.setPicked);
  const presets = useBuyPresets((s) => s.values);
  const setPreset = useBuyPresets((s) => s.set);
  const loadPresets = useBuyPresets((s) => s.load);
  const uid = useSession((s) => s.status?.user.id);
  const tip = useJitoTip();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    loadPresets(uid);
  }, [loadPresets, uid]);
  if (!position) return <div className="skeleton m-3 h-24" aria-busy="true" />;
  const dialog = adding && <ProjectWalletsDialog onClose={() => setAdding(false)} />;
  if (position.items.length === 0)
    return (
      <div className="p-8 text-center text-[13px] text-muted">
        <p>Este token todavía no tiene wallets. Añade las que quieras usar aquí.</p>
        <button type="button" onPointerEnter={loadDialog} onFocus={loadDialog} onClick={() => setAdding(true)} className="btn mt-3 inline-flex h-9 px-4 text-[13px]">
          <Plus className="size-4" aria-hidden /> Añadir wallets
        </button>
        {dialog}
      </div>
    );

  const items = [...position.items].sort((a, b) => roleOrder(a.role) - roleOrder(b.role) || a.label.localeCompare(b.label, "es"));
  const sel = new Set(picked);
  const allOn = items.length > 0 && items.every((w) => sel.has(w.walletId));
  const toggle = (id: string) => setPicked(sel.has(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const marked = items.filter((w) => sel.has(w.walletId)).length;

  const run = async (id: string, action: { lamports: number } | { pct: number }) => {
    if (blocked || busy[id]) return;
    setBusy((b) => ({ ...b, [id]: true }));
    await runOrder("lamports" in action ? { side: "buy", walletIds: [id], lamportsEach: String(action.lamports), slippagePct: slip.buy } : { side: "sell", walletIds: [id], pct: action.pct, slippagePct: slip.sell }, "instant");
    setBusy((b) => ({ ...b, [id]: false }));
  };

  return (
    <div className="@container">
      {dialog}
      <div className="sticky top-0 z-20 flex h-[34px] items-center gap-x-3 overflow-hidden border-b border-line bg-surface-1 px-3 text-[12.5px] whitespace-nowrap text-muted">
        <span className="flex items-center gap-1.5">
          <span className={`size-1.5 rounded-full ${marked ? "bg-pick" : "bg-faint"}`} aria-hidden />
          <span className="num text-fg">{marked}</span> marcada{marked === 1 ? "" : "s"}
        </span>
        <span className={editing ? "hidden" : "hidden min-w-0 truncate text-muted @[760px]:inline"}>
          {slip ? `Un clic envía la orden · Slippage ${slip.buy} % compra y ${slip.sell} % venta` : "Esperando el slippage de Ajustes…"}
          {tip > 0n && (
            <>
              {" "}
              · propina Jito <span className="num">{fmtSol(lamToSol(tip), 6)}</span>
            </>
          )}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {editing && presets.map((v, i) => <input key={i} autoFocus={i === 0} aria-label={`Monto de compra ${i + 1}, en SOL`} inputMode="decimal" value={v} onChange={(e) => setPreset(i, e.target.value)} aria-invalid={Number.isNaN(presetLamports(v))} className="field num h-[26px] w-[56px] rounded-[var(--radius-xs)] px-1 text-center text-[12.5px]" />)}
          {editing && <span className="text-faint">SOL</span>}
          {!editing && (
            <button type="button" onPointerEnter={loadDialog} onFocus={loadDialog} onClick={() => setAdding(true)} className="flex h-[26px] items-center gap-1.5 rounded-[var(--radius-xs)] px-2 text-accent hover:bg-surface-2" title="Elegir qué wallets salen en este token">
              <Plus className="size-3.5" aria-hidden /> Añadir wallets
            </button>
          )}
          <button onClick={() => setEditing((e) => !e)} aria-expanded={editing} className="flex h-[26px] items-center gap-1.5 rounded-[var(--radius-xs)] px-2 hover:bg-surface-2 hover:text-fg" title="Cambiar los cuatro montos de los botones de compra">
            <Pencil className="size-3.5" aria-hidden /> {editing ? "Listo" : "Montos de los botones"}
          </button>
        </span>
      </div>
      <div role="table" aria-label="Mis wallets en este token" className="text-[14px]">
        <div role="row" className={`${GRID} telemetry sticky top-[34px] z-10 border-b border-line bg-surface-1 py-1.5 text-[10.5px]`}>
          <span role="columnheader" className="flex">
            <input type="checkbox" checked={allOn} onChange={() => setPicked(allOn ? [] : items.map((w) => w.walletId))} aria-label="Marcar todas las wallets" className="size-4 accent-[var(--pick)]" />
          </span>
          <span role="columnheader">Wallet</span>
          <span role="columnheader" className="text-right">
            Tokens
          </span>
          <span role="columnheader" className="text-right">
            SOL
          </span>
          <span role="columnheader" className="text-right" title="Realizado (ventas) + no realizado (valor − coste de lo que queda)">
            P&L
          </span>
          <span role="columnheader" className="hidden @[840px]:block">
            Comprar · SOL
          </span>
          <span role="columnheader" className="hidden @[840px]:block">
            Vender · %
          </span>
        </div>
        {items.map((w) => {
          const has = BigInt(w.tokens) > 0n;
          const pnl = w.realizedLamports + w.valueLamports - w.costLamports;
          const pct = w.costLamports > 0 ? (pnl / w.costLamports) * 100 : null;
          const traded = w.costLamports > 0 || w.realizedLamports !== 0;
          const doing = !!busy[w.walletId];
          const own = Number(String(custom[w.walletId] ?? "").replace(",", "."));
          const ownOk = own >= 1 && own <= 100;
          return (
            <div key={w.walletId} role="row" className={`${GRID} border-b border-line/70 py-[5px] ${sel.has(w.walletId) ? "bg-[color-mix(in_oklab,var(--pick)_6%,transparent)]" : "hover:bg-surface-1"}`}>
              <span role="cell" className="flex">
                <input type="checkbox" checked={sel.has(w.walletId)} onChange={() => toggle(w.walletId)} aria-label={`Marcar ${w.label}`} className="size-4 accent-[var(--pick)]" />
              </span>
              <span role="cell" className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-semibold" title={w.address}>
                  {w.label}
                </span>
                {w.role && <span className={`chip h-[18px] shrink-0 px-1.5 text-[10.5px] ${w.role === "dev" ? "chip-warn" : ""}`}>{w.role}</span>}
                {doing && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" aria-label="Orden en curso" />}
                <span className="hidden shrink-0 @[1060px]:inline-flex">
                  <Address value={w.address} className="text-[11.5px] text-faint" />
                </span>
              </span>
              <span role="cell" className="num text-right text-muted">
                {has ? fmtTokens(toTokens(w.tokens, decimals)) : "N/D"}
              </span>
              <span role="cell" className="num text-right">
                {sol(w.lamports)}
              </span>
              <span role="cell" className={`num text-right leading-[1.15] ${!traded ? "text-faint" : pnl >= 0 ? "text-buy" : "text-sell"}`}>
                {traded ? (
                  <>
                    {pnl >= 0 ? "+" : "−"}
                    {sol(Math.abs(pnl), 4)}
                    {pct !== null && <span className="block text-[11px]">{fmtPct(pct, 1, true)}</span>}
                  </>
                ) : (
                  "N/D"
                )}
              </span>
              {/* en ancho: dos celdas más de la misma fila; en estrecho: una segunda línea con las dos juntas */}
              <span role="presentation" className="col-span-full flex items-center gap-4 pt-[4px] pb-px pl-[30px] @[840px]:contents">
                <span role="cell" className="flex items-center gap-[3px]">
                  <span className="telemetry mr-1 text-[10px] text-buy @[840px]:hidden">Comprar</span>
                  {presets.map((v, i) => {
                    const lamports = presetLamports(v);
                    return (
                      <button key={i} onClick={() => run(w.walletId, { lamports })} disabled={doing || blocked || Number.isNaN(lamports)} className={`${cell} qcell-buy`} aria-label={`Comprar ${v} SOL con ${w.label}`}>
                        {v}
                      </button>
                    );
                  })}
                </span>
                <span role="cell" className="flex items-center gap-[3px]">
                  <span className="telemetry mr-1 text-[10px] text-sell @[840px]:hidden">Vender</span>
                  {SELL_PCTS.map((p) => (
                    <button key={p} onClick={() => run(w.walletId, { pct: p })} disabled={doing || !has || blocked} className={`${cell} qcell-sell`} aria-label={`Vender el ${p} % de ${w.label}`}>
                      {p}%
                    </button>
                  ))}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (ownOk) void run(w.walletId, { pct: own });
                    }}
                  >
                    <input
                      aria-label={`Otro porcentaje para vender de ${w.label} (Intro para enviar)`}
                      inputMode="decimal"
                      placeholder="%"
                      value={custom[w.walletId] ?? ""}
                      onChange={(e) => setCustom((c) => ({ ...c, [w.walletId]: e.target.value }))}
                      disabled={doing || !has || blocked}
                      aria-invalid={!!custom[w.walletId] && !ownOk}
                      title="Otro porcentaje · Intro para vender"
                      className="field num h-7 w-10 rounded-[var(--radius-xs)] px-0.5 text-center text-[12.5px] disabled:opacity-50"
                    />
                  </form>
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
