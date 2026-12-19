"use client";

// Relanzar (`/relaunch?mint=<CA>`): la ventana pequeña que abre la extensión desde GMGN Trenches y Axiom Pulse. Copia
// los datos del token a un borrador NUEVO, deja elegir perfil, modo, comisiones y wallets, y lanza tras una revisión.
// No es otro motor de lanzamiento: usa el mismo borrador (`useDraft`), las mismas validaciones y el mismo «Lanzar»
// (`useLaunchAction`) que el asistente, y desde aquí se puede seguir en él. Dos pasos a propósito: lo que se copia es
// el token de otro, así que antes de lanzar se ve entero y se avisa si queda igual que el original.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, ArrowUpRight, CheckCircle2, ClipboardPaste, Loader2, Rocket, Search, TriangleAlert } from "lucide-react";
import { isSolanaAddress } from "@nebula/shared";
import { BrandMark } from "@/components/brand";
import { TokenMark } from "@/components/token-avatar";
import { api, type ApiError } from "@/lib/api";
import { fmtLamports, useBundleTip, useChain, useChainStatusPolling, useJitoTip } from "@/lib/chain";
import { bundleAmounts, buysAfterCreate, delayOf, fieldErrors, fundingNeeds, MAX_BUNDLE_BUYS, patchAmount, planAmounts, sellList, sellOf, sellOk, solText, toLamports, useDraft, type Draft } from "@/lib/draft";
import { assignWalletRole } from "@/lib/draft-bulk";
import { useLaunchRun } from "@/lib/launch-run";
import { shareLaunch } from "@/lib/launch-share";
import { userKey } from "@/lib/local-prefs";
import { applyLaunchPreset, listPresets, type Preset } from "@/lib/presets";
import { originalLinks, relaunchPatch, sameIdentity, takeClone, type Origin } from "@/lib/relaunch";
import { useSession } from "@/lib/session";
import { IMG_TYPES, pickMedia, retryUpload, VID_TYPES } from "@/lib/token-media";
import { ShareEditor, ShareList } from "./fee-shares";
import { profileSummary } from "./profile-bar";
import { LaunchCostBreakdown, LaunchFailure, useLaunchAction, useLaunchCosts } from "./summary";
import { useLaunchData } from "./use-launch-data";

const MODES = { quick: "Quick", pro: "Pro", manual: "Manual" } as const;
const sum = (l: bigint[]) => l.reduce((a, x) => a + x, 0n);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function Relaunch() {
  const params = useSearchParams();
  const mint = (params.get("mint") ?? "").trim();
  const draftParam = params.get("draft");
  // aquí no hay barra de estado, que es quien lo pide en el resto de la app: sin él no se sabe la propina de Jito ni si hay RPC
  useChainStatusPolling();
  if (!isSolanaAddress(mint)) return <AskMint bad={mint} />;
  return <RelaunchWindow key={mint} mint={mint} draftParam={draftParam} />;
}

function Header({ children }: { children?: React.ReactNode }) {
  const test = useChain((s) => s.status?.profile === "test");
  return (
    <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2.5 bg-bg px-4">
      <BrandMark size={22} bare />
      <h1 className="text-[15px] font-semibold tracking-[-0.015em]">Relanzar token</h1>
      {test && <span className="chip chip-warn h-5 px-1.5 text-[10.5px]">PRUEBAS</span>}
      <span className="ml-auto">{children}</span>
    </header>
  );
}

const Shell = ({ children }: { children: React.ReactNode }) => <div className="relaunch mx-auto flex min-h-[var(--vh100)] w-full max-w-[560px] flex-col">{children}</div>;

/** Sin CA (o con uno que no vale): se pega a mano. Es también la forma de usar la ventana sin la extensión. */
function AskMint({ bad }: { bad: string }) {
  const [value, setValue] = useState(bad);
  const ok = isSolanaAddress(value.trim());
  const go = () => {
    if (ok) window.history.replaceState(null, "", `/relaunch?mint=${encodeURIComponent(value.trim())}`);
  };
  return (
    <Shell>
      <Header />
      <form
        className="isle mx-2 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <label htmlFor="relaunch-mint" className="text-[13px] font-medium">
          Dirección del token (CA)
        </label>
        <div className="mt-1.5 flex gap-2">
          <input id="relaunch-mint" autoFocus spellCheck={false} autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Pega el CA de Solana" className="field h-9 min-w-0 flex-1 font-mono text-[12px]" aria-invalid={!!value.trim() && !ok} aria-describedby="relaunch-mint-msg" />
          <button
            type="button"
            className="btn h-9 px-3 text-[12.5px]"
            onClick={() =>
              navigator.clipboard
                .readText()
                .then((t) => setValue(t.trim().slice(0, 64)))
                .catch(() => {})
            }
          >
            <ClipboardPaste className="size-3.5" aria-hidden /> Pegar
          </button>
        </div>
        <p id="relaunch-mint-msg" className={`mt-1.5 text-[12px] ${value.trim() && !ok ? "text-sell" : "text-muted"}`}>
          {value.trim() && !ok ? "No es una dirección de Solana." : "Se copian el nombre, el símbolo, la descripción y la imagen. No se lanza nada."}
        </p>
        <button type="submit" disabled={!ok} className="btn btn-primary mt-3 h-9 w-full text-[13px] font-semibold">
          Copiar los datos
        </button>
      </form>
    </Shell>
  );
}

