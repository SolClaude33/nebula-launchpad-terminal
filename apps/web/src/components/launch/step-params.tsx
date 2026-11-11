"use client";

// Paso 4 · Parámetros: el perfil (cargar o guardar la configuración), dev buy, slippage, el plan wallet por wallet
// —cuánto compra, cuándo entra y cuándo vende (por tiempo o por market cap)—, la línea de tiempo y el saldo.
import { useState } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, Landmark } from "lucide-react";
import { MAX_DELAY_MS, MAX_SELL_MS, QUICK_GAP_MS, amountText, bundleAmounts, buyAtMs, buysAfterCreate, delayOf, delayTimeline, fieldErrors, fmtMc, fmtMs, fundingNeeds, num, planAmounts, sellOf, sellOk, toLamports, useDraft, type SellDraft } from "@/lib/draft";
import { fmtLamports, useBundleTip, useJitoTip } from "@/lib/chain";
import { DisperseDialog } from "@/components/wallets/funds-dialogs";
import { Field, SectionTitle, Suffix } from "./ui";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";
import { ProfileBar } from "./profile-bar";

const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "—");

export function StepParams() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { wallets, byId, addressOf, balances, refresh } = useLaunchData();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const [funding, setFunding] = useState(false);
  const [allDelay, setAllDelay] = useState("500");
  const [allSell, setAllSell] = useState<{ by: "time" | "mc"; ms: string; mcK: string; pct: string }>({ by: "time", ms: "30000", mcK: "50", pct: "100" });
  const buys = buysAfterCreate(d);
  const pro = d.launchMode === "pro";
  const custom = buys && d.amountMode === "custom";
  const bundle = buys ? (d.bundle ?? []) : [];
  const plan = buys ? d.plan : [];
  const bAmounts = bundleAmounts(d);
  const sAmounts = planAmounts(d);
  const cum = delayTimeline(d);
  const needs = fundingNeeds(d, { balances, addressOf, tipLamports: jitoTip, bundleTipLamports: bundleTip });
  const byNeed = new Map(needs.map((n) => [n.walletId, n]));
  const shortList = needs.filter((n) => n.short > 0n);
  const maxShort = shortList.reduce((a, n) => (n.short > a ? n.short : a), 0n);
  const toSend = shortList.reduce((a, n) => a + n.short, 0n);
  const funders = wallets.filter((w) => w.kind === "funder" && !w.archived);
  const def = funders.find((f) => f.isDefaultFunder);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= d.plan.length) return;
    const next = d.plan.slice();
    const [it] = next.splice(from, 1);
    next.splice(to, 0, it);
    set({ plan: next });
  };

  type Row = { id: string; kind: "dev" | "bundle" | "snipe"; i: number; amount: bigint };
  const block: Row[] = [...(d.devWalletId ? [{ id: d.devWalletId, kind: "dev" as const, i: 0, amount: toLamports(d.devBuy) }] : []), ...bundle.map((id, i) => ({ id, kind: "bundle" as const, i, amount: bAmounts[i] }))];
  const snipes: Row[] = plan.map((id, i) => ({ id, kind: "snipe" as const, i, amount: sAmounts[i] }));
  const cols = !buys ? "grid-cols-[84px_minmax(0,1fr)_104px_108px]" : "grid-cols-[84px_minmax(108px,1fr)_118px_100px_252px_108px]";
  const sellers = [...bundle, ...plan];
  const setSell = (id: string, p: Partial<SellDraft>) => {
    const cur = useDraft.getState().draft;
    // al activarla, una hora por defecto que ya es válida: 30 s, o 1 s después de su compra si entra más tarde
    const at = (cur.launchMode === "pro" ? (buyAtMs(cur, id) ?? 0) : (cur.plan.indexOf(id) + 1) * QUICK_GAP_MS) + 1000;
    const base: SellDraft = cur.sells?.[id] ?? { on: false, by: "time", ms: String(Math.max(30_000, Math.ceil(at / 500) * 500)), mcK: "50", pct: "100" };
    set({ sells: { ...cur.sells, [id]: { ...base, ...p } } });
  };
  const sellCount = sellers.filter((id) => sellOf(d, id)).length;

  const row = (r: Row) => {
    const w = byId.get(r.id);
    const n = byNeed.get(r.id);
    const delayInvalid = r.kind === "snipe" && Number.isNaN(delayOf(d, r.id));
    const sell = r.kind === "dev" ? null : sellOf(d, r.id);
    const raw = d.sells?.[r.id];
    const badValue = !!sell && Number.isNaN(sell.kind === "time" ? sell.afterMs : sell.mcUsd);
    return (
      <li key={`${r.kind}-${r.id}`} className={`row-card grid ${cols} items-center gap-3 px-3 py-2 text-[12.5px]`}>
        <span className="flex items-center gap-1">
          <span className={`chip h-[22px] px-2 text-[10.5px] ${r.kind === "dev" ? "chip-violet" : r.kind === "bundle" ? "chip-cyan" : "chip-buy"}`}>{r.kind === "dev" ? "dev" : r.kind === "bundle" ? `bundle ${r.i + 1}` : `snipe ${r.i + 1}`}</span>
          {r.kind === "snipe" && (
            <span className="flex">
              <button onClick={() => move(r.i, r.i - 1)} disabled={r.i === 0} aria-label={`Adelantar ${w?.label}`} className="btn-ghost grid size-5 place-items-center rounded disabled:opacity-30">
                <ArrowUp className="size-3" />
              </button>
              <button onClick={() => move(r.i, r.i + 1)} disabled={r.i === plan.length - 1} aria-label={`Retrasar ${w?.label}`} className="btn-ghost grid size-5 place-items-center rounded disabled:opacity-30">
                <ArrowDown className="size-3" />
              </button>
            </span>
          )}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-semibold">{w?.label ?? "—"}</span>
          <span className="num block text-[11px] text-faint">{short(w?.address)}</span>
        </span>
        {buys && (
          <span className="flex flex-col items-end gap-0.5">
            {r.kind === "snipe" && pro ? (
              <>
                <span className="relative">
                  <input aria-label={`Espera antes de la compra de ${w?.label}`} inputMode="numeric" value={d.delaysMs?.[r.id] ?? ""} placeholder="0" onChange={(e) => set({ delaysMs: { ...d.delaysMs, [r.id]: e.target.value } })} aria-invalid={delayInvalid} className="field num h-8 w-[96px] pr-7 text-right text-[12px]" />
                  <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">ms</span>
                </span>
                <span className="num text-[10.5px] text-faint">{delayInvalid ? `0–${MAX_DELAY_MS.toLocaleString("es-ES")} ms` : `entra T+${fmtMs(cum[r.i] ?? 0)}`}</span>
              </>
            ) : (
              <span className="num text-[12px] text-muted">{r.kind === "snipe" ? `≈ T+${fmtMs((r.i + 1) * QUICK_GAP_MS)}` : `T+0${r.kind === "bundle" ? " · atómico" : ""}`}</span>
            )}
          </span>
        )}
        {custom && r.kind !== "dev" ? (
          <span className="relative justify-self-end">
            <input aria-label={`SOL de la compra de ${w?.label}`} inputMode="decimal" value={amountText(d, r.id)} onChange={(e) => set({ amounts: { ...d.amounts, [r.id]: e.target.value } })} aria-invalid={!(num(amountText(d, r.id)) > 0)} className="field num h-8 w-[96px] pr-9 text-right text-[12px]" />
            <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">SOL</span>
          </span>
        ) : (
          <span className="num text-right text-[13px]">{fmtLamports(r.amount, 3)}</span>
        )}
        {buys &&
          (r.kind === "dev" ? (
            <span className="text-[11.5px] text-faint" title="La wallet dev nunca vende sola">
              solo a mano
            </span>
          ) : (
            <span className="flex flex-col gap-0.5">
              <span className="flex items-center gap-1.5">
                <input type="checkbox" aria-label={`Venta programada de ${w?.label}`} checked={!!sell} onChange={(e) => setSell(r.id, { on: e.target.checked })} className="size-4 shrink-0 accent-[var(--sell)]" />
                {sell ? (
                  <>
                    <input
                      aria-label={sell.kind === "time" ? `Milisegundos desde la creación hasta la venta de ${w?.label}` : `Market cap, en miles de USD, al que vende ${w?.label}`}
                      inputMode={sell.kind === "time" ? "numeric" : "decimal"}
                      value={sell.kind === "time" ? (raw?.ms ?? "") : (raw?.mcK ?? "")}
                      onChange={(e) => setSell(r.id, sell.kind === "time" ? { ms: e.target.value } : { mcK: e.target.value })}
                      aria-invalid={badValue}
                      className="field num h-8 w-[78px] px-2 text-right text-[12px]"
                    />
                    <span role="radiogroup" aria-label={`Disparador de la venta de ${w?.label}`} className="seg h-8 shrink-0">
                      <button type="button" role="radio" aria-checked={sell.kind === "time"} onClick={() => setSell(r.id, { by: "time" })} className="num px-1.5 text-[10.5px]" title="Por tiempo: milisegundos desde la creación">
                        ms
                      </button>
                      <button type="button" role="radio" aria-checked={sell.kind === "mc"} onClick={() => setSell(r.id, { by: "mc" })} className="num px-1.5 text-[10.5px]" title="Por market cap: miles de USD">
                        K$
                      </button>
                    </span>
                    <span className="relative">
                      <input aria-label={`Porcentaje que vende ${w?.label}`} inputMode="decimal" value={raw?.pct ?? ""} onChange={(e) => setSell(r.id, { pct: e.target.value })} aria-invalid={Number.isNaN(sell.pct)} className="field num h-8 w-[58px] pr-5 pl-1.5 text-right text-[12px]" />
                      <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 text-[10.5px] text-faint">%</span>
                    </span>
                  </>
                ) : (
                  <span className="text-[11.5px] text-faint">no vende sola</span>
                )}
              </span>
              {sell && (
                <span className={`num pl-[22px] text-[10.5px] ${sellOk(sell) ? "text-faint" : "text-sell"}`}>
                  {Number.isNaN(sell.pct) ? "de 1 a 100 %" : sell.kind === "time" ? (Number.isNaN(sell.afterMs) ? `de ${fmtMs(sell.minMs)} a ${fmtMs(MAX_SELL_MS)}` : `vende en T+${fmtMs(sell.afterMs)}`) : Number.isNaN(sell.mcUsd) ? "en miles de USD (50 = 50K)" : `vende al llegar a ${fmtMc(sell.mcUsd)}`}
                </span>
              )}
            </span>
          ))}
        <span className="flex flex-col items-end gap-0.5">
          <span className="num text-muted">{fmtLamports(balances[w?.address ?? ""], 3)}</span>
          {n && n.short > 0n ? (
            <span className="num text-[11px] text-warn">faltan {fmtLamports(n.short, 4)}</span>
          ) : (
            <span className="flex items-center gap-1 text-[11px] text-buy">
              <CheckCircle2 className="size-3" aria-hidden /> listo
            </span>
          )}
        </span>
      </li>
    );
  };

  /** Un tramo del plan con su corchete: lo que entra con la creación, o lo que entra después. */
  const group = (title: string, note: string, tone: string, rows: Row[]) =>
    rows.length > 0 && (
      <div className="relative pl-3.5">
        <span aria-hidden className={`absolute top-1 bottom-1 left-0 w-[7px] rounded-l-[6px] border-y-2 border-l-2 ${tone}`} />
        <p className="mb-1.5 flex items-baseline gap-2">
          <span className="telemetry text-[10px] text-fg">{title}</span>
          <span className="text-[11.5px] text-faint">{note}</span>
        </p>
        <ol className="space-y-1.5">{rows.map(row)}</ol>
      </div>
    );

  return (
    <div className="rise space-y-6">
      <SectionTitle index="Paso 4 de 5 · Parámetros" title="Cuánto y cuándo" body="El dev buy, lo que compra cada wallet, el momento en que entra y, si quieres, cuándo vende. La línea de tiempo enseña el lanzamiento tal cual saldrá." />

      <ProfileBar />

      <div className="panel grid grid-cols-1 gap-x-6 gap-y-1 p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)]">
        <Field id="devBuy" label="Dev buy" error={fe.devBuy} hint="En la misma transacción que la creación.">
          <div className="relative">
            <input id="devBuy" inputMode="decimal" value={d.devBuy} onChange={(e) => set({ devBuy: e.target.value })} aria-invalid={!!fe.devBuy} aria-describedby="devBuy-msg" className="field num h-10 pr-12" />
            <Suffix>SOL</Suffix>
          </div>
        </Field>
        <Field id="slippage" label="Slippage de compra" error={fe.slippage} hint="Se envía exactamente este valor.">
          <div className="relative">
            <input id="slippage" inputMode="decimal" value={d.slippage} onChange={(e) => set({ slippage: e.target.value })} aria-invalid={!!fe.slippage} aria-describedby="slippage-msg" className="field num h-10 pr-8" />
            <Suffix>%</Suffix>
          </div>
        </Field>
        {buys ? (
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium">Monto de cada wallet</span>
              <div role="radiogroup" aria-label="Monto por wallet" className="seg">
                {(["fixed", "range", "custom"] as const).map((m) => (
                  <button key={m} role="radio" aria-checked={d.amountMode === m} onClick={() => set({ amountMode: m })} className="h-7 px-2.5 text-[12px]">
                    {m === "fixed" ? "Fijo" : m === "range" ? "Rango" : "Por wallet"}
                  </button>
                ))}
              </div>
            </div>
            {d.amountMode !== "range" ? (
              <div className="relative">
                <input id="fixedAmount" aria-label={d.amountMode === "custom" ? "SOL por defecto" : "SOL por wallet"} inputMode="decimal" value={d.fixedAmount} onChange={(e) => set({ fixedAmount: e.target.value })} aria-invalid={!!fe.fixedAmount} className="field num h-10 pr-12" />
                <Suffix>SOL</Suffix>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <input id="rangeMin" aria-label="Mínimo" inputMode="decimal" value={d.rangeMin} onChange={(e) => set({ rangeMin: e.target.value })} aria-invalid={!!fe.range} className="field num h-10" />
                <span className="text-faint">–</span>
                <input aria-label="Máximo" inputMode="decimal" value={d.rangeMax} onChange={(e) => set({ rangeMax: e.target.value })} aria-invalid={!!fe.range} className="field num h-10" />
              </div>
            )}
            <p className={`mt-1.5 text-[12px] ${fe.fixedAmount || fe.range || fe.amounts ? "text-sell" : "text-faint"}`}>
              {fe.fixedAmount ?? fe.range ?? fe.amounts ?? (d.amountMode === "fixed" ? "El mismo monto para todas." : d.amountMode === "range" ? "Rampa fija del mínimo al máximo (sin azar)." : "Cada wallet empieza con este monto; cámbialo en el plan.")}
            </p>
          </div>
        ) : (
          <p className="self-center text-[12.5px] text-muted">Manual: solo el dev buy.</p>
        )}
      </div>

      <LaunchTimeline />

      <section aria-label="Cada wallet" className="panel overflow-hidden">
        <div className="panel-head flex-wrap">
          <p className="telemetry text-fg">Plan · wallet por wallet</p>
          <span className="text-[12px] text-faint">{block.length + snipes.length} wallets</span>
          {pro && plan.length > 0 && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                set({ delaysMs: { ...d.delaysMs, ...Object.fromEntries(plan.map((id) => [id, allDelay])) } });
              }}
              className="ml-auto flex items-center gap-1.5 text-[12px] text-muted"
            >
              <label htmlFor="all-delay" className="whitespace-nowrap">
                Misma espera para todo el snipe
              </label>
              <input id="all-delay" inputMode="numeric" value={allDelay} onChange={(e) => setAllDelay(e.target.value)} className="field num h-8 w-[72px] text-right text-[12px]" />
              <span>ms</span>
              <button type="submit" className="btn h-8 text-[12px]">
                Aplicar
              </button>
            </form>
          )}
        </div>
        {buys && sellers.length > 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const cur = useDraft.getState().draft;
              set({ sells: { ...cur.sells, ...Object.fromEntries(sellers.map((id) => [id, { on: true, by: allSell.by, ms: allSell.ms, mcK: allSell.mcK, pct: allSell.pct }])) } });
            }}
            className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line bg-surface-2/25 px-4 py-2 text-[12px] text-muted"
          >
            <span className="telemetry text-sell">Ventas programadas</span>
            <span className="text-faint">{sellCount ? `${sellCount} de ${sellers.length} wallets venden solas` : "ninguna wallet vende sola"}</span>
            <span className="ml-auto flex flex-wrap items-center gap-1.5">
              <label htmlFor="all-sell-value" className="whitespace-nowrap">
                Todas venden {allSell.by === "time" ? "a los" : "al llegar a"}
              </label>
              <input id="all-sell-value" inputMode={allSell.by === "time" ? "numeric" : "decimal"} value={allSell.by === "time" ? allSell.ms : allSell.mcK} onChange={(e) => setAllSell(allSell.by === "time" ? { ...allSell, ms: e.target.value } : { ...allSell, mcK: e.target.value })} className="field num h-8 w-[80px] text-right text-[12px]" />
              <span role="radiogroup" aria-label="Disparador para todas" className="seg h-8">
                <button type="button" role="radio" aria-checked={allSell.by === "time"} onClick={() => setAllSell({ ...allSell, by: "time" })} className="num px-2 text-[11px]">
                  ms
                </button>
                <button type="button" role="radio" aria-checked={allSell.by === "mc"} onClick={() => setAllSell({ ...allSell, by: "mc" })} className="num px-2 text-[11px]">
                  K$
                </button>
              </span>
              <span>el</span>
              <input aria-label="Porcentaje que venden todas" inputMode="decimal" value={allSell.pct} onChange={(e) => setAllSell({ ...allSell, pct: e.target.value })} className="field num h-8 w-[56px] text-right text-[12px]" />
              <span>%</span>
              <button type="submit" className="btn h-8 text-[12px]">
                Aplicar
              </button>
              <button
                type="button"
                disabled={sellCount === 0}
                onClick={() => {
                  const cur = useDraft.getState().draft;
                  set({ sells: Object.fromEntries(Object.entries(cur.sells ?? {}).map(([id, v]) => [id, { ...v, on: false }])) });
                }}
                className="btn btn-ghost h-8 text-[12px]"
              >
                Quitar todas
              </button>
            </span>
          </form>
        )}
        {(fe.delays || fe.amounts || fe.sells) && <p className="border-b border-line px-4 py-2 text-[11.5px] text-sell">{fe.delays ?? fe.amounts ?? fe.sells}</p>}
        <div className="overflow-x-auto">
          <div className={`${buys ? "min-w-[820px]" : ""} p-3`}>
            <div aria-hidden className={`grid ${cols} gap-3 px-3 pb-2 pl-[26px]`}>
              <span className="telemetry">Papel</span>
              <span className="telemetry">Wallet</span>
              {buys && <span className="telemetry text-right">{pro ? "Espera · entra" : "Entra"}</span>}
              <span className="telemetry text-right">Compra</span>
              {buys && <span className="telemetry">Venta · tiempo o mcap</span>}
              <span className="telemetry text-right">Saldo</span>
            </div>
            {block.length + snipes.length === 0 ? (
              <p className="px-4 py-6 text-center text-[12.5px] text-muted">Asigna la wallet dev (y, si quieres, bundle y snipe) en el paso Wallets.</p>
            ) : (
              <div className="space-y-3">
                {group("Bloque de creación", bundle.length ? "T+0 · el dev y el bundle entran juntos, atómicos" : "T+0 · la creación con el dev buy", "border-accent-a/70", block)}
                {group("Snipe", pro ? "después de la creación · cada una a su milisegundo" : "después de la creación · una tras otra", "border-buy/60", snipes)}
              </div>
            )}
          </div>
        </div>
        {buys && sellCount > 0 && (
          <p className="border-t border-line bg-surface-2/25 px-4 py-2 text-[11.5px] text-muted">
            Cada venta sale sola con el slippage de venta de Ajustes: por tiempo, a su milisegundo desde la creación (máx. 5 min); por market cap, cuando el token llega a ese valor (armada hasta 24 h). Si el lanzamiento se pausa o la bóveda se bloquea, se omite. Se cancelan desde el Live.
          </p>
        )}
      </section>

      <div id="funding" className="panel flex flex-wrap items-center gap-x-6 gap-y-3 p-4">
        <div>
          <p className="telemetry flex items-center gap-1.5">
            <Landmark className="size-3" aria-hidden /> Funder predeterminado
          </p>
          {def ? <p className="num mt-1 text-[16px]">{fmtLamports(balances[def.address], 3)}</p> : <p className="mt-1 text-[13px] text-muted">Aún no hay funder</p>}
        </div>
        <div>
          <p className="telemetry">Falta dispersar</p>
          <p className={`num mt-1 text-[16px] ${toSend > 0n ? "text-warn" : "text-buy"}`}>{fmtLamports(toSend, 4)}</p>
        </div>
        <p className="min-w-[200px] flex-1 text-[12px] text-muted">{toSend > 0n ? `${shortList.length} wallets por debajo de lo necesario (compra + fees + cuenta de token). La dispersión enseña sus fees antes de enviar.` : "Todas las wallets tienen saldo suficiente. Al lanzar se vuelve a comprobar."}</p>
        <button onClick={() => setFunding(true)} disabled={toSend <= 0n || funders.length === 0} className="btn btn-primary h-10 px-4 text-[13px]">
          Financiar desde el funder
        </button>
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
    </div>
  );
}
