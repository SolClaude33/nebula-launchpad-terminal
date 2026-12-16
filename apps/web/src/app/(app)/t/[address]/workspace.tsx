"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { ArrowLeft, Loader2, Orbit, TriangleAlert } from "lucide-react";
import { api } from "@/lib/api";
import { useChain } from "@/lib/chain";
import { refreshLive, useDefaultPicks, useLive, useLiveFeed } from "@/lib/live";
import { toast } from "@/lib/toast";
import { useAmbient, useTokenTint } from "@/lib/token-image";
import { usePanelSizes } from "@/components/live/panel-sizes";
import { TokenBar } from "@/components/live/token-bar";
import { QuickPanel } from "@/components/live/quick-panel";
import { TradeFeed } from "@/components/live/trade-feed";
import { ActivityTabs } from "@/components/live/activity-tabs";
import { TradeTicket } from "@/components/live/trade-ticket";
import { PositionCard } from "@/components/live/position-card";
import { InstantTrade } from "@/components/live/instant-trade";
import { LaunchPending, LaunchStrip, useLaunchWatch } from "@/components/live/launch-strip";
import { sellsLive } from "@/components/launch/launch-buys";
import { useLaunchRun } from "@/lib/launch-run";

const PriceChart = dynamic(() => import("@/components/live/price-chart").then((m) => m.PriceChart), {
  ssr: false,
  loading: () => <div className="skeleton m-3 h-[calc(100%-1.5rem)]" />,
});

// v2: el reparto guardado con la versión anterior (gráfico más bajo) no se hereda
const SPLIT_KEY = "nebula.live.split.v2";
const SIDE_KEY = "nebula.live.side";
type Side = "quick" | "ticket";