/** `loading`: leyendo un borrador ya copiado. `copying` y `error`: solo afectan a la sección Token; lo demás ya se usa. */
type Load = { state: "loading" } | { state: "copying" } | { state: "error"; message: string } | { state: "ready" };

function RelaunchWindow({ mint, draftParam }: { mint: string; draftParam: string | null }) {
  const uid = useSession((s) => s.status?.user.id);
  const d = useDraft((s) => s.draft);
  const [load, setLoad] = useState<Load>({ state: draftParam ? "loading" : "copying" });
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [fresh, setFresh] = useState(false);
  const [view, setView] = useState<"edit" | "review">("edit");
  const [handed, setHanded] = useState(false);
  const started = useRef<string | null>(null);

  useEffect(() => (uid ? shareLaunch(uid) : undefined), [uid]);

  const copy = useCallback(
    async (mine: () => boolean) => {
      setLoad({ state: "copying" });
      try {
        const c = await takeClone(mint);
        if (!mine()) return;
        const draft = useDraft.getState();
        draft.set(relaunchPatch(c));
        setOrigin({ mint, name: c.name, symbol: c.symbol, links: c.links });
        setWarnings(c.warnings);
        setLoad({ state: "ready" });
        void useLaunchRun.getState().load(draft.draft.draftId);
      } catch (e) {
        if (mine()) setLoad({ state: "error", message: (e as ApiError).message });
      }
    },
    [mint],
  );
  const start = useCallback(
    async (draftId: string | null) => {
      const turn = `${mint}|${draftId ?? Date.now()}`;
      started.current = turn;
      const mine = () => started.current === turn;
      const run = useLaunchRun.getState();
      run.reset();
      const draft = useDraft.getState();
      await draft.hydrate(draftId, !draftId);
      if (!mine()) return;
      // Borrador ya copiado (recargar la ventana): no se vuelve a copiar encima de lo editado
      if (draftId && useDraft.getState().draft.draftId === draftId) {
        void run.load(draftId);
        setLoad({ state: "ready" });
        api<Origin>(`/launches/clone/preview?mint=${encodeURIComponent(mint)}`).then((o) => mine() && setOrigin(o), () => {});
        return;
      }
      setFresh(true);
      await copy(mine);
    },
    [mint, copy],
  );
  useEffect(() => {
    // una sola vez por ventana: copiar sube la imagen al almacén
    if (!started.current) void start(draftParam);
  }, [start, draftParam]);

  // Guardado el borrador (autoguardado, sin hacer esperar a nadie: lleva la foto dentro), la dirección apunta a él:
  // recargar sigue donde estaba, sin copiar ni subir la imagen otra vez
  const draftSaved = useDraft((s) => s.save === "saved");
  useEffect(() => {
    if (fresh && load.state === "ready" && draftSaved) window.history.replaceState(null, "", `/relaunch?mint=${encodeURIComponent(mint)}&draft=${encodeURIComponent(d.draftId)}`);
  }, [fresh, load.state, draftSaved, mint, d.draftId]);

  const launched = useLaunchRun((s) => !!s.view && !["PREPARED", "FAILED"].includes(s.view.status));
  const sent = useLaunchRun((s) => s.pending?.id === d.draftId && s.pending.phase === "sent");
  // El Live ya está abierto en su pestaña: esta ventana sobra (si el navegador no deja cerrarla, se queda el aviso)
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => window.close(), 900);
    return () => clearTimeout(t);
  }, [sent]);

  if (load.state === "loading")
    return (
      <Shell>
        <Header />
        <div className="flex flex-col gap-2 px-2" aria-busy="true">
          <p role="status" className="flex items-center gap-2 px-2 pb-1 text-[13px] text-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Abriendo el borrador…
          </p>
          <div className="skeleton h-[190px] rounded-[var(--radius-lg)]" />
          <div className="skeleton h-[120px] rounded-[var(--radius-lg)]" />
          <div className="skeleton h-[240px] rounded-[var(--radius-lg)]" />
        </div>
      </Shell>
    );
  if (launched) return <Launched />;
  if (handed)
    return (
      <Shell>
        <Header />
        <div role="status" className="isle mx-2 p-5">
          <p className="text-[15px] font-semibold">Sigue en el asistente</p>
          <p className="mt-1.5 text-[13px] text-muted">El borrador está abierto en otra pestaña. Ya puedes cerrar esta ventana.</p>
        </div>
      </Shell>
    );
  return (
    <Shell>
      <Header>
        {load.state === "ready" && <WizardLink onHanded={() => setHanded(true)} />}
      </Header>
      {/* «Editar» sigue montado durante la revisión: volver no pierde el filtro ni el desplazamiento de la lista */}
      <div hidden={view !== "edit"}>
        <Edit load={load} onRetry={() => void copy(() => true)} fresh={fresh} origin={origin} warnings={warnings} onReview={() => setView("review")} />
      </div>
      {view === "review" && <Review origin={origin} onBack={() => setView("edit")} />}
    </Shell>
  );
}

