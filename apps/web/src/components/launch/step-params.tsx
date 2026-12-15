"use client";

// Paso 5 · Parámetros. Arriba, en dos columnas, Montos y Perfil; debajo el Plan, que se ve como línea de tiempo o
// como tabla (montos, esperas y ventas de cada wallet), y al pie el Saldo. Antes: el perfil (cargar o guardar la configuración), dev buy, slippage, el plan wallet por wallet
// —cuánto compra, cuándo entra y cuándo vende (por tiempo o por market cap)—, la línea de tiempo y el saldo.
import { useState } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, Landmark } from "lucide-react";
import { MAX_DELAY_MS, MAX_SELL_MS, QUICK_GAP_MS, amountText, bundleAmounts, buysAfterCreate, delayOf, delayTimeline, fieldErrors, fmtMc, fmtMs, fundingNeeds, num, patchSell, planAmounts, sellOf, sellOk, sellRaw, toLamports, useDraft, type SellDraft } from "@/lib/draft";
import { fmtLamports, useBundleTip, useJitoTip } from "@/lib/chain";
import { DisperseDialog } from "@/components/wallets/funds-dialogs";
import { Field, Suffix } from "./ui";
import { useLaunchData } from "./use-launch-data";
import { LaunchTimeline } from "./launch-timeline";
import { useLaunchCosts } from "./summary";
import { ProfileBar } from "./profile-bar";

const short = (a?: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "N/D");

