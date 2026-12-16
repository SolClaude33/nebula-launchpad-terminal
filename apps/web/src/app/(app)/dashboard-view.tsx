"use client";

// / · Dashboard y P&L (REQ-DASH-001/002/005), con la cabecera de perfil (nombre visible y avatar de la cuenta). Todo sale de la API local: trades propios indexados y
// transacciones propias con la fee real leída de la cadena. El P&L descuenta las fees de red, la
// propina Jito y las fees de Pump.fun; el rent de cuentas se muestra aparte porque es recuperable.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { BarChart3, CalendarDays, Landmark, Layers, LineChart, Rocket, Wallet } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { fmtPct, fmtSol, fmtUsd, shortAddr, timeAgo } from "@/lib/format";
import type { Point } from "@/components/dashboard/pnl-charts";
import { PnlCalendar } from "@/components/dashboard/pnl-calendar";
import { TokenAvatar } from "@/components/token-avatar";
import { ProfileHeader } from "@/components/dashboard/profile-header";

// Los gráficos no entran en el JS inicial (§8.6)
const CumulativeChart = dynamic(() => import("@/components/dashboard/pnl-charts").then((m) => m.CumulativeChart), { ssr: false, loading: () => <div className="skeleton h-[168px]" /> });
const DailyBars = dynamic(() => import("@/components/dashboard/pnl-charts").then((m) => m.DailyBars), { ssr: false, loading: () => <div className="skeleton h-[168px]" /> });

export type Period = "24h" | "7d" | "30d" | "1y" | "all";
type LaunchRow = { id: string; mint: string; name: string; symbol: string; status: string; createdAt: number; pnlLamports: number; realizedLamports: number; unrealizedLamports: number; feesLamports: number; investedLamports: number };
export type Dashboard = {
  period: Period;
  solUsd: { usd: number; publishedAt: number } | null;
  balances: { totalLamports: string; funderLamports: string; walletsLamports: string; wallets: number };
  totals: { pnlLamports: number; realizedLamports: number; unrealizedLamports: number; buysLamports: number; sellsLamports: number; padFeesLamports: number; networkFeesLamports: number; jitoLamports: number; rentLamports: number; claimsLamports: number; trades: number };
  winRate: { wins: number; total: number };
  avgPerLaunchLamports: number | null;
  series: { t: number; pnlLamports: number; cumLamports: number }[];
  bucket: "hour" | "day";
  launches: LaunchRow[];
  counts: { wallets: number; funders: number; launches: number; drafts: number };
  indexing: { pending: number };
  at: number;
};

const PERIODS: [Period, string][] = [
  ["24h", "24 H"],
  ["7d", "7 D"],
  ["30d", "30 D"],
  ["1y", "1 A"],
  ["all", "Todo"],
];

const load = (k: string, d: string) => {
  try {
    return localStorage.getItem(k) ?? d;
  } catch {
    return d;
  }
};
const store = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