export function Workspace() {
  const { address } = useParams<{ address: string }>();
  // Lanzamiento recién aprobado desde el asistente (?launch=<id>): solo se muestra, nunca se ejecuta desde aquí
  const launchParam = useSearchParams().get("launch");
  // Sin ?launch (p. ej. al volver al token más tarde): si el mint es de un lanzamiento propio se sigue su estado,
  // para que unas ventas programadas pendientes estén siempre a la vista y se puedan cancelar.
  const ownLaunchId = useLive((s) => (s.mint === address ? (s.token?.launchId ?? null) : null));
  const launchId = launchParam ?? ownLaunchId;
  const { view: launchView, refresh: refreshLaunch } = useLaunchWatch(launchId);
  const launchHere = !!launchParam && (!launchView || launchView.mint === address);
  // La ficha del clic en «Lanzar» (el asistente abre este Live sin esperar al servidor): mientras se comprueba, o si la
  // comprobación encontró algo, la pantalla la pinta ella; la vista del servidor puede ser aún la de un intento anterior
  const pending = useLaunchRun((s) => (s.pending && s.pending.id === launchParam && s.pending.mint === address ? s.pending : null));
  const unsent = !!pending && pending.phase !== "sent";
  // Mientras la creación no esté confirmada el mint no existe: sondear el Live solo daría 404 cada segundo
  // (solo con la vista ya cargada o la ficha del clic: si /launches/<id> no responde, el Live carga como siempre)
  const awaitingCreate = launchHere && (unsent || (!!launchView && !launchView.createSignature && !["CREATED", "BUYING", "DONE"].includes(launchView.status)));
  useLiveFeed(address, !awaitingCreate, launchHere);
  useDefaultPicks(address);
  const ready = useLive((s) => !!s.info && s.mint === address);
  const error = useLive((s) => s.error);
  const venue = useLive((s) => s.info?.venue);
  const [launchClosed, setLaunchClosed] = useState(false);
  const { container, separator, side: sideWidth, feed: feedWidth } = usePanelSizes();
  const [split, setSplit] = useState(0.62);
  const [side, setSideState] = useState<Side>("quick");
  const [showInstant, setShowInstant] = useState(true);
  const col = useRef<HTMLDivElement>(null);
  // la luz ambiental de la app toma el color de la foto del token mientras su Live está abierto
  const tint = useTokenTint(address);
  useAmbient(ready ? tint : null);

  useEffect(() => {
    try {
      const v = Number(localStorage.getItem(SPLIT_KEY));
      // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local leída tras montar para no romper la hidratación
      if (v > 0.25 && v < 0.8) setSplit(v);
      if (localStorage.getItem(SIDE_KEY) === "ticket") setSideState("ticket");
    } catch {}
  }, []);
  const setSide = (v: Side) => {
    setSideState(v);
    try {
      localStorage.setItem(SIDE_KEY, v);
    } catch {}
  };

  const startResize = (e: React.PointerEvent) => {
    const el = col.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    let last = split;
    const move = (ev: PointerEvent) => {
      last = Math.max(0.3, Math.min(0.75, (ev.clientY - rect.top) / rect.height));
      setSplit(last);
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      try {
        localStorage.setItem(SPLIT_KEY, String(last));
      } catch {}
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const onSplitKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      setSplit((s) => {
        const v = Math.max(0.3, Math.min(0.75, s + (e.key === "ArrowUp" ? -0.03 : 0.03)));
        try {
          localStorage.setItem(SPLIT_KEY, String(v));
        } catch {}
        return v;
      });
    }
  };

  // El token aún no existe (se está creando): «Creando $SYM…» en lugar del error
  if (!ready && launchHere && (!error || error.status === 404)) return <LaunchPending view={launchView} refresh={refreshLaunch} pending={pending} id={launchParam} />;
  if (!ready && error) return <WorkspaceError status={error.status} message={error.message} />;
  if (!ready) return <WorkspaceSkeleton />;

  return (
    <div className="app-fill relative flex min-h-[480px] flex-col gap-2 overflow-hidden p-2">
      {/* Arriba, a todo el ancho: avisos y la barra del token (market cap, precio, supply, ATH, Top 10, holders…) */}
      {launchView && launchView.mint === address && (launchHere ? !launchClosed : sellsLive(launchView)) && <LaunchStrip view={launchView} refresh={refreshLaunch} onClose={() => setLaunchClosed(true)} />}
      {venue === "migrating" && <MigratingNotice mint={address} />}
      {error && (
        <p role="status" className="flex shrink-0 items-center gap-2 rounded-[var(--radius-md)] border border-warn/25 bg-[var(--warn-soft)] px-3 py-1.5 text-[12px] text-warn">
          <TriangleAlert className="size-3.5" aria-hidden /> Sin datos nuevos: {error.message} Se reintenta cada segundo.
        </p>
      )}
      <TokenBar mint={address} />

      <div ref={container} className="flex min-h-0 flex-1 [--side:300px] [--feed:300px] xl:[--side:320px] min-[94rem]:[--side:360px] min-[94rem]:[--feed:340px] min-[112rem]:[--side:400px] min-[112rem]:[--feed:380px]">
        {/* Izquierda: el gráfico con la lista de trades al lado y, debajo, «Mis wallets» · Holders · Todos los trades */}
        <div ref={col} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex min-h-0" style={{ height: `${split * 100}%` }}>
            <section aria-label="Gráfico" className="isle isle-lit min-h-0 min-w-0 flex-1">
              <PriceChart sells={launchView && launchView.mint === address ? launchView.sells : undefined} />
            </section>
            {/* la lista de trades junto al gráfico desde 1200 px; por debajo queda la pestaña «Todos los trades» */}
            {separator("feed")}
            <div style={{ width: feedWidth }} className="isle @container hidden min-h-0 w-[var(--feed)] shrink-0 flex-col min-[75rem]:flex">
              <TradeFeed />
            </div>
          </div>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Redimensionar gráfico y actividad"
            aria-valuenow={Math.round(split * 100)}
            aria-valuemin={30}
            aria-valuemax={75}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={onSplitKey}
            className="group flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center"
          >
            <span className="h-[3px] w-10 rounded-full bg-line-strong transition-colors group-hover:bg-pick group-focus-visible:bg-pick" />
          </div>
          <section aria-label="Actividad" className="isle min-h-0 flex-1">
            <ActivityTabs instant={showInstant} onInstant={() => setShowInstant((s) => !s)} />
          </section>
        </div>

        {separator("side")}
        {/* Derecha: operar (rápido o ticket) y tu posición en el token */}
        <aside aria-label="Operar" style={{ width: sideWidth }} className="isle @container flex min-w-0 w-[var(--side)] shrink-0 flex-col">
          <div className="shrink-0 border-b border-line px-2.5 py-2">
            <div role="tablist" aria-label="Modo de operar" className="seg grid w-full grid-cols-2">
              {(
                [
                  ["quick", "Rápido"],
                  ["ticket", "Ticket"],
                ] as const
              ).map(([id, label]) => (
                <button key={id} role="tab" id={`side-tab-${id}`} aria-selected={side === id} aria-controls="side-panel" onClick={() => setSide(id)} className={`h-7 text-[12.5px] ${side === id ? "font-semibold" : "font-medium"}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div role="tabpanel" id="side-panel" aria-labelledby={`side-tab-${side}`} className="scroll-thin relative flex min-h-0 flex-1 flex-col overflow-y-auto">
            {side === "quick" ? <QuickPanel /> : <TradeTicket />}
            <PositionCard />
          </div>
        </aside>
      </div>

      {showInstant && <InstantTrade />}
    </div>
  );
}

/** Curva completa sin pool: en mainnet la migración la hace Pump.fun; en pruebas se puede lanzar a mano. */
function MigratingNotice({ mint }: { mint: string }) {
  const profile = useChain((s) => s.status?.profile);
  const wallets = useLive((s) => s.wallets);
  const [busy, setBusy] = useState(false);
  const migrate = async () => {
    const payer = wallets[0];
    if (!payer) return;
    setBusy(true);
    try {
      await api("/dev/migrate", { method: "POST", body: { mint, payerWalletId: payer.id } });
      toast({ tone: "info", title: "Migrado a PumpSwap (perfil de pruebas)", body: `Pagado por ${payer.label}.` });
      await refreshLive();
    } catch (e) {
      toast({ tone: "error", title: "No se pudo migrar", body: (e as Error).message });
    }
    setBusy(false);
  };
  return (
    <div role="status" className="flex shrink-0 items-center gap-3 rounded-[var(--radius-lg)] border border-accent-b/25 bg-[color-mix(in_oklab,var(--accent-b)_8%,transparent)] px-3 py-2 text-[12.5px]">
      <Orbit className="size-4 shrink-0 text-accent-b" aria-hidden />
      <span className="flex-1">
        <strong className="font-semibold">Curva completa.</strong> El token se está graduando: las órdenes se bloquean hasta que exista el pool de PumpSwap{profile === "mainnet" ? ", que crea Pump.fun." : "."}
      </span>
      {profile === "test" && (
        <button onClick={migrate} disabled={busy || wallets.length === 0} className="btn h-8 px-3 text-[12px]" title="Solo en el perfil de pruebas: en mainnet la migración la hace Pump.fun">
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Migrar ahora (pruebas)
        </button>
      )}
    </div>
  );
}

function WorkspaceError({ status, message }: { status: number; message: string }) {
  return (
    <div className="app-fill grid place-items-center p-6">
      <div className="panel max-w-[460px] p-6 text-center">
        <TriangleAlert className="mx-auto size-6 text-warn" aria-hidden />
        <h1 className="mt-3 text-[16px] font-semibold">{status === 404 ? "No se puede abrir este token" : "Sin conexión con la cadena"}</h1>
        <p className="mt-1.5 text-[13px] text-muted">{message}</p>
        <Link href="/t" className="btn mt-5 inline-flex h-9 px-4 text-[13px]">
          <ArrowLeft className="size-4" aria-hidden /> Elegir otro token
        </Link>
      </div>
    </div>
  );
}

export function WorkspaceSkeleton() {
  return (
    <div className="app-fill flex flex-col gap-2 p-2" aria-busy="true" aria-label="Cargando workspace">
      <div className="skeleton h-[62px] shrink-0 rounded-[var(--radius-lg)]" />
      <div className="flex min-h-0 flex-1 gap-2">
        <div className="flex flex-1 flex-col gap-2">
          <div className="skeleton flex-[1.6] rounded-[var(--radius-lg)]" />
          <div className="skeleton flex-1 rounded-[var(--radius-lg)]" />
        </div>
        <div className="skeleton w-[300px] rounded-[var(--radius-lg)] xl:w-[320px] min-[94rem]:w-[360px] min-[112rem]:w-[400px]" />
      </div>
    </div>
  );
}