export function StepParams({ goto }: { goto: (step: number, field?: string) => void }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { wallets, byId, addressOf, balances, refresh } = useLaunchData();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const cost = useLaunchCosts();
  const [funding, setFunding] = useState(false);
  const [view, setView] = useState<"timeline" | "table">("timeline");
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
  // en Manual no hay columna de espera, pero sí la de venta (la de la dev)
  const cols = !buys ? "grid-cols-[84px_minmax(108px,1fr)_100px_252px_108px]" : "grid-cols-[84px_minmax(108px,1fr)_118px_100px_252px_108px]";
  // «Aplicar a todas» es para el bundle y el snipe: la venta de la dev solo se programa en su fila
  const sellers = [...bundle, ...plan];
  const setSell = (id: string, p: Partial<SellDraft>) => set(patchSell(useDraft.getState().draft, id, p));
  const sellCount = [...(d.devWalletId ? [d.devWalletId] : []), ...sellers].filter((id) => sellOf(d, id)).length;

  const row = (r: Row) => {
    const w = byId.get(r.id);
    const n = byNeed.get(r.id);
    const delayInvalid = r.kind === "snipe" && Number.isNaN(delayOf(d, r.id));
    const sell = sellOf(d, r.id);
    const raw = sellRaw(d, r.id);
    const badValue = !!sell && Number.isNaN(sell.kind === "time" ? sell.afterMs : sell.mcUsd);
    return (
      <li key={`${r.kind}-${r.id}`} className={`grid ${cols} items-center gap-3 px-3 py-1.5 text-[12.5px] hover:bg-surface-2/40`}>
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
          <span className="block truncate text-[13px] font-semibold">{w?.label ?? "N/D"}</span>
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
                <span className="num text-[10.5px] text-faint">{delayInvalid ? `0 a ${MAX_DELAY_MS.toLocaleString("es-ES")} ms` : `entra T+${fmtMs(cum[r.i] ?? 0)}`}</span>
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
        {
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
                  <span className="text-[11.5px] text-faint">{r.kind === "dev" ? "no vende sola · solo a mano" : "no vende sola"}</span>
                )}
              </span>
              {sell && (
                <span className={`num pl-[22px] text-[10.5px] ${sellOk(sell) ? "text-faint" : "text-sell"}`}>
                  {Number.isNaN(sell.pct) ? "de 1 a 100 %" : sell.kind === "time" ? (Number.isNaN(sell.afterMs) ? `de ${fmtMs(sell.minMs)} a ${fmtMs(MAX_SELL_MS)}` : `vende en T+${fmtMs(sell.afterMs)}`) : Number.isNaN(sell.mcUsd) ? "en miles de USD (50 = 50K)" : `vende al llegar a ${fmtMc(sell.mcUsd)}`}
                </span>
              )}
            </span>
        }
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
      <div>
        <p className="flex items-baseline gap-2.5 bg-surface-2/40 px-3 py-1.5">
          <span aria-hidden className={`size-2 translate-y-px rounded-[2px] ${tone}`} />
          <span className="telemetry text-[10px] text-fg">{title}</span>
          <span className="text-[11.5px] text-faint">{note}</span>
        </p>
        <ol>{rows.map(row)}</ol>
      </div>
    );

  const head = "sec-head";
  const planError = fe.delays ?? fe.amounts ?? fe.sells;
  return (
    // A toda la altura del asistente: Compra y Perfil arriba, el Plan crece hasta el Saldo (la línea de tiempo con
    // pistas más altas cuando sobra espacio) y el Saldo queda al pie.
    <div className="flex flex-col gap-2">
      {/* ── Compra (slippage y coste) y Perfil, lado a lado. Los montos están en el paso Wallets ── */}
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <section aria-label="Compra" className="isle">
          <p className={head}>Compra</p>
          <div className="flex flex-wrap items-start gap-x-6 gap-y-2 px-4 pt-2 pb-3">
            <div className="w-[150px]">
              <Field id="slippage" label="Slippage" error={fe.slippage} hint="Se envía tal cual.">
                <div className="relative">
                  <input id="slippage" inputMode="decimal" value={d.slippage} onChange={(e) => set({ slippage: e.target.value })} aria-invalid={!!fe.slippage} aria-describedby="slippage-msg" className="field num h-9 pr-8" />
                  <Suffix>%</Suffix>
                </div>
              </Field>
            </div>
            <div className="min-w-[200px] flex-1">
              <dl className="num grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-[12.5px] whitespace-nowrap" aria-label="Coste por lanzamiento">
                <dt className="telemetry text-[9.5px] leading-[18px]">Fees, propinas y rent</dt>
                <dd className="text-right">≈ {fmtLamports(cost.extra, 4)}</dd>
                <dt className="telemetry pt-1 text-[9.5px] leading-[18px] text-fg">Total por lanzamiento</dt>
                <dd className="pt-1 text-right text-[13.5px] font-medium">≈ {fmtLamports(cost.total, 3)}</dd>
              </dl>
              <p className="mt-1.5 text-[11.5px] text-faint">
                El dev buy y lo que compra cada wallet se ponen en{" "}
                <button onClick={() => goto(4, "devBuy")} className="text-accent underline underline-offset-2 hover:text-fg">
                  Wallets
                </button>
                .
              </p>
            </div>
          </div>
        </section>
        <section aria-label="Perfil" className="isle">
          <p className={head}>Perfil</p>
          <div className="px-4 pt-2 pb-3">
            <ProfileBar />
          </div>
        </section>
      </div>

      {/* ── El plan: como línea de tiempo o como tabla ── */}
      <section aria-label="Plan" className="isle flex flex-auto flex-col">
        <div className={`${head} justify-between`}>
          <span>
            Plan <span className="tracking-normal text-faint normal-case">· {block.length + snipes.length} wallets{sellCount ? ` · ${sellCount} venta${sellCount === 1 ? "" : "s"} programada${sellCount === 1 ? "" : "s"}` : ""}</span>
          </span>
          <div role="radiogroup" aria-label="Vista del plan" className="seg tracking-normal normal-case">
            <button type="button" role="radio" aria-checked={view === "timeline"} onClick={() => setView("timeline")} className="h-6 px-2.5 font-sans text-[11.5px]">
              Línea de tiempo
            </button>
            <button type="button" role="radio" aria-checked={view === "table"} onClick={() => setView("table")} className="h-6 px-2.5 font-sans text-[11.5px]">
              Tabla · montos, esperas y ventas
            </button>
          </div>
        </div>
        <div className="flex flex-auto flex-col px-4 pt-1 pb-2">
          {planError && (
            <p className="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] px-3 py-1.5 text-[12px] text-sell">
              {planError}
              {view === "timeline" && (
                <button onClick={() => setView("table")} className="underline underline-offset-2">
                  Corregir en la tabla
                </button>
              )}
            </p>
          )}
          {view === "timeline" ? (
            <LaunchTimeline fill />
          ) : (
            <section aria-label="Cada wallet">
          {(pro && plan.length > 0) || (buys && sellers.length > 0) ? (
            <div className="mb-3 space-y-1.5 rounded-[var(--radius-md)] bg-fill px-3.5 py-2.5 text-[12.5px] text-muted">
              <p className="telemetry text-[9.5px]">Aplicar a todas</p>
              {pro && plan.length > 0 && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    set({ delaysMs: { ...d.delaysMs, ...Object.fromEntries(plan.map((id) => [id, allDelay])) } });
                  }}
                  className="flex flex-wrap items-center gap-2"
                >
                  <label htmlFor="all-delay" className="w-[150px] text-fg">
                    Espera del snipe
                  </label>
                  <span className="relative">
                    <input id="all-delay" inputMode="numeric" value={allDelay} onChange={(e) => setAllDelay(e.target.value)} className="field num h-8 w-[104px] pr-8 text-right text-[12px]" />
                    <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[10.5px] text-faint">ms</span>
                  </span>
                  <span>entre cada compra</span>
                  <button type="submit" className="btn ml-auto h-8 text-[12px]">
                    Aplicar
                  </button>
                </form>
              )}
              {buys && sellers.length > 0 && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const cur = useDraft.getState().draft;
                    set({ sells: { ...cur.sells, ...Object.fromEntries(sellers.map((id) => [id, { on: true, by: allSell.by, ms: allSell.ms, mcK: allSell.mcK, pct: allSell.pct }])) } });
                  }}
                  className="flex flex-wrap items-center gap-2"
                >
                  <label htmlFor="all-sell-value" className="w-[150px] text-fg">
                    Venta programada
                  </label>
                  <span>{allSell.by === "time" ? "a los" : "al llegar a"}</span>
                  <input id="all-sell-value" inputMode={allSell.by === "time" ? "numeric" : "decimal"} value={allSell.by === "time" ? allSell.ms : allSell.mcK} onChange={(e) => setAllSell(allSell.by === "time" ? { ...allSell, ms: e.target.value } : { ...allSell, mcK: e.target.value })} className="field num h-8 w-[84px] text-right text-[12px]" />
                  <span role="radiogroup" aria-label="Disparador para todas" className="seg h-8">
                    <button type="button" role="radio" aria-checked={allSell.by === "time"} onClick={() => setAllSell({ ...allSell, by: "time" })} className="num px-2 text-[11px]" title="Por tiempo: milisegundos desde la creación">
                      ms
                    </button>
                    <button type="button" role="radio" aria-checked={allSell.by === "mc"} onClick={() => setAllSell({ ...allSell, by: "mc" })} className="num px-2 text-[11px]" title="Por market cap: miles de USD">
                      K$
                    </button>
                  </span>
                  <span>el</span>
                  <span className="relative">
                    <input aria-label="Porcentaje que venden todas" inputMode="decimal" value={allSell.pct} onChange={(e) => setAllSell({ ...allSell, pct: e.target.value })} className="field num h-8 w-[64px] pr-5 text-right text-[12px]" />
                    <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 text-[10.5px] text-faint">%</span>
                  </span>
                  <span className="text-faint" title="La venta de la dev no entra aquí: se programa en su fila">
                    {sellers.filter((id) => sellOf(d, id)).length ? `· ${sellers.filter((id) => sellOf(d, id)).length} de ${sellers.length} venden solas` : "· ninguna vende sola"} · sin la dev
                  </span>
                  <span className="ml-auto flex gap-1.5">
                    <button
                      type="button"
                      disabled={sellCount === 0}
                      onClick={() => {
                        const cur = useDraft.getState().draft;
                        // quitar todas sí alcanza a la dev (es la dirección segura)
                        set({ sells: Object.fromEntries(Object.entries(cur.sells ?? {}).map(([id, v]) => [id, { ...v, on: false }])), ...(cur.devSell ? { devSell: { ...cur.devSell, on: false } } : {}) });
                      }}
                      className="btn btn-ghost h-8 text-[12px]"
                    >
                      Quitar todas
                    </button>
                    <button type="submit" className="btn h-8 text-[12px]">
                      Aplicar
                    </button>
                  </span>
                </form>
              )}
            </div>
          ) : null}
          <div className="overflow-x-auto rounded-[var(--radius-md)] bg-surface-2/40">
            <div className={buys ? "min-w-[820px]" : "min-w-[700px]"}>
              <div aria-hidden className={`grid ${cols} gap-3 px-3 py-2`}>
                <span className="telemetry">Papel</span>
                <span className="telemetry">Wallet</span>
                {buys && <span className="telemetry text-right">{pro ? "Espera · entra" : "Entra"}</span>}
                <span className="telemetry text-right">Compra</span>
                <span className="telemetry">Venta · tiempo o mcap</span>
                <span className="telemetry text-right">Saldo</span>
              </div>
              {block.length + snipes.length === 0 ? (
                <p className="px-4 py-6 text-center text-[12.5px] text-muted">Asigna la wallet dev (y, si quieres, bundle y snipe) en el paso Wallets.</p>
              ) : (
                <>
                  {group("Bloque de creación", bundle.length ? "T+0 · el dev y el bundle entran juntos, atómicos" : "T+0 · la creación con el dev buy", "bg-[var(--primary-hi)]", block)}
                  {group("Snipe", pro ? "después de la creación · cada una a su milisegundo" : "después de la creación · una tras otra", "bg-buy", snipes)}
                </>
              )}
            </div>
          </div>
          {sellCount > 0 && (
            <p className="mt-3 text-[11.5px] leading-relaxed text-muted">
              Cada venta sale sola con el slippage de venta de Ajustes: por tiempo, a su milisegundo desde la creación (máx. 5 min); por market cap, cuando el token llega a ese valor (armada hasta 24 h). Si el lanzamiento se pausa o el servidor se reinicia, se omite. Se cancelan desde el Live.
            </p>
          )}
            </section>
          )}
        </div>
      </section>

      {/* ── Saldo ── */}
      <section aria-label="Saldo" className="isle shrink-0">
        <div id="funding" className="flex flex-wrap items-center gap-x-7 gap-y-2 px-4 py-3">
          <div>
            <p className="telemetry flex items-center gap-1.5">
              <Landmark className="size-3" aria-hidden /> Funder predeterminado
            </p>
            {def ? <p className="num mt-0.5 text-[15px]">{fmtLamports(balances[def.address], 3)}</p> : <p className="mt-0.5 text-[13px] text-muted">Aún no hay funder</p>}
          </div>
          <div>
            <p className="telemetry">Falta dispersar</p>
            <p className={`num mt-0.5 text-[15px] ${toSend > 0n ? "text-warn" : "text-buy"}`}>{fmtLamports(toSend, 4)}</p>
          </div>
          <p className="min-w-[200px] flex-1 text-[12px] text-muted">{toSend > 0n ? `${shortList.length} wallets por debajo de lo necesario (compra + fees + cuenta de token). La dispersión enseña sus fees antes de enviar.` : "Todas las wallets tienen saldo suficiente. Al lanzar se vuelve a comprobar."}</p>
          <button onClick={() => setFunding(true)} disabled={toSend <= 0n || funders.length === 0} className="btn btn-primary h-9 px-4 text-[13px]">
            Financiar desde el funder
          </button>
        </div>
      </section>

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