export function DashboardView() {
  const [period, setPeriod] = useState<Period>("30d");
  const [unit, setUnit] = useState<"sol" | "usd">("sol");
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chart, setChart] = useState<"cum" | "bars">("cum");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencias locales leídas tras montar
    setPeriod(load("nebula.dash.period", "30d") as Period);
    setUnit(load("nebula.dash.unit", "sol") === "usd" ? "usd" : "sol");
  }, []);

  useEffect(() => {
    let alive = true;
    const get = () =>
      api<Dashboard>(`/dashboard?period=${period}&tz=${new Date().getTimezoneOffset()}`).then(
        (d) => alive && (setData(d), setError(null)),
        (e) => alive && setError((e as ApiError).message),
      );
    void get();
    const id = setInterval(get, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [period]);

  const usd = data?.solUsd?.usd ?? null;
  const showUsd = unit === "usd" && usd !== null;
  const fmt = useMemo(() => (l: number, signed = false) => {
    const sol = l / 1e9 || 0; // sin «-0»
    const sign = signed && sol > 0 ? "+" : "";
    return showUsd ? `${sign}${fmtUsd(sol * usd!, false)}` : `${sign}${fmtSol(sol, Math.abs(sol) >= 100 ? 2 : 4)}`;
  }, [showUsd, usd]);
  const fmtAxis = useMemo(() => (l: number) => {
    const v = (l / 1e9) * (showUsd ? usd! : 1);
    if (v && Math.abs(v) < 0.001) return `${showUsd ? "$" : ""}${v.toLocaleString("es-ES", { maximumSignificantDigits: 2 })}`;
    return `${showUsd ? "$" : ""}${v.toLocaleString("es-ES", { maximumFractionDigits: Math.abs(v) >= 10 ? 0 : 3 })}`;
  }, [showUsd, usd]);

  if (error && !data) return <p className="m-6 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3 text-[12.5px] text-sell">{error}</p>;
  if (!data)
    return (
      <div className="mx-auto max-w-[1180px] min-[106rem]:max-w-[1480px] space-y-4 p-6" aria-busy="true">
        <div className="skeleton h-10 w-60" />
        <div className="grid grid-cols-4 gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-28" />
          ))}
        </div>
        <div className="skeleton h-72" />
      </div>
    );

  const empty = data.counts.launches === 0 && data.totals.trades === 0;
  if (empty) return <EmptyState d={data} />;

  const label = (t: number) => (data.bucket === "hour" ? new Date(t).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }) : new Date(t).toLocaleDateString("es-ES", { day: "2-digit", month: "short" }));
  const cum: Point[] = data.series.map((p) => ({ t: p.t, label: label(p.t), v: p.cumLamports }));
  const daily: Point[] = data.series.map((p) => ({ t: p.t, label: label(p.t), v: p.pnlLamports }));
  const best = [...data.launches].sort((a, b) => b.pnlLamports - a.pnlLamports).slice(0, 5);
  const recent = [...data.launches].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5);
  const t = data.totals;
  const wr = data.winRate.total ? (data.winRate.wins / data.winRate.total) * 100 : null;

  const inProfit = data.launches.filter((l) => l.pnlLamports > 0).length;
  const periodName = PERIOD_NAME[period];

  return (
    <div className="mx-auto max-w-[1180px] min-[106rem]:max-w-[1480px] p-6 pb-16">
      <ProfileHeader />

      <div className="mt-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-[22px] tracking-[-0.01em]">Dashboard</h1>
          <p className="mt-0.5 text-[13px] text-muted">Tus lanzamientos y tu P&L, fees incluidas.</p>
        </div>
        <div className="flex items-center gap-2">
          <div role="tablist" aria-label="Período" className="seg">
            {PERIODS.map(([k, l]) => (
              <button key={k} role="tab" aria-selected={period === k} onClick={() => (setPeriod(k), store("nebula.dash.period", k))} className="num h-7 px-2.5 text-[12px]">
                {l}
              </button>
            ))}
          </div>
          <div role="radiogroup" aria-label="Unidad" className="seg">
            {(["sol", "usd"] as const).map((u) => (
              <button key={u} role="radio" aria-checked={unit === u} disabled={u === "usd" && usd === null} title={u === "usd" ? (usd ? "Al precio SOL/USD actual (Pyth)" : "Sin precio SOL/USD") : undefined} onClick={() => (setUnit(u), store("nebula.dash.unit", u))} className="num h-7 px-2.5 text-[12px] uppercase disabled:opacity-40">
                {u}
              </button>
            ))}
          </div>
          <a href="#calendario" className="btn inline-flex h-8 items-center gap-1.5 px-3 text-[12.5px]">
            <CalendarDays className="size-4" aria-hidden /> Calendario
          </a>
        </div>
      </div>
      {showUsd && <p className="mt-1 text-right text-[11px] text-faint">USD al precio actual (Pyth {fmtUsd(usd!, false)}); no hay precio histórico.</p>}
      {data.indexing.pending > 0 && <p className="mt-2 text-[12px] text-warn">Indexando {data.indexing.pending} transacciones propias; las cifras se completan en unos segundos.</p>}

      {/* El P&L del período en grande y su gráfico (acumulado o por intervalo) */}
      <section aria-label="P&L" className="mt-5 grid grid-cols-[minmax(0,1fr)_300px] gap-4">
        <div className="panel p-5">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-[12.5px] font-medium text-muted">P&L del período</p>
              <p className={`num font-display mt-1 text-[44px] leading-none font-semibold tracking-[-0.03em] ${t.pnlLamports > 0 ? "text-buy" : t.pnlLamports < 0 ? "text-sell" : ""}`}>{fmt(t.pnlLamports, true)}</p>
              <p className="num mt-2 text-[12.5px] text-faint">
                {periodName} · {data.counts.launches} lanzamiento{data.counts.launches === 1 ? "" : "s"} · posición abierta {fmt(t.unrealizedLamports, true)}
              </p>
            </div>
            <div role="radiogroup" aria-label="Gráfico del P&L" className="seg">
              {(
                [
                  ["cum", "Acumulado", LineChart],
                  ["bars", data.bucket === "hour" ? "Por hora" : "Por día", BarChart3],
                ] as const
              ).map(([k, l, Icon]) => (
                <button key={k} role="radio" aria-checked={chart === k} onClick={() => setChart(k)} className="flex h-7 items-center gap-1.5 px-2.5 text-[12px]">
                  <Icon className="size-3.5" aria-hidden /> {l}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-4">{cum.length === 0 ? <NoData /> : chart === "cum" ? <CumulativeChart points={cum} fmt={(v) => fmt(v, true)} fmtAxis={fmtAxis} /> : <DailyBars points={daily} fmt={(v) => fmt(v, true)} fmtAxis={fmtAxis} />}</div>
          {daily.length > 0 && (
            <details className="mt-3 text-[12px]">
              <summary className="cursor-pointer text-muted hover:text-fg">Ver como tabla</summary>
              <table className="num mt-2 w-full text-[12px]">
                <thead className="text-faint">
                  <tr>
                    <th className="py-1 text-left font-normal">Intervalo</th>
                    <th className="py-1 text-right font-normal">P&L</th>
                    <th className="py-1 text-right font-normal">Acumulado</th>
                  </tr>
                </thead>
                <tbody>
                  {data.series.map((p) => (
                    <tr key={p.t} className="border-t border-line">
                      <td className="py-1">{label(p.t)}</td>
                      <td className="py-1 text-right">{fmt(p.pnlLamports, true)}</td>
                      <td className="py-1 text-right">{fmt(p.cumLamports, true)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </div>

        <section aria-labelledby="break-t" className="panel p-5">
          <h2 id="break-t" className="text-[14px] font-semibold">
            Desglose del período
          </h2>
          <dl className="mt-3 space-y-2 text-[12.5px]">
            <Row k="Ventas" v={fmt(t.sellsLamports)} />
            <Row k="Compras" v={fmt(-t.buysLamports)} hint="Incluye las fees de Pump.fun y PumpSwap" />
            <Row k="· de ellas, fees del pad" v={fmt(-t.padFeesLamports)} muted />
            <Row k="Fees de red" v={fmt(-t.networkFeesLamports)} hint="Leídas de cada transacción en cadena" />
            <Row k="Propinas Jito" v={fmt(-t.jitoLamports)} />
            <Row k="Comisiones reclamadas" v={fmt(t.claimsLamports)} />
            <Row k="Realizado (coste medio)" v={fmt(t.realizedLamports, true)} muted hint="Ventas menos el coste base de lo vendido" />
            <Row k="P&L" v={fmt(t.pnlLamports, true)} strong hint="Realizado − fees de red − Jito + comisiones" className="border-t border-line pt-2" />
            <Row k="Posición abierta" hint="Al precio actual" v={fmt(t.unrealizedLamports, true)} muted />
            <Row k="Rent en cuentas" v={fmt(-t.rentLamports)} muted hint="Recuperable, va aparte del P&L. Cuentas de token y de volumen que crean las compras y la creación del token" />
            <Row k="Trades propios" v={String(t.trades)} muted />
          </dl>
        </section>
      </section>

      {/* Cifras: una fila de números grandes, como la referencia */}
      <dl className="panel mt-4 grid grid-cols-4 divide-x divide-line py-5 text-center">
        <Stat k="P&L medio por lanzamiento" v={data.avgPerLaunchLamports === null ? "Sin datos" : fmt(data.avgPerLaunchLamports, true)} tone={data.avgPerLaunchLamports === null ? undefined : data.avgPerLaunchLamports >= 0 ? "buy" : "sell"} />
        <Stat k="Lanzamientos" v={String(data.counts.launches)} />
        <Stat k="En beneficio" v={`${inProfit} / ${data.launches.length}`} hint={wr === null ? "Sin ventas en el período" : `Win rate de los tokens vendidos: ${fmtPct(wr, 0)} (${data.winRate.wins} de ${data.winRate.total})`} />
        <Stat k="Saldo total" v={fmt(Number(data.balances.totalLamports))} hint={`Funder ${fmt(Number(data.balances.funderLamports))} · ${data.balances.wallets} wallets`} />
      </dl>

      <LaunchTabs best={best} recent={recent} fmt={fmt} />

      <div id="calendario" className="scroll-mt-20">
        <PnlCalendar fmt={fmt} />
      </div>
    </div>
  );
}

const PERIOD_NAME: Record<Period, string> = { "24h": "Últimas 24 h", "7d": "Últimos 7 días", "30d": "Últimos 30 días", "1y": "Último año", all: "Desde el principio" };

function Stat({ k, v, hint, tone }: { k: string; v: string; hint?: string; tone?: "buy" | "sell" }) {
  return (
    <div className="flex flex-col-reverse px-4" title={hint}>
      <dt className="mt-2 text-[12.5px] text-muted">{k}</dt>
      <dd className={`num font-display text-[30px] leading-none font-semibold tracking-[-0.025em] ${tone === "buy" ? "text-buy" : tone === "sell" ? "text-sell" : ""}`}>{v}</dd>
    </div>
  );
}

/** Lanzamientos recientes o con mejor P&L, en pestañas (como la referencia). */
function LaunchTabs({ best, recent, fmt }: { best: LaunchRow[]; recent: LaunchRow[]; fmt: (l: number, s?: boolean) => string }) {
  const [tab, setTab] = useState<"recent" | "best">("recent");
  const rows = tab === "recent" ? recent : best;
  return (
    <div className="mt-6">
      <div className="flex items-center gap-4">
        <div role="tablist" aria-label="Lanzamientos" className="flex items-center gap-4">
          {(
            [
              ["recent", "Recientes"],
              ["best", "Mejor P&L"],
            ] as const
          ).map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`text-[16px] font-semibold tracking-[-0.01em] transition-colors ${tab === k ? "text-fg" : "text-faint hover:text-muted"}`}>
              {l}
            </button>
          ))}
        </div>
        <Link href="/launches" className="ml-auto text-[12.5px] text-muted hover:text-fg">
          Ver todos
        </Link>
      </div>
      <section aria-label={tab === "recent" ? "Lanzamientos recientes" : "Mejores lanzamientos"} className="panel mt-3 overflow-hidden">
        {rows.length === 0 ? (
          <p className="p-5 text-[12.5px] text-faint">Aún no hay lanzamientos.</p>
        ) : (
          <table className="w-full text-[13px]">
            <thead className="telemetry text-[10px]">
              <tr className="border-b border-line">
                <th className="px-5 py-2.5 text-left font-medium">Lanzamiento</th>
                <th className="px-3 py-2.5 text-right font-medium">Invertido</th>
                <th className="px-3 py-2.5 text-right font-medium">P&L neto</th>
                <th className="px-5 py-2.5 text-right font-medium">Lanzado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="transition-colors hover:bg-fill">
                  <td className="px-5 py-2.5">
                    <Link href={`/t/${r.mint}`} className="flex items-center gap-3">
                      <TokenAvatar mint={r.mint} symbol={r.symbol} size={32} />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{r.name}</span>
                        <span className="num block text-[11.5px] text-faint">
                          ${r.symbol} · {shortAddr(r.mint)}
                        </span>
                      </span>
                    </Link>
                  </td>
                  <td className="num px-3 py-2.5 text-right text-muted">{fmt(r.investedLamports)}</td>
                  <td className={`num px-3 py-2.5 text-right font-medium ${r.pnlLamports > 0 ? "text-buy" : r.pnlLamports < 0 ? "text-sell" : ""}`}>{fmt(r.pnlLamports, true)}</td>
                  <td className="num px-5 py-2.5 text-right text-faint">hace {timeAgo(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function NoData() {
  return <p className="grid h-[120px] place-items-center rounded-[var(--radius-sm)] border border-dashed border-line text-[12.5px] text-faint">Sin movimientos en este período</p>;
}

function Row({ k, v, hint, muted, strong, className = "" }: { k: string; v: string; hint?: string; muted?: boolean; strong?: boolean; className?: string }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 ${className}`} title={hint}>
      <dt className={`min-w-0 ${muted ? "text-faint" : "text-muted"}`}>{k}</dt>
      <dd className={`num shrink-0 whitespace-nowrap ${strong ? "text-[14px] font-semibold text-fg" : muted ? "text-faint" : "text-fg"}`}>{v}</dd>
    </div>
  );
}

/** REQ-DASH-005: guía hacia la primera wallet, el funder y el primer lanzamiento. */
function EmptyState({ d }: { d: Dashboard }) {
  const steps = [
    { done: d.counts.funders > 0, title: "Crea un funder y deposita SOL", body: "La wallet desde la que se financia todo. Lo tienes arriba en Wallets, con su dirección y QR.", href: "/wallets?folder=funders", cta: "Ir a Funders", icon: Landmark },
    { done: d.counts.wallets > 0, title: "Crea tus wallets", body: "Una dev para lanzar y las holder que compran en el modo Quick.", href: "/wallets", cta: "Crear wallets", icon: Wallet },
    { done: d.counts.launches > 0, title: "Lanza tu primer token", body: d.counts.drafts ? `Tienes ${d.counts.drafts} borrador${d.counts.drafts === 1 ? "" : "es"} esperando.` : "Asistente de 6 pasos: un clic comprueba y lanza.", href: d.counts.drafts ? "/launches/drafts" : "/launch/new", cta: d.counts.drafts ? "Ver borradores" : "Lanzar token", icon: Rocket },
  ];
  const next = steps.findIndex((s) => !s.done);
  return (
    <div className="relative mx-auto max-w-[1180px] min-[106rem]:max-w-[1480px] p-6">
      <ProfileHeader />
      <div className="panel relative mt-6 overflow-hidden p-10">
        <div className="relative">
          <p className="telemetry">Dashboard</p>
          <h1 className="font-display mt-2 text-[28px] leading-[1.1]">Tu terminal está lista.</h1>
          <p className="mt-2 max-w-[520px] text-[13.5px] text-muted">Aquí verás el P&L de tus lanzamientos, fees incluidas, en cuanto haya movimientos. Empieza por estos tres pasos.</p>
          <ol className="mt-7 grid grid-cols-3 gap-4">
            {steps.map((s, i) => {
              const Icon = s.icon;
              return (
                <li key={s.title} className={`rounded-[var(--radius-md)] border p-4 ${i === next ? "border-pick/40 bg-[color-mix(in_oklab,var(--pick)_7%,var(--surface-1))]" : "border-line bg-surface-2/50"}`}>
                  <div className="flex items-center gap-2">
                    <span className={`num grid size-6 place-items-center rounded-full text-[11px] ${s.done ? "bg-[var(--buy-soft)] text-buy" : "border border-line-strong"}`}>{s.done ? "✓" : i + 1}</span>
                    <Icon className="size-4 text-muted" aria-hidden />
                  </div>
                  <p className="mt-3 text-[13.5px] font-semibold">{s.title}</p>
                  <p className="mt-1 text-[12px] text-muted">{s.body}</p>
                  <Link href={s.href} className={`mt-4 inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-semibold ${i === next ? "cta" : "btn"}`}>
                    {s.cta}
                  </Link>
                </li>
              );
            })}
          </ol>
          <p className="mt-6 flex items-center gap-2 text-[12px] text-faint">
            <Layers className="size-3.5" aria-hidden /> ¿Ya tienes un token de Pump.fun? Ábrelo en Live para operarlo desde tus wallets.
          </p>
        </div>
      </div>
    </div>
  );
}