/** Lo que no cabe aquí (esperas, ventas, vanity, programar) se sigue en el asistente con el mismo borrador. */
function WizardLink({ onHanded }: { onHanded: () => void }) {
  const id = useDraft((s) => s.draft.draftId);
  const flush = useDraft((s) => s.flush);
  const router = useRouter();
  return (
    <button
      type="button"
      className="btn btn-ghost h-8 px-2.5 text-[12px] text-accent"
      onClick={async () => {
        // la pestaña se abre en el mismo clic (si no, el navegador la bloquea) y carga el borrador ya guardado
        const w = window.open("about:blank", "_blank");
        await flush();
        const url = `/launch/new?draft=${encodeURIComponent(id)}`;
        if (w) {
          w.location.replace(url);
          // dos ventanas sobre el mismo borrador se pisarían el autoguardado: esta deja de editar y se cierra (el
          // navegador puede negarse a cerrarla, p. ej. después de pasar por el login)
          onHanded();
          window.close();
        } else router.push(url);
      }}
    >
      Abrir en el asistente <ArrowUpRight className="size-3.5" aria-hidden />
    </button>
  );
}

function Launched() {
  const view = useLaunchRun((s) => s.view)!;
  return (
    <Shell>
      <Header />
      <div role="status" className="isle mx-2 p-5">
        <p className="flex items-center gap-2 text-[15px] font-semibold">
          <CheckCircle2 className="size-4 text-buy" aria-hidden /> ${view.symbol} está en marcha
        </p>
        <p className="mt-1.5 text-[13px] text-muted">Sigue en su Live, con tus wallets y tus órdenes. Ya puedes cerrar esta ventana.</p>
        <a href={`/t/${view.mint}?launch=${encodeURIComponent(view.id)}`} target="_blank" rel="noreferrer" className="cta mt-4 flex h-10 items-center justify-center gap-2 text-[13.5px] font-semibold">
          Abrir el Live <ArrowUpRight className="size-4" aria-hidden />
        </a>
      </div>
    </Shell>
  );
}

function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="isle px-4 pt-3 pb-4">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-3">
        <h2 className="text-[13.5px] font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Labeled({ id, label, error, className = "", children }: { id: string; label: string; error?: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <label htmlFor={id} className="mb-1 block text-[12px] text-muted">
        {label}
      </label>
      {children}
      {error && <p className="mt-1 text-[12px] text-sell">{error}</p>}
    </div>
  );
}

function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="seg flex w-full">
      {options.map(([id, text]) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} onClick={() => onChange(id)} className="h-8 flex-1 px-2 text-[12.5px] font-medium">
          {text}
        </button>
      ))}
    </div>
  );
}

/** Campos de esta ventana a los que se puede saltar desde «Falta para lanzar»; el resto se corrige en el asistente. */
const focusField = (field: string) => {
  const el = document.getElementById(field === "devWallet" ? "relaunch-dev" : field === "plan" || field === "bundle" || field === "funding" || field === "amounts" ? "relaunch-wallets" : field);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  (el.matches("input,textarea,select,button") ? el : (el.querySelector<HTMLElement>("input,select,button") ?? el)).focus({ preventScroll: true });
};

