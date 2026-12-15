"use client";

// «Fund wallets» (Wallets): financiar wallets desde el funder predeterminado en tres pasos, sobre la dispersión de
// siempre (`/operations`, kind "disperse": vista previa, confirmación y progreso en el servidor).
//   1. Wallets: agrupadas por carpeta, con casilla por grupo y por wallet, y el monto (fijo o «hasta X SOL»).
//   2. Resumen: la vista previa del servidor (lo que envías, cuántas reciben, desde qué funder y las fees).
//   3. Envío: el progreso y el resultado.
// Solo transferencia directa desde el funder. Sin exchanges, pools privados ni esperas aleatorias: nada que disimule
// que las wallets son del mismo operador (AGENTS.md).
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, CheckCircle2, ChevronDown, ChevronRight, CircleSlash, ExternalLink, Landmark, Loader2, PauseCircle, XCircle } from "lucide-react";
import type { FolderDto, WalletDto } from "@nebula/shared";
import { type ApiError } from "@/lib/api";
import { fmtLamports, useChain } from "@/lib/chain";
import { executeOp, getOp, previewOp, resumeOp, solToLamportsStr, type OperationInput, type OperationView } from "@/lib/operations";
import { toast } from "@/lib/toast";
import { Modal } from "./dialogs";

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const L = (v: string | bigint | undefined) => fmtLamports(v === undefined ? undefined : BigInt(v), 4);
type Step = "pick" | "summary" | "run";
type Group = { id: string; name: string; wallets: WalletDto[] };

export function FundWalletsDialog({ funder, wallets, folders, preselected, onClose, onDone }: { funder: WalletDto; wallets: WalletDto[]; folders: FolderDto[]; preselected: string[]; onClose: () => void; onDone: () => void }) {
  const balances = useChain((s) => s.balances);
  const balancesError = useChain((s) => s.balancesError);
  const refreshBalances = useChain((s) => s.refreshBalances);
  const [step, setStep] = useState<Step>("pick");
  const [sel, setSel] = useState<Set<string>>(() => new Set(preselected));
  const [mode, setMode] = useState<"each" | "upto">("each");
  const [amount, setAmount] = useState("0,1");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [op, setOp] = useState<OperationView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Grupos: una carpeta por grupo y «Sin carpeta»; una wallet en dos carpetas sale en las dos (la casilla es la misma)
  const groups = useMemo<Group[]>(() => {
    const out: Group[] = folders.map((f) => ({ id: f.id, name: f.name, wallets: wallets.filter((w) => w.folderIds.includes(f.id)) })).filter((g) => g.wallets.length);
    const loose = wallets.filter((w) => w.folderIds.length === 0);
    if (loose.length) out.push({ id: "none", name: "Sin carpeta", wallets: loose });
    return out;
  }, [folders, wallets]);

  const lam = solToLamportsStr(amount);
  const each = lam ? BigInt(lam) : 0n;
  const bal = (w: WalletDto) => balances[w.address] ?? 0n;
  /** Lo que recibe cada wallet: el monto fijo, o lo que le falta para llegar a «hasta». */
  const gets = (w: WalletDto) => (mode === "each" ? each : each > bal(w) ? each - bal(w) : 0n);
  const chosen = wallets.filter((w) => sel.has(w.id));
  const receiving = chosen.filter((w) => gets(w) > 0n);
  const total = receiving.reduce((a, w) => a + gets(w), 0n);
  // «Hasta un saldo» resta el saldo actual: sin saldos leídos, cada wallet parecería vacía y recibiría de más
  const unknown = mode === "upto" && (!!balancesError || chosen.some((w) => balances[w.address] === undefined));
  const funderBal = balances[funder.address];

  const toggle = (ids: string[], on: boolean) =>
    setSel((s) => {
      const n = new Set(s);
      for (const id of ids) {
        if (on) n.add(id);
        else n.delete(id);
      }
      return n;
    });

  async function toSummary() {
    if (!receiving.length) return;
    const input: OperationInput = mode === "each" ? { kind: "disperse", fromId: funder.id, toIds: receiving.map((w) => w.id), lamportsEach: each.toString() } : { kind: "disperse", fromId: funder.id, amounts: receiving.map((w) => ({ walletId: w.id, lamports: gets(w).toString() })) };
    setBusy(true);
    setError("");
    try {
      setOp(await previewOp(input));
      setStep("summary");
    } catch (e) {
      setError((e as ApiError).message);
    }
    setBusy(false);
  }

  async function confirm() {
    if (!op) return;
    setBusy(true);
    setError("");
    try {
      setOp(await executeOp(op.id));
      setStep("run");
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409) {
        setOp(await getOp(op.id));
        setError("El coste o los saldos cambiaron. Revisa el resumen nuevo y confirma otra vez.");
      } else setError(err.message);
    }
    setBusy(false);
  }

  // Progreso: la dispersión corre en el servidor aunque se cierre este diálogo
  useEffect(() => {
    if (step !== "run" || !op || op.status !== "RUNNING") return;
    const id = setInterval(async () => {
      try {
        const v = await getOp(op.id);
        setOp(v);
        if (v.status !== "RUNNING") {
          await refreshBalances();
          onDone();
          const ok = v.items.filter((i) => i.status === "OK").length;
          toast({ tone: v.status === "COMPLETED" ? "info" : "warn", title: `Fund wallets: ${v.status === "COMPLETED" ? "completado" : v.status === "PAUSED" ? "en pausa" : v.status === "PARTIAL" ? "parcial" : "fallido"}`, body: `${ok} transferencias confirmadas` });
        }
      } catch {}
    }, 1000);
    return () => clearInterval(id);
  }, [step, op, refreshBalances, onDone]);

  const steps: [Step, string][] = [
    ["pick", "Wallets"],
    ["summary", "Resumen"],
    ["run", "Envío"],
  ];
  const at = steps.findIndex(([s]) => s === step);

  return (
    <Modal title="Fund wallets" labelId="fund-title" onClose={onClose} width={600}>
      <ol aria-label="Pasos" className="mt-2 flex items-center gap-2 text-[12px]">
        {steps.map(([s, name], i) => (
          <li key={s} aria-current={i === at ? "step" : undefined} className={`flex items-center gap-1.5 ${i === at ? "font-semibold text-fg" : i < at ? "text-muted" : "text-faint"}`}>
            <span aria-hidden className={`grid size-5 place-items-center rounded-full text-[11px] ${i === at ? "bg-[var(--primary)] text-white" : i < at ? "bg-fill-hi text-fg" : "bg-fill"}`}>
              {i < at ? <Check className="size-3" strokeWidth={3} /> : i + 1}
            </span>
            {name}
            {i < steps.length - 1 && <span aria-hidden className="ml-1 h-px w-6 bg-[var(--border-strong)]" />}
          </li>
        ))}
      </ol>

      {step === "pick" && (
        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault();
            void toSummary();
          }}
        >
          <p className="text-[13px] text-muted">¿Qué wallets reciben y cuánto? Se envía desde el funder predeterminado, una transferencia directa a cada una.</p>

          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div role="radiogroup" aria-label="Monto" className="seg h-9">
              <button type="button" role="radio" aria-checked={mode === "each"} onClick={() => setMode("each")} className="px-3 text-[12.5px]">
                Fijo por wallet
              </button>
              <button type="button" role="radio" aria-checked={mode === "upto"} onClick={() => setMode("upto")} className="px-3 text-[12.5px]" title="Cada wallet recibe lo que le falta para llegar a ese saldo">
                Hasta un saldo
              </button>
            </div>
            <label className="text-[12.5px]">
              <span className="mb-1 block text-muted">{mode === "each" ? "SOL a cada wallet" : "Hasta este saldo"}</span>
              <span className="relative block">
                <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={!lam} aria-label={mode === "each" ? "SOL a cada wallet" : "Saldo al que llega cada wallet"} className="field num h-9 w-[150px] pr-11" />
                <span className="num pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-faint">SOL</span>
              </span>
            </label>
          </div>

          <div className="scroll-thin mt-3 max-h-[min(46vh,420px)] space-y-1 overflow-y-auto rounded-[var(--radius-md)] bg-fill p-1.5">
            {groups.length === 0 && <p className="p-4 text-center text-[13px] text-muted">No hay wallets activas. Créalas o impórtalas primero.</p>}
            {groups.map((g) => {
              const ids = g.wallets.map((w) => w.id);
              const n = ids.filter((id) => sel.has(id)).length;
              const expanded = open.has(g.id);
              const sum = g.wallets.reduce((a, w) => a + bal(w), 0n);
              return (
                <div key={g.id} className="rounded-[var(--radius-sm)] bg-surface-1">
                  <div className="flex items-center gap-2.5 px-2.5 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Todas las de ${g.name}`}
                      checked={n === ids.length}
                      ref={(el) => {
                        if (el) el.indeterminate = n > 0 && n < ids.length;
                      }}
                      onChange={(e) => toggle(ids, e.target.checked)}
                      className="size-4 shrink-0 accent-[var(--pick)]"
                    />
                    <button type="button" onClick={() => setOpen((s) => (s.has(g.id) ? new Set([...s].filter((x) => x !== g.id)) : new Set([...s, g.id])))} aria-expanded={expanded} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                      {expanded ? <ChevronDown className="size-3.5 shrink-0 text-faint" aria-hidden /> : <ChevronRight className="size-3.5 shrink-0 text-faint" aria-hidden />}
                      <span className="truncate text-[13px] font-semibold">{g.name}</span>
                      <span className="num shrink-0 text-[12px] text-faint">
                        {n ? `${n} de ${ids.length}` : `${ids.length} ${ids.length === 1 ? "wallet" : "wallets"}`}
                      </span>
                    </button>
                    <span className="num shrink-0 text-[12.5px] text-muted">{fmtLamports(sum, 3)}</span>
                  </div>
                  {expanded && (
                    <ul className="pb-1.5">
                      {g.wallets.map((w) => (
                        <li key={w.id} className="flex items-center gap-2.5 py-1 pr-2.5 pl-8 text-[12.5px]">
                          <input type="checkbox" aria-label={w.label} checked={sel.has(w.id)} onChange={(e) => toggle([w.id], e.target.checked)} className="size-4 shrink-0 accent-[var(--pick)]" />
                          <span className="min-w-0 flex-1 truncate">{w.label}</span>
                          <span className="num text-faint">{short(w.address)}</span>
                          <span className="num w-[92px] text-right text-muted">{balances[w.address] === undefined ? "N/D" : fmtLamports(bal(w), 3)}</span>
                          <span className={`num w-[96px] text-right ${sel.has(w.id) && gets(w) > 0n ? "text-fg" : "text-faint"}`}>{sel.has(w.id) ? (gets(w) > 0n ? `+${fmtLamports(gets(w), 4)}` : "ya llega") : ""}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12.5px]">
            <span className="num text-muted">
              <span className="text-fg">{chosen.length}</span> seleccionadas{mode === "upto" && chosen.length !== receiving.length ? ` · ${receiving.length} necesitan SOL` : ""}
            </span>
            <span className="flex items-center gap-1.5 text-muted">
              <Landmark className="size-3.5" aria-hidden /> {funder.label} · <span className="num">{fmtLamports(funderBal, 3)}</span>
            </span>
            <span className="ml-auto text-muted">
              Total <span className="num text-[15px] font-semibold text-fg">{fmtLamports(total, 4)}</span> <span className="text-faint">+ fees</span>
            </span>
          </div>
          {unknown && <p className="mt-2 text-[12.5px] text-warn">No se pudieron leer los saldos de todas las wallets elegidas. «Hasta un saldo» los necesita; usa un monto fijo o espera a que carguen.</p>}
          {error && <p className="mt-2 text-[12.5px] text-sell">{error}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn h-9">
              Cancelar
            </button>
            <button type="submit" disabled={!receiving.length || busy || unknown} className="btn btn-primary h-9 px-5 text-[13px] font-semibold">
              {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Continuar
            </button>
          </div>
        </form>
      )}

      {step === "summary" && op && <Summary op={op} funder={funder} error={error} busy={busy} onBack={() => (setStep("pick"), setError(""))} onConfirm={() => void confirm()} />}

      {step === "run" && op && (
        <Progress
          op={op}
          onResume={async () => {
            try {
              setOp(await resumeOp(op.id));
            } catch (e) {
              setError((e as ApiError).message);
            }
          }}
          error={error}
          onClose={onClose}
        />
      )}
    </Modal>
  );
}

function Summary({ op, funder, error, busy, onBack, onConfirm }: { op: OperationView; funder: WalletDto; error: string; busy: boolean; onBack: () => void; onConfirm: () => void }) {
  const items = op.items.filter((i) => i.status !== "SKIPPED");
  const after = op.sources.find((s) => s.address === funder.address);
  const amounts = items.map((i) => BigInt(i.lamports));
  const lo = amounts.reduce((a, b) => (b < a ? b : a), amounts[0] ?? 0n);
  const hi = amounts.reduce((a, b) => (b > a ? b : a), 0n);
  const row = (k: string, v: React.ReactNode, strong = false) => (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-muted">{k}</dt>
      <dd className={`num text-right ${strong ? "text-[18px] font-semibold" : ""}`}>{v}</dd>
    </div>
  );
  return (
    <div className="mt-4">
      <dl className="rounded-[var(--radius-md)] bg-fill px-4 py-2 text-[13px]">
        {row("Envías", L(op.totalLamports), true)}
        {row(`${items.length} ${items.length === 1 ? "wallet recibe" : "wallets reciben"}`, !items.length ? "N/D" : lo === hi ? `${L(lo)} cada una` : `entre ${L(lo)} y ${L(hi)}`)}
        {row(
          "Desde",
          <span className="flex items-center gap-1.5">
            <Landmark className="size-3.5 text-muted" aria-hidden /> {funder.label} <span className="text-faint">{short(funder.address)}</span>
          </span>,
        )}
        {row(`Fees de red (${op.chunks.length} ${op.chunks.length === 1 ? "transacción" : "transacciones"})`, `≈ ${fmtLamports(BigInt(op.feeTotal), 6)}`)}
        {after && row("Al funder le quedan", L(after.after))}
      </dl>
      {op.errors.length > 0 && (
        <ul className="mt-3 space-y-1 rounded-[var(--radius-sm)] bg-[var(--sell-soft)] p-3 text-[12.5px] text-sell">
          {op.errors.map((e) => (
            <li key={e} className="flex gap-2">
              <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {e}
            </li>
          ))}
        </ul>
      )}
      {op.warnings.map((w) => (
        <p key={w} className="mt-2 text-[12.5px] text-warn">
          {w}
        </p>
      ))}
      <p className="mt-3 text-[12px] text-faint">Una transferencia directa a cada wallet, agrupadas en pocas transacciones. El servidor vuelve a comprobar el coste al confirmar.</p>
      {error && <p className="mt-2 text-[12.5px] text-warn">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onBack} className="btn h-9">
          Atrás
        </button>
        <button type="button" onClick={onConfirm} disabled={op.errors.length > 0 || busy} className="cta h-9 px-5 text-[13px] font-semibold">
          {busy && <Loader2 className="mr-1.5 inline size-3.5 animate-spin" aria-hidden />}
          Confirmar
        </button>
      </div>
    </div>
  );
}

function Progress({ op, onResume, error, onClose }: { op: OperationView; onResume: () => void; error: string; onClose: () => void }) {
  const items = op.items.filter((i) => i.status !== "SKIPPED");
  const ok = items.filter((i) => i.status === "OK").length;
  const failed = items.filter((i) => i.status === "FAILED").length;
  const running = op.status === "RUNNING";
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between text-[13px]">
        <p aria-live="polite" className="font-semibold">
          {running ? "Enviando…" : op.status === "COMPLETED" ? "Listo: todas las wallets recibieron su SOL." : op.status === "PAUSED" ? "En pausa." : op.status === "PARTIAL" ? "Parcial: revisa los motivos." : "No se pudo completar."}
        </p>
        <p className="num text-muted">
          {ok} de {items.length}
          {failed ? ` · ${failed} fallidas` : ""}
        </p>
      </div>
      <div aria-hidden className="mt-2 h-1.5 overflow-hidden rounded-full bg-fill">
        <div className={`h-full rounded-full transition-[width] duration-300 ${failed ? "bg-warn" : "bg-buy"}`} style={{ width: `${items.length ? (ok / items.length) * 100 : 0}%` }} />
      </div>
      <ul className="scroll-thin mt-3 max-h-[min(40vh,320px)] space-y-1 overflow-y-auto">
        {op.items.map((i) => (
          <li key={i.idx} className="flex flex-wrap items-center gap-2 rounded-[var(--radius-sm)] bg-fill px-3 py-1.5 text-[12px]">
            {i.status === "OK" ? <CheckCircle2 className="size-3.5 text-buy" aria-label="confirmada" /> : i.status === "FAILED" ? <XCircle className="size-3.5 text-sell" aria-label="fallida" /> : i.status === "SKIPPED" ? <CircleSlash className="size-3.5 text-faint" aria-label="omitida" /> : running ? <Loader2 className="size-3.5 animate-spin text-muted" aria-label="enviando" /> : <ArrowRight className="size-3.5 text-faint" aria-hidden />}
            <span className="min-w-0 flex-1 truncate">{i.toLabel ?? <span className="num">{short(i.to)}</span>}</span>
            <span className="num">{L(i.lamports)}</span>
            {i.signature && (
              <a href={`https://solscan.io/tx/${i.signature}`} target="_blank" rel="noreferrer" aria-label="Ver transacción" className="text-faint hover:text-fg">
                <ExternalLink className="size-3" />
              </a>
            )}
            {i.reason && <span className="w-full basis-full pl-6 text-[11.5px] text-warn">{i.reason}</span>}
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-[12.5px] text-warn">{error}</p>}
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="text-[12px] text-faint">{running ? "Corre en el servidor: puedes cerrar este diálogo." : ""}</p>
        <div className="flex gap-2">
          {op.status === "PAUSED" && (
            <button onClick={onResume} className="btn h-9">
              <PauseCircle className="size-3.5" aria-hidden /> Reanudar
            </button>
          )}
          <button onClick={onClose} className={`btn h-9 ${running ? "" : "btn-primary px-5"}`}>
            {running ? "Cerrar" : "Hecho"}
          </button>
        </div>
      </div>
    </div>
  );
}