function Edit({ load, onRetry, fresh, origin, warnings, onReview }: { load: Load; onRetry: () => void; fresh: boolean; origin: Origin | null; warnings: string[]; onReview: () => void }) {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { blockers } = useLaunchAction({ tab: true });
  const costs = useLaunchCosts();
  // sin la red, las wallets y los saldos leídos, el coste y lo que falta serían falsos
  const { loaded } = useLaunchData();
  const known = useChain((s) => !!s.status && (s.balancesAt > 0 || !!s.balancesError)) && loaded;
  const ready = known && load.state === "ready";
  const [missing, setMissing] = useState(false);
  const [sharing, setSharing] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const up = d.upload;
  const theirs = originalLinks(d, origin);

  return (
    <>
      <div className="flex flex-col gap-2 px-2 pb-2">
        {warnings.map((w) => (
          <p key={w} role="status" className="flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-warn">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {w}
          </p>
        ))}

        {load.state !== "ready" ? (
          <Section title="Token">
            {load.state === "error" ? (
              <div role="alert">
                <p className="flex items-center gap-2 text-[13.5px] font-semibold">
                  <TriangleAlert className="size-4 text-warn" aria-hidden /> No se pudo copiar el token
                </p>
                <p className="mt-1.5 text-[13px] text-muted">{load.message}</p>
                <button type="button" onClick={onRetry} className="btn mt-3 h-9 px-4 text-[13px] font-semibold">
                  Reintentar
                </button>
              </div>
            ) : (
              // mide lo mismo que los campos con enlaces (lo habitual): al llegar los datos nada salta
              <div aria-busy="true" className="relative h-[249px]">
                <p role="status" className="sr-only">
                  Copiando los datos del token…
                </p>
                <div className="flex gap-3">
                  <div className="skeleton size-[92px] rounded-[var(--radius-md)]" />
                  <div className="skeleton h-[138px] flex-1 rounded-[var(--radius-md)]" />
                </div>
                <div className="skeleton mt-3 h-[52px] rounded-[var(--radius-md)]" />
              </div>
            )}
          </Section>
        ) : (
          <Section title="Token">
            <div className="flex gap-3">
              <div className="w-[92px] shrink-0">
                <button id="image" type="button" onClick={() => fileRef.current?.click()} aria-label="Cambiar la imagen del token" className="relative block size-[92px] overflow-hidden rounded-[var(--radius-md)] bg-[var(--field)]">
                  {d.image?.type.startsWith("video") && d.image.url ? <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline /> : <TokenMark src={d.image?.url} symbol={d.symbol} size={92} rounded="rounded-[var(--radius-md)]" />}
                  <span className="absolute inset-x-0 bottom-0 bg-[color-mix(in_oklab,var(--bg)_72%,transparent)] py-1 text-center text-[11.5px] font-medium">{up.status === "uploading" ? `${Math.round(up.progress)} %` : "Cambiar"}</span>
                </button>
                <input ref={fileRef} type="file" accept={[...IMG_TYPES, ...VID_TYPES].join(",")} className="sr-only" tabIndex={-1} aria-label="Archivo de imagen o vídeo" onChange={(e) => setFileError(pickMedia(e.target.files?.[0]))} />
              </div>
              <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] content-start gap-x-2 gap-y-2">
                <Labeled id="name" label="Nombre" error={fe.name}>
                  <input id="name" value={d.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={!!fe.name} className="field h-9 text-[13.5px] font-medium" />
                </Labeled>
                <Labeled id="symbol" label="Símbolo" error={fe.symbol}>
                  <input id="symbol" value={d.symbol} onChange={(e) => set({ symbol: e.target.value.toUpperCase().replace(/\s/g, "") })} aria-invalid={!!fe.symbol} className="field num h-9 text-[13.5px] font-medium uppercase" />
                </Labeled>
                <Labeled id="description" label="Descripción" error={fe.description} className="col-span-2">
                  <textarea id="description" rows={2} value={d.description} onChange={(e) => set({ description: e.target.value })} aria-invalid={!!fe.description} className="field resize-y text-[12.5px] leading-snug" />
                </Labeled>
              </div>
            </div>
            {(fileError || up.status === "error") && (
              <p className="mt-2 text-[12px] text-sell">
                {fileError ?? up.error}{" "}
                {!fileError && (
                  <button type="button" className="underline underline-offset-2" onClick={() => !retryUpload() && fileRef.current?.click()}>
                    Volver a subir
                  </button>
                )}
              </p>
            )}
            <div role="group" aria-label="Enlaces (opcionales)" className="mt-3 grid grid-cols-3 gap-2">
              {(
                [
                  ["x", "X", "https://x.com/…"],
                  ["telegram", "Telegram", "https://t.me/…"],
                  ["web", "Web", "https://…"],
                ] as const
              ).map(([key, label, ph]) => (
                <Labeled key={key} id={key} label={label} error={fe[key]}>
                  <input id={key} value={d.links[key]} placeholder={ph} onChange={(e) => set({ links: { ...d.links, [key]: e.target.value.trim() } })} aria-invalid={!!fe[key]} className="field h-8 text-[12px]" />
                </Labeled>
              ))}
            </div>
            {theirs.length > 0 && (
              <div className="mt-2 flex items-center justify-between gap-3">
                <p className="text-[12px] leading-snug text-muted">Copiados del original: {theirs.join(", ")}.</p>
                <button type="button" onClick={() => set({ links: { x: "", telegram: "", web: "" } })} className="btn btn-ghost h-7 shrink-0 px-2.5 text-[12px]">
                  Quitar enlaces
                </button>
              </div>
            )}
          </Section>
        )}

        <ProfileSection fresh={fresh} />

        <Section title="Lanzamiento" aside={<span className="text-[12px] text-muted">Solana · Pump.fun · par SOL</span>}>
          <div className="grid grid-cols-2 gap-2">
            <Seg label="Modo de lanzamiento" value={d.launchMode} options={[["quick", "Quick"], ["pro", "Pro"], ["manual", "Manual"]] as const} onChange={(launchMode) => set({ launchMode })} />
            <Seg label="Modo de Pump.fun" value={d.mode} options={[["classic", "Classic"], ["mayhem", "Mayhem"]] as const} onChange={(mode) => set({ mode })} />
          </div>
          <p className="mt-3 mb-1 text-[12px] text-muted">Comisiones del creador</p>
          <div id="feeShares">
            <Seg label="Destino de las comisiones" value={d.feeMode} options={[["creator", "Wallet dev"], ["holders", "Holders"], ["shared", d.feeMode === "shared" ? `Reparto (${d.feeShares.length})` : "Repartir"]] as const} onChange={(v) => (v === "shared" ? setSharing(true) : set({ feeMode: v }))} />
          </div>
          <p className="mt-1.5 text-[12px] leading-snug text-muted">{d.feeMode === "shared" ? "El reparto queda fijo al terminar las compras y ya no se puede cambiar." : "Después de lanzar no se puede cambiar el destino."}</p>
          {sharing && <ShareEditor close={() => setSharing(false)} />}
        </Section>

        <WalletsSection />
      </div>

      <footer className="sticky bottom-0 z-20 mt-auto bg-bg px-4 pt-2.5 pb-3">
        {ready && missing && blockers.length > 0 && (
          <div className="mb-2.5 rounded-[var(--radius-md)] bg-fill px-3 py-2.5">
            <p className="text-[12.5px] font-semibold">Falta para lanzar</p>
            <ul className="mt-1 space-y-1">
              {blockers.map((b) => (
                <li key={b.id} className="flex items-start justify-between gap-3 text-[12px] text-muted">
                  <span>{b.message}</span>
                  {["delays", "sells", "range", "overlap"].includes(b.field) || b.field.startsWith("guard") ? (
                    <span className="shrink-0 text-faint">en el asistente</span>
                  ) : (
                    <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => focusField(b.field)}>
                      Corregir
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex items-center gap-4">
          <p className="min-w-0 flex-1">
            <span className="block text-[12px] text-muted">Coste estimado</span>
            <span className="num block text-[19px] leading-tight font-semibold tracking-[-0.02em]">{known ? `≈ ${fmtLamports(costs.total, 3)}` : "N/D"}</span>
          </p>
          <button type="button" disabled={!ready} onClick={() => (blockers.length ? setMissing(true) : onReview())} className="btn btn-primary h-11 min-w-[190px] px-5 text-[14px] font-semibold">
            {load.state === "copying" ? "Copiando el token…" : load.state === "error" ? "Falta el token" : !known ? "Leyendo la red…" : blockers.length ? `${blockers.length === 1 ? "Falta 1 cosa" : `Faltan ${blockers.length} cosas`}` : <>Revisar <ArrowRight className="size-4" aria-hidden /></>}
          </button>
        </div>
      </footer>
    </>
  );
}

/** Lo que trae el perfil y no se edita aquí: se dice, para que nada se lance sin que se vea. */
export function extraFacts(d: Draft): string[] {
  const buys = buysAfterCreate(d);
  const waits = d.launchMode === "pro" ? d.plan.map((id) => delayOf(d, id)).filter((ms) => ms > 0) : [];
  const sells = sellList(d).filter((s) => s.walletId !== d.devWalletId).length;
  const dev = d.devWalletId ? sellOf(d, d.devWalletId) : null;
  return [
    ...(waits.length ? [`${plural(waits.length, "espera")} de hasta ${Math.max(...waits).toLocaleString("es-ES")} ms`] : []),
    ...(sells ? [plural(sells, "venta programada", "ventas programadas")] : []),
    ...(sellOk(dev) ? [`la dev vende el ${dev.pct.toLocaleString("es-ES")} %`] : []),
    ...(buys && d.guardEnabled ? ["Launch Guard"] : []),
    `slippage ${d.slippage} %`,
  ];
}

function ProfileSection({ fresh }: { fresh: boolean }) {
  const uid = useSession((s) => s.status?.user.id);
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const { wallets, loaded } = useLaunchData();
  const [items, setItems] = useState<Preset[] | null>(null);
  const [pick, setPick] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const lastKey = userKey(uid, "relaunch.profile.v1");
  const auto = useRef(false);

  useEffect(() => {
    let alive = true;
    listPresets("launch").then((r) => alive && setItems(r), () => alive && setItems([]));
    return () => {
      alive = false;
    };
  }, []);

  const apply = useCallback(
    (p: Preset) => {
      const { patch, dropped, devMissing } = applyLaunchPreset(useDraft.getState().draft, p.data, new Set(wallets.filter((w) => !w.archived).map((w) => w.id)));
      set(patch);
      setPick(p.id);
      setNote([dropped > 0 ? `${plural(dropped, "wallet")} de este perfil ya no ${dropped === 1 ? "está" : "están"}.` : "", devMissing ? "Su wallet dev ya no está: elige otra." : ""].filter(Boolean).join(" ") || null);
      try {
        if (lastKey) localStorage.setItem(lastKey, p.id);
      } catch {}
    },
    [wallets, set, lastKey],
  );

  // El último perfil usado aquí entra solo, pero únicamente en un borrador recién copiado: nunca pisa lo ya editado
  useEffect(() => {
    if (!fresh || auto.current || !items || !loaded || !lastKey) return;
    auto.current = true;
    let last: string | null = null;
    try {
      last = localStorage.getItem(lastKey);
    } catch {}
    const p = items.find((x) => x.id === last);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local aplicada una sola vez, al llegar los perfiles y las wallets
    if (p) apply(p);
  }, [fresh, items, loaded, lastKey, apply]);

  return (
    <Section title="Perfil de lanzamiento">
      <select
        aria-label="Perfil de lanzamiento"
        value={pick}
        disabled={!items?.length || !loaded}
        onChange={(e) => {
          const p = items?.find((x) => x.id === e.target.value);
          if (p) apply(p);
        }}
        className="field h-9 py-0 text-[13px] disabled:opacity-60"
      >
        <option value="" disabled={!!pick}>
          {items === null ? "Cargando…" : items.length ? "Elige un perfil…" : "Aún no hay perfiles guardados"}
        </option>
        {items?.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name} · {profileSummary(p.data)}
          </option>
        ))}
      </select>
      {note && <p className="mt-1.5 text-[12px] text-warn">{note}</p>}
      <p className="mt-1.5 text-[12px] leading-snug text-muted">{pick ? `También aplica: ${extraFacts(d).join(", ")}.` : items?.length === 0 ? "Se guardan en el asistente, en Parámetros. Mientras tanto, elige abajo." : "Rellena modo, comisiones, wallets, montos y ventas de una vez."}</p>
    </Section>
  );
}

function WalletsSection() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const { wallets, loaded, balances, addressOf } = useLaunchData();
  const jitoTip = useJitoTip();
  const bundleTip = useBundleTip();
  const [q, setQ] = useState("");
  const usable = useMemo(() => wallets.filter((w) => w.kind === "wallet" && !w.archived).sort((a, b) => Number(b.role === "dev") - Number(a.role === "dev") || a.label.localeCompare(b.label, "es", { numeric: true })), [wallets]);
  const bundle = d.bundle ?? [];
  const buys = buysAfterCreate(d);
  const others = usable.filter((w) => w.id !== d.devWalletId);
  const shown = others.filter((w) => !q.trim() || `${w.label} ${w.address}`.toLowerCase().includes(q.trim().toLowerCase()));
  const short = new Map(fundingNeeds(d, { balances, addressOf, tipLamports: jitoTip, bundleTipLamports: bundleTip }).filter((n) => n.short > 0n).map((n) => [n.walletId, n.short]));
  const bA = bundleAmounts(d);
  const sA = planAmounts(d);
  const amountOf = (id: string) => {
    if (d.amountMode === "fixed") return d.fixedAmount;
    if (d.amountMode === "custom") return d.amounts?.[id] ?? d.fixedAmount;
    const i = bundle.indexOf(id);
    return solText(i >= 0 ? bA[i] : (sA[d.plan.indexOf(id)] ?? 0n));
  };
  const assign = (id: string, role: "dev" | "bundle" | "snipe" | "none") => {
    const patch = assignWalletRole(useDraft.getState().draft, id, role) as Partial<Draft>;
    if (Object.keys(patch).length) set(patch);
  };
  const bal = (address: string) => (balances[address] === undefined ? "N/D" : fmtLamports(balances[address], 3));
  const dev = usable.find((w) => w.id === d.devWalletId);

  if (loaded && usable.length === 0)
    return (
      <Section title="Wallets">
        <p className="text-[13px] text-muted">Aún no tienes wallets en Nox.</p>
        <a href="/wallets" target="_blank" rel="noreferrer" className="btn mt-3 h-9 px-3 text-[12.5px]">
          Crear o importar wallets <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </Section>
    );

  return (
    <Section
      title="Wallets"
      aside={
        short.size > 0 && (
          <a href="/wallets?fund=1" target="_blank" rel="noreferrer" className="flex items-center gap-1 text-[12px] text-accent hover:underline">
            Financiar {plural(short.size, "wallet")} <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
        )
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)_118px] gap-2">
        <Labeled id="relaunch-dev" label="Dev (crea el token)">
          <select id="relaunch-dev" value={d.devWalletId} onChange={(e) => assign(e.target.value, "dev")} className="field h-9 py-0 text-[13px]">
            <option value="" disabled>
              Elige la wallet dev…
            </option>
            {usable.map((w) => (
              <option key={w.id} value={w.id}>
                {w.label} · {bal(w.address)}
              </option>
            ))}
          </select>
        </Labeled>
        <Labeled id="devBuy" label="Dev buy (SOL)" error={fe.devBuy}>
          <input id="devBuy" inputMode="decimal" value={d.devBuy} onChange={(e) => set({ devBuy: e.target.value })} aria-invalid={!!fe.devBuy} className="field num h-9 text-right text-[13.5px]" />
        </Labeled>
      </div>
      {dev && short.has(dev.id) && <p className="mt-1.5 text-[12px] text-warn">A {dev.label} le faltan {fmtLamports(short.get(dev.id)!, 4)}.</p>}

      {!buys ? (
        <p className="mt-3 text-[12.5px] text-muted">En Manual solo compra la wallet dev.</p>
      ) : (
        <div id="relaunch-wallets" className="mt-3">
          <div className="flex items-end gap-2">
            <label className="relative min-w-0 flex-1">
              <span className="sr-only">Buscar wallet</span>
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar wallet" className="field h-8 pl-8 text-[12.5px]" />
            </label>
            <div className="w-[118px]">
              <label htmlFor="fixedAmount" className="mb-1 block text-[12px] text-muted">
                Cada una (SOL)
              </label>
              <input id="fixedAmount" inputMode="decimal" value={d.amountMode === "fixed" ? d.fixedAmount : ""} placeholder={d.amountMode === "custom" ? "por wallet" : d.amountMode === "range" ? "rango" : ""} onChange={(e) => set({ amountMode: "fixed", fixedAmount: e.target.value })} aria-invalid={!!fe.fixedAmount} className="field num h-8 text-right text-[13px]" />
            </div>
          </div>
          {(fe.fixedAmount || fe.amounts) && <p className="mt-1 text-[12px] text-sell">{fe.fixedAmount ?? fe.amounts}</p>}
          <ul aria-label="Wallets que compran" className="scroll-thin relative mt-2 max-h-[270px] overflow-y-auto">
            {shown.map((w) => {
              const role = bundle.includes(w.id) ? "bundle" : d.plan.includes(w.id) ? "snipe" : "none";
              const full = role !== "bundle" && bundle.length >= MAX_BUNDLE_BUYS;
              return (
                <li key={w.id} className={`flex h-11 items-center gap-2 rounded-[var(--radius-sm)] px-2 ${role === "none" ? "" : "bg-fill"}`}>
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className={`block truncate text-[13px] ${role === "none" ? "text-muted" : "font-medium"}`}>{w.label}</span>
                    <span className={`num block truncate text-[11.5px] ${short.has(w.id) ? "text-warn" : "text-faint"}`}>{short.has(w.id) ? `faltan ${fmtLamports(short.get(w.id)!, 4)}` : bal(w.address)}</span>
                  </span>
                  <span role="group" aria-label={`Papel de ${w.label}`} className="seg shrink-0">
                    {(["bundle", "snipe"] as const).map((r) => (
                      <button key={r} type="button" aria-pressed={role === r} disabled={r === "bundle" && full} title={r === "bundle" && full ? `El bundle admite ${MAX_BUNDLE_BUYS} compras` : undefined} onClick={() => assign(w.id, role === r ? "none" : r)} className="h-7 px-2.5 text-[12px] font-medium disabled:opacity-40">
                        {r === "bundle" ? "Bundle" : "Snipe"}
                      </button>
                    ))}
                  </span>
                  <input aria-label={`Compra de ${w.label} en SOL`} inputMode="decimal" disabled={role === "none"} value={role === "none" ? "" : amountOf(w.id)} onChange={(e) => set(patchAmount(useDraft.getState().draft, w.id, e.target.value))} className="field num h-8 !w-[84px] shrink-0 text-right text-[13px] disabled:opacity-40" />
                </li>
              );
            })}
            {shown.length === 0 && <li className="px-2 py-3 text-[12.5px] text-muted">{loaded ? (q ? "Ninguna wallet coincide." : "No hay más wallets que la dev.") : "Cargando wallets…"}</li>}
          </ul>
          <p className="mt-2 text-[12px] text-muted">
            {plural(bundle.length, "wallet")} en bundle (máximo {MAX_BUNDLE_BUYS}) y {d.plan.length} en snipe. Compran <span className="num text-fg">{fmtLamports(sum(bA) + sum(sA), 3)}</span>.
          </p>
        </div>
      )}
    </Section>
  );
}

function Review({ origin, onBack }: { origin: Origin | null; onBack: () => void }) {
  const d = useDraft((s) => s.draft);
  const { byId } = useLaunchData();
  const { run, canLaunch, busy, chainOff, blockers } = useLaunchAction({ tab: true });
  const buys = buysAfterCreate(d);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const same = sameIdentity(d, origin);
  const theirs = originalLinks(d, origin);
  const extras = extraFacts(d);
  const rows: [string, React.ReactNode][] = [
    ["Modo", `${MODES[d.launchMode]} · ${d.mode === "mayhem" ? "Mayhem" : "Classic"} · par SOL`],
    ["Dev", `${byId.get(d.devWalletId)?.label ?? "N/D"} compra ${fmtLamports(toLamports(d.devBuy), 3)}`],
    ...(buys && (d.bundle ?? []).length ? ([["Bundle", `${plural((d.bundle ?? []).length, "wallet")} compran ${fmtLamports(sum(bundleAmounts(d)), 3)}`]] as [string, string][]) : []),
    ...(buys && d.plan.length ? ([["Snipe", `${plural(d.plan.length, "wallet")} compran ${fmtLamports(sum(planAmounts(d)), 3)}`]] as [string, string][]) : []),
    ["Además", extras.join(", ")],
    ["Comisiones", d.feeMode === "creator" ? "Para la wallet dev" : d.feeMode === "holders" ? "Para los holders" : <ShareList key="shares" shares={d.feeShares} />],
    [
      "Enlaces",
      Object.values(d.links).some(Boolean) ? (
        <span key="links" className="flex flex-col gap-0.5">
          {[d.links.x, d.links.telegram, d.links.web].filter(Boolean).map((u) => (
            <span key={u} className="truncate" title={u}>
              {u.replace(/^https?:\/\/(www\.)?|\/$/g, "")}
            </span>
          ))}
        </span>
      ) : (
        "Ninguno"
      ),
    ],
  ];
  return (
    <>
      <div className="flex flex-col gap-2 px-2 pb-2">
        <section aria-labelledby="relaunch-review" className="isle p-4">
          <div className="flex items-center gap-3">
            {d.image?.type.startsWith("video") && d.image.url ? <video src={d.image.url} className="size-16 rounded-[var(--radius-md)] object-cover" muted loop autoPlay playsInline /> : <TokenMark src={d.image?.url} symbol={d.symbol} size={64} rounded="rounded-[var(--radius-md)]" />}
            <div className="min-w-0">
              <h2 ref={title} id="relaunch-review" tabIndex={-1} className="truncate text-[19px] font-semibold tracking-[-0.022em] outline-none">
                {d.name}
              </h2>
              <p className="num text-[13.5px] text-muted">${d.symbol}</p>
            </div>
          </div>
          {d.description && <p className="mt-2.5 line-clamp-3 text-[12.5px] leading-snug text-muted">{d.description}</p>}
          {same && (
            <p className="mt-3 flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-snug text-warn">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>Se llama igual que el token original. Quien compre puede confundirlos: cambia el nombre, el símbolo o la imagen si no es lo que buscas.</span>
            </p>
          )}
          {theirs.length > 0 && (
            <p className="mt-2 flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-snug text-warn">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>Enlaces del original: {theirs.join(", ")}. Si son de su proyecto y no del tema del token, quien compre creerá que es suyo.</span>
            </p>
          )}
          <dl className="mt-3 space-y-2 text-[13px]">
            {rows.map(([k, v]) => (
              <div key={k} className="grid grid-cols-[88px_minmax(0,1fr)] gap-3">
                <dt className="text-muted">{k}</dt>
                <dd className="num">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
        <LaunchCostBreakdown />
      </div>
      <footer className="sticky bottom-0 z-20 mt-auto bg-bg px-4 pt-2.5 pb-3" aria-live="polite">
        <LaunchFailure />
        <div className="mt-2.5 flex items-center gap-2">
          <button type="button" onClick={onBack} disabled={busy} className="btn h-11 px-4 text-[13px]">
            <ArrowLeft className="size-4" aria-hidden /> Editar
          </button>
          <button type="button" onClick={run} disabled={!canLaunch} className={`cta flex h-11 flex-1 items-center justify-center gap-2 text-[14.5px] font-semibold ${canLaunch && !busy ? "corona" : ""}`}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Rocket className="size-4" aria-hidden />}
            {busy ? "Comprobando y lanzando…" : `Lanzar $${d.symbol}`}
          </button>
        </div>
        <p className="mt-2 text-center text-[12px] text-muted">{chainOff ? "Sin RPC configurado." : blockers.length ? "Algo cambió: vuelve a Editar para ver qué falta." : "Se comprueba antes de enviar nada. El Live se abre en otra pestaña."}</p>
      </footer>
    </>
  );
}
